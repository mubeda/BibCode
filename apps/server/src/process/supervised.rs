use std::{
    ffi::OsStr,
    future::Future,
    io,
    path::Path,
    process::ExitStatus,
    sync::Arc,
    time::{Duration, Instant},
};

use process_wrap::tokio::{ChildWrapper, CommandWrap};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
};
use tokio_util::sync::CancellationToken;

use super::{ProcessCleanupReport, configure_supervised_background_command_wrap};
use crate::diagnostics::profiler::exits::{self, Exited, Watch};

const PROCESS_CLEANUP_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const PROCESS_OUTPUT_READ_BUFFER_BYTES: usize = 8 * 1024;
/// How long a process asked to stop gets before it is forced (R15, D13).
pub(crate) const GRACEFUL_STOP_WAIT: Duration = Duration::from_secs(2);

/// How a run that must end early is stopped.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StopPolicy {
    /// Kill the ownership unit at once.
    Force,
    /// Send `SIGTERM` to the process group, wait up to [`GRACEFUL_STOP_WAIT`], then kill.
    /// Git removes its own `index.lock` on `SIGTERM`. Windows offers no dependable request
    /// to a process without a console (plan decision P4), so there it is [`Self::Force`].
    AskThenForce,
}

/// How a run's process ended, sent once per spawned process after it has exited or the
/// cleanup gave up on it.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct TerminationReport {
    /// The run ended early and the server stopped the process.
    pub(crate) requested: bool,
    /// The process was killed rather than stopping when asked.
    pub(crate) forced: bool,
    /// The process has exited.
    pub(crate) exited: bool,
    /// The [`TerminationReports::before_force`] answer, taken while the root still ran just
    /// before it was forced to stop. `None` when nothing was checked.
    pub(crate) before_force: Option<bool>,
}

/// Where a run sends its [`TerminationReport`].
#[derive(Clone)]
pub(crate) struct TerminationReports {
    sender: tokio::sync::mpsc::UnboundedSender<TerminationReport>,
    /// Asked about the root's process id just before a forced stop, while the root still runs.
    before_force: Option<Arc<dyn Fn(u32) -> bool + Send + Sync>>,
}

impl TerminationReports {
    pub(crate) fn new(sender: tokio::sync::mpsc::UnboundedSender<TerminationReport>) -> Self {
        Self {
            sender,
            before_force: None,
        }
    }

    pub(crate) fn checking_before_force(
        mut self,
        check: impl Fn(u32) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.before_force = Some(Arc::new(check));
        self
    }
}

fn send_report(reports: Option<&TerminationReports>, report: TerminationReport) {
    if let Some(reports) = reports {
        let _ = reports.sender.send(report);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SupervisedOverflow {
    Error,
    /// Keeps the first `max_output_bytes`.
    Truncate,
    /// Keeps the last `max_output_bytes`, for logs whose end matters most.
    Tail,
}

#[derive(Debug)]
pub(crate) struct SupervisedRunRequest {
    pub(crate) command: Command,
    pub(crate) stdin: Option<Vec<u8>>,
    pub(crate) timeout: Duration,
    pub(crate) cleanup_timeout: Duration,
    pub(crate) max_output_bytes: usize,
    pub(crate) overflow: SupervisedOverflow,
    pub(crate) stop_policy: StopPolicy,
}

#[derive(Debug)]
pub(crate) struct SupervisedStreamOutput {
    pub(crate) bytes: Vec<u8>,
    pub(crate) observed_bytes: usize,
}

impl SupervisedStreamOutput {
    pub(crate) fn truncated(&self) -> bool {
        self.observed_bytes > self.bytes.len()
    }
}

#[derive(Debug)]
pub(crate) struct SupervisedRunOutput {
    pub(crate) status: ExitStatus,
    pub(crate) stdout: SupervisedStreamOutput,
    pub(crate) stderr: SupervisedStreamOutput,
}

#[derive(Debug)]
pub(crate) enum SupervisedRunError {
    Spawn(io::Error),
    Pipe {
        stream: &'static str,
    },
    Stdin(io::Error),
    Read {
        stream: &'static str,
        source: io::Error,
    },
    OutputLimit {
        stream: &'static str,
        max_bytes: usize,
        observed_bytes: usize,
    },
    Timeout,
    Cancelled,
    Wait(io::Error),
}

pub(crate) async fn run_supervised(
    request: SupervisedRunRequest,
    cancellation: &CancellationToken,
) -> Result<SupervisedRunOutput, SupervisedRunError> {
    run_supervised_with_observer(request, cancellation, None, None, |_| {}).await
}

/// [`run_supervised`] that sends `reports` one [`TerminationReport`] for the process it spawns,
/// also when the run's future is dropped (then after the background stop has finished). A
/// run that spawns nothing sends nothing.
pub(crate) async fn run_supervised_reporting(
    request: SupervisedRunRequest,
    cancellation: &CancellationToken,
    reports: Option<TerminationReports>,
) -> Result<SupervisedRunOutput, SupervisedRunError> {
    run_supervised_with_observer(request, cancellation, None, reports, |_| {}).await
}

pub(crate) async fn run_supervised_with_spawn_observer<F>(
    request: SupervisedRunRequest,
    cancellation: &CancellationToken,
    observer: F,
) -> Result<SupervisedRunOutput, SupervisedRunError>
where
    F: FnOnce(Option<u32>) + Send,
{
    run_supervised_with_observer(request, cancellation, None, None, observer).await
}

#[cfg(test)]
pub(crate) async fn run_supervised_with_spawn_observer_until<F>(
    request: SupervisedRunRequest,
    cancellation: &CancellationToken,
    deadline: tokio::time::Instant,
    observer: F,
) -> Result<SupervisedRunOutput, SupervisedRunError>
where
    F: FnOnce(Option<u32>) + Send,
{
    run_supervised_with_observer(request, cancellation, Some(deadline), None, observer).await
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LineControl {
    Continue,
    Stop,
}

#[derive(Debug)]
pub(crate) struct SupervisedStreamLinesOutput {
    pub(crate) status: Option<ExitStatus>,
    pub(crate) stderr: SupervisedStreamOutput,
    pub(crate) stopped_early: bool,
}

pub(crate) async fn run_supervised_streaming_lines<F>(
    request: SupervisedRunRequest,
    cancellation: &CancellationToken,
    on_line: &std::sync::Mutex<F>,
) -> Result<SupervisedStreamLinesOutput, SupervisedRunError>
where
    F: FnMut(&str) -> LineControl + Send,
{
    if cancellation.is_cancelled() {
        return Err(SupervisedRunError::Cancelled);
    }
    let SupervisedRunRequest {
        command,
        stdin,
        timeout,
        cleanup_timeout,
        max_output_bytes,
        overflow,
        stop_policy,
    } = request;
    let execution = SupervisedExecution {
        stdin,
        timeout,
        max_output_bytes,
        overflow,
    };
    let watched =
        exits::watching().then(|| (command.as_std().get_program().to_owned(), Instant::now()));
    let overall_deadline = tokio::time::Instant::now() + execution.timeout;
    let child = spawn_supervised_child(
        command,
        cancellation,
        overall_deadline,
        cleanup_timeout,
        None,
    )
    .await?;

    let mut guard = SupervisedChildGuard::arm_with(child, stop_policy, None);
    let pid = guard.child().id();

    let outcome = execute_streaming_child(
        guard.child_mut(),
        &execution,
        cancellation,
        overall_deadline,
        on_line,
    )
    .await;
    let stopped_early = matches!(outcome, Ok(StreamingExecutionOutcome::StoppedEarly));
    let needs_stop = outcome.is_err() || stopped_early;
    let stopped_when_asked = needs_stop && ask_to_stop(&mut guard, stop_policy).await;
    let child = guard.disarm();
    if needs_stop {
        terminate_and_wait_owned(
            child,
            cleanup_timeout,
            if stopped_early {
                "supervised streaming process (early stop)"
            } else {
                "supervised streaming process"
            },
            stopped_when_asked,
            None,
        )
        .await;
    }
    match outcome {
        Ok(StreamingExecutionOutcome::StoppedEarly) => Ok(SupervisedStreamLinesOutput {
            status: None,
            stderr: SupervisedStreamOutput {
                bytes: Vec::new(),
                observed_bytes: 0,
            },
            stopped_early: true,
        }),
        Ok(StreamingExecutionOutcome::Exited { status, stderr }) => {
            if let (Some((program, spawned)), Some(pid)) = (&watched, pid) {
                report_command_exit(program, pid, &status, *spawned);
            }
            Ok(SupervisedStreamLinesOutput {
                status: Some(status),
                stderr,
                stopped_early: false,
            })
        }
        Err(error) => Err(error),
    }
}

async fn spawn_supervised_child(
    command: Command,
    cancellation: &CancellationToken,
    overall_deadline: tokio::time::Instant,
    cleanup_timeout: Duration,
    reports: Option<TerminationReports>,
) -> Result<Box<dyn ChildWrapper>, SupervisedRunError> {
    let mut command = CommandWrap::from(command);
    configure_supervised_background_command_wrap(&mut command);
    #[cfg(windows)]
    let child = {
        let queued = cancellation.clone();
        let mut spawn = tokio::task::spawn_blocking(move || {
            (!queued.is_cancelled()).then(|| spawn_wrapped(&mut command))
        });
        match tokio::time::timeout_at(overall_deadline, &mut spawn).await {
            Ok(joined) => joined
                .map_err(|error| {
                    SupervisedRunError::Spawn(io::Error::other(format!(
                        "supervised process spawn task failed: {error}"
                    )))
                })?
                .ok_or(SupervisedRunError::Cancelled)?
                .map_err(SupervisedRunError::Spawn)?,
            Err(_) => {
                tokio::spawn(async move {
                    if let Ok(Some(Ok(child))) = spawn.await {
                        terminate_and_wait_owned(
                            child,
                            cleanup_timeout,
                            "late supervised spawn",
                            false,
                            reports,
                        )
                        .await;
                    }
                });
                return Err(SupervisedRunError::Timeout);
            }
        }
    };
    #[cfg(not(windows))]
    let child = {
        let _ = (cleanup_timeout, reports);
        tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(SupervisedRunError::Cancelled),
            spawned = spawn_retrying_busy_executable(&mut command, overall_deadline) => {
                spawned.map_err(SupervisedRunError::Spawn)?
            }
        }
    };
    Ok(child)
}

async fn run_supervised_with_observer<F>(
    request: SupervisedRunRequest,
    cancellation: &CancellationToken,
    deadline: Option<tokio::time::Instant>,
    reports: Option<TerminationReports>,
    observer: F,
) -> Result<SupervisedRunOutput, SupervisedRunError>
where
    F: FnOnce(Option<u32>) + Send,
{
    if cancellation.is_cancelled() {
        return Err(SupervisedRunError::Cancelled);
    }
    let SupervisedRunRequest {
        command,
        stdin,
        timeout,
        cleanup_timeout,
        max_output_bytes,
        overflow,
        stop_policy,
    } = request;
    let execution = SupervisedExecution {
        stdin,
        timeout,
        max_output_bytes,
        overflow,
    };
    // What a crash report names, read before the command is wrapped.
    let watched =
        exits::watching().then(|| (command.as_std().get_program().to_owned(), Instant::now()));
    // One absolute budget covers spawn and execution: a stalled process
    // creation (AV/EDR-wrapped CreateProcess) must not hold the caller — and
    // whatever lock the caller holds — for longer than the run itself may.
    let overall_deadline =
        deadline.unwrap_or_else(|| tokio::time::Instant::now() + execution.timeout);
    let child = spawn_supervised_child(
        command,
        cancellation,
        overall_deadline,
        cleanup_timeout,
        reports.clone(),
    )
    .await?;
    let mut guard = SupervisedChildGuard::arm_with(child, stop_policy, reports.clone());
    let pid = guard.child().id();
    observer(pid);

    let outcome = execute_child(
        guard.child_mut(),
        &execution,
        cancellation,
        Some(overall_deadline),
    )
    .await;
    // Asked while the guard is armed, so a run dropped during the wait still stops the group.
    let stopped_when_asked = outcome.is_err() && ask_to_stop(&mut guard, stop_policy).await;
    let child = guard.disarm();
    if outcome.is_err() {
        // A failed run may already have reaped its root while a descendant
        // still holds the output pipes. The group is still signalled then: a
        // descendant in the group keeps the group's id reserved, so the kill
        // reaches exactly the stragglers. Only a group with no members left
        // could have its id reused, which takes a PID wrap-around in between.
        terminate_and_wait_owned(
            child,
            cleanup_timeout,
            "supervised process",
            stopped_when_asked,
            reports,
        )
        .await;
    } else {
        send_report(
            reports.as_ref(),
            TerminationReport {
                requested: false,
                forced: false,
                exited: true,
                before_force: None,
            },
        );
    }
    // A run that timed out, was cancelled or failed was stopped on request.
    if let (Some((program, spawned)), Some(pid), Ok(output)) = (&watched, pid, &outcome) {
        report_command_exit(program, pid, &output.status, *spawned);
    }
    outcome
}

/// A completed command that died of a signal. Its exit code is not watched: non-zero is
/// normal for git.
fn report_command_exit(program: &OsStr, pid: u32, status: &ExitStatus, started: Instant) {
    let exe = program.to_string_lossy();
    let name = Path::new(program)
        .file_name()
        .unwrap_or(program)
        .to_string_lossy();
    exits::report_exit(
        Watch::Signals,
        &Exited {
            kind: "command",
            label: &name,
            exe: &exe,
            pid,
            started,
        },
        status,
        false,
    );
}

/// Owns a spawned child until its supervised run settles.
///
/// A run's future can be dropped before it settles: the session drops an
/// inline RPC handler on interrupt or socket teardown, aborts a request task
/// that outlives teardown, and runtime shutdown and panics drop whatever is
/// running. None of these reach the cancellation branch, and dropping the child
/// alone kills only its root (`kill_on_drop`), so descendants such as Git's
/// transport helpers would keep running with their connections open.
///
/// Dropping an armed guard therefore requests termination of the whole
/// ownership unit (`killpg(SIGKILL)` on Unix, job termination on Windows), but
/// only while the root is unreaped: `id()` stays `Some` until tokio reaps the
/// root, and until then its PID, and so the process-group id, cannot be
/// reused. A run dropped after the root was reaped (while a descendant still
/// holds the output pipes) is therefore not signalled.
///
/// Under [`StopPolicy::Force`] without reports, `Drop` never waits, spawns, or
/// blocks. The dropped child hands its root to tokio's orphan reaper, and
/// whichever process adopts the killed descendants reaps them. Callers that
/// must wait for cleanup to finish cancel the run's token instead.
///
/// Under [`StopPolicy::AskThenForce`], or when the run sends reports, `Drop`
/// sends `SIGTERM` at once and hands the wait, the forced stop and the report
/// to a background task on the current Tokio runtime. That task holds the
/// child in a `Force` guard, so it still kills the group if the runtime drops
/// it. Without a runtime, `Drop` kills at once as above.
struct SupervisedChildGuard {
    child: Option<Box<dyn ChildWrapper>>,
    stop_policy: StopPolicy,
    reports: Option<TerminationReports>,
    /// When the stop already requested ends in a forced stop; set once `SIGTERM` was sent.
    asked_until: Option<tokio::time::Instant>,
}

impl SupervisedChildGuard {
    fn arm(child: Box<dyn ChildWrapper>) -> Self {
        Self::arm_with(child, StopPolicy::Force, None)
    }

    fn arm_with(
        child: Box<dyn ChildWrapper>,
        stop_policy: StopPolicy,
        reports: Option<TerminationReports>,
    ) -> Self {
        Self {
            child: Some(child),
            stop_policy,
            reports,
            asked_until: None,
        }
    }

    fn child(&self) -> &dyn ChildWrapper {
        self.child
            .as_deref()
            .expect("an armed supervised child guard owns its child")
    }

    fn child_mut(&mut self) -> &mut dyn ChildWrapper {
        self.child
            .as_deref_mut()
            .expect("an armed supervised child guard owns its child")
    }

    /// Hands the child to its next owner once the run has settled.
    fn disarm(mut self) -> Box<dyn ChildWrapper> {
        self.reports = None;
        self.child
            .take()
            .expect("an armed supervised child guard owns its child")
    }
}

impl Drop for SupervisedChildGuard {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        let reports = self.reports.take();
        if child.id().is_none() {
            // Reaped already: nothing to stop.
            send_report(
                reports.as_ref(),
                TerminationReport {
                    requested: false,
                    forced: false,
                    exited: true,
                    before_force: None,
                },
            );
            return;
        }
        let ask = self.stop_policy == StopPolicy::AskThenForce && cfg!(unix);
        if (ask || reports.is_some())
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            // A stop already requested keeps its deadline instead of asking again.
            let asked_until = self.asked_until.or_else(|| {
                (ask && signal_stop_request(&*child))
                    .then(|| tokio::time::Instant::now() + GRACEFUL_STOP_WAIT)
            });
            // Armed here, not in the task: a task dropped unpolled still kills the group.
            runtime.spawn(stop_dropped_child(
                SupervisedChildGuard::arm(child),
                asked_until,
                reports,
            ));
            return;
        }
        terminate_dropped_child(&mut *child);
    }
}

/// The background half of a dropped [`StopPolicy::AskThenForce`] or reporting run.
async fn stop_dropped_child(
    mut guard: SupervisedChildGuard,
    asked_until: Option<tokio::time::Instant>,
    reports: Option<TerminationReports>,
) {
    let stopped_when_asked = match asked_until {
        Some(deadline) => {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            wait_for_exit(guard.child_mut(), left).await
        }
        None => false,
    };
    terminate_and_wait_owned(
        guard.disarm(),
        PROCESS_CLEANUP_WAIT_TIMEOUT,
        "dropped supervised process",
        stopped_when_asked,
        reports,
    )
    .await;
}

/// Under [`StopPolicy::AskThenForce`] on Unix, asks the process group to stop and waits up to
/// [`GRACEFUL_STOP_WAIT`]. `true` when the root exited in time.
async fn ask_to_stop(guard: &mut SupervisedChildGuard, stop_policy: StopPolicy) -> bool {
    if !(stop_policy == StopPolicy::AskThenForce
        && cfg!(unix)
        && signal_stop_request(guard.child()))
    {
        return false;
    }
    guard.asked_until = Some(tokio::time::Instant::now() + GRACEFUL_STOP_WAIT);
    wait_for_exit(guard.child_mut(), GRACEFUL_STOP_WAIT).await
}

/// Sends `SIGTERM` to the ownership unit. `false` when nothing could be asked.
fn signal_stop_request(child: &dyn ChildWrapper) -> bool {
    #[cfg(unix)]
    {
        match child.signal(libc::SIGTERM) {
            Ok(()) => true,
            // The group is gone, so the root has exited: waiting reads its status at once.
            Err(error) => {
                kill_target_is_gone(&error)
                    || (cfg!(target_os = "macos") && error.raw_os_error() == Some(libc::EPERM))
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child;
        false
    }
}

async fn wait_for_exit(child: &mut dyn ChildWrapper, limit: Duration) -> bool {
    matches!(tokio::time::timeout(limit, child.wait()).await, Ok(Ok(_)))
}

fn terminate_dropped_child(child: &mut dyn ChildWrapper) {
    if child.id().is_none() {
        return;
    }
    let mut report = ProcessCleanupReport::default();
    request_termination(child, &mut report);
    log_cleanup_failures("dropped supervised process", &report);
}

struct SupervisedExecution {
    stdin: Option<Vec<u8>>,
    timeout: Duration,
    max_output_bytes: usize,
    overflow: SupervisedOverflow,
}

enum ExecutionOutcome<T> {
    Completed(T),
    TimedOut,
    Cancelled,
}

async fn select_execution_outcome<F>(
    mut execution: std::pin::Pin<&mut F>,
    timeout: Duration,
    cancellation: &CancellationToken,
) -> ExecutionOutcome<F::Output>
where
    F: Future + ?Sized,
{
    select_execution_outcome_until(
        execution.as_mut(),
        tokio::time::Instant::now() + timeout,
        cancellation,
    )
    .await
}

async fn select_execution_outcome_until<F>(
    mut execution: std::pin::Pin<&mut F>,
    deadline: tokio::time::Instant,
    cancellation: &CancellationToken,
) -> ExecutionOutcome<F::Output>
where
    F: Future + ?Sized,
{
    tokio::select! {
        biased;
        () = cancellation.cancelled() => ExecutionOutcome::Cancelled,
        () = tokio::time::sleep_until(deadline) => {
            let completed = std::future::poll_fn(|context| {
                std::task::Poll::Ready(match execution.as_mut().poll(context) {
                    std::task::Poll::Ready(result) => Some(result),
                    std::task::Poll::Pending => None,
                })
            })
            .await;
            match completed {
                Some(result) => ExecutionOutcome::Completed(result),
                None => ExecutionOutcome::TimedOut,
            }
        },
        result = execution.as_mut() => ExecutionOutcome::Completed(result),
    }
}

async fn execute_child(
    child: &mut dyn ChildWrapper,
    request: &SupervisedExecution,
    cancellation: &CancellationToken,
    deadline: Option<tokio::time::Instant>,
) -> Result<SupervisedRunOutput, SupervisedRunError> {
    let stdout = child
        .stdout()
        .take()
        .ok_or(SupervisedRunError::Pipe { stream: "stdout" })?;
    let stderr = child
        .stderr()
        .take()
        .ok_or(SupervisedRunError::Pipe { stream: "stderr" })?;
    let stdin = match request.stdin.as_ref() {
        Some(_) => Some(
            child
                .stdin()
                .take()
                .ok_or(SupervisedRunError::Pipe { stream: "stdin" })?,
        ),
        None => {
            drop(child.stdin().take());
            None
        }
    };

    let outcome = {
        let execution = async {
            let stdin = write_stdin(stdin, request.stdin.as_deref());
            let stdout =
                collect_output(stdout, "stdout", request.max_output_bytes, request.overflow);
            let stderr =
                collect_output(stderr, "stderr", request.max_output_bytes, request.overflow);
            let wait = async { child.wait().await.map_err(SupervisedRunError::Wait) };
            let ((), stdout, stderr, status) = tokio::try_join!(stdin, stdout, stderr, wait)?;
            Ok(SupervisedRunOutput {
                status,
                stdout,
                stderr,
            })
        };
        tokio::pin!(execution);
        match deadline {
            Some(deadline) => {
                select_execution_outcome_until(execution.as_mut(), deadline, cancellation).await
            }
            None => {
                select_execution_outcome(execution.as_mut(), request.timeout, cancellation).await
            }
        }
    };

    match outcome {
        ExecutionOutcome::Completed(result) => result,
        ExecutionOutcome::TimedOut => Err(SupervisedRunError::Timeout),
        ExecutionOutcome::Cancelled => Err(SupervisedRunError::Cancelled),
    }
}

const MAX_STREAM_LINE_BYTES: usize = 1024 * 1024;

enum StdoutLineOutcome {
    Eof,
    StoppedEarly,
}

enum StreamingExecutionOutcome {
    StoppedEarly,
    Exited {
        status: ExitStatus,
        stderr: SupervisedStreamOutput,
    },
}

async fn stream_stdout_lines<F>(
    stdout: impl AsyncRead + Unpin,
    on_line: &std::sync::Mutex<F>,
) -> Result<StdoutLineOutcome, SupervisedRunError>
where
    F: FnMut(&str) -> LineControl + Send,
{
    let mut reader = BufReader::new(stdout);
    let mut line_buf = Vec::with_capacity(128);
    loop {
        line_buf.clear();
        let read = (&mut reader)
            .take((MAX_STREAM_LINE_BYTES + 1) as u64)
            .read_until(b'\n', &mut line_buf)
            .await
            .map_err(|source| SupervisedRunError::Read {
                stream: "stdout",
                source,
            })?;
        if read == 0 {
            return Ok(StdoutLineOutcome::Eof);
        }
        if line_buf.len() > MAX_STREAM_LINE_BYTES {
            return Err(SupervisedRunError::OutputLimit {
                stream: "stdout",
                max_bytes: MAX_STREAM_LINE_BYTES,
                observed_bytes: line_buf.len(),
            });
        }
        let trimmed = line_buf.strip_suffix(b"\n").unwrap_or(&line_buf);
        let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
        let line = String::from_utf8_lossy(trimmed);
        let control = {
            let mut callback = on_line
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            callback(line.as_ref())
        };
        if matches!(control, LineControl::Stop) {
            return Ok(StdoutLineOutcome::StoppedEarly);
        }
    }
}

async fn execute_streaming_child<F>(
    child: &mut dyn ChildWrapper,
    request: &SupervisedExecution,
    cancellation: &CancellationToken,
    deadline: tokio::time::Instant,
    on_line: &std::sync::Mutex<F>,
) -> Result<StreamingExecutionOutcome, SupervisedRunError>
where
    F: FnMut(&str) -> LineControl + Send,
{
    let stdout = child
        .stdout()
        .take()
        .ok_or(SupervisedRunError::Pipe { stream: "stdout" })?;
    let stderr = child
        .stderr()
        .take()
        .ok_or(SupervisedRunError::Pipe { stream: "stderr" })?;
    let stdin = match request.stdin.as_ref() {
        Some(_) => Some(
            child
                .stdin()
                .take()
                .ok_or(SupervisedRunError::Pipe { stream: "stdin" })?,
        ),
        None => {
            drop(child.stdin().take());
            None
        }
    };

    let outcome = {
        let execution = async {
            let stdin_fut = write_stdin(stdin, request.stdin.as_deref());
            let stderr_fut =
                collect_output(stderr, "stderr", request.max_output_bytes, request.overflow);
            let stdout_fut = stream_stdout_lines(stdout, on_line);
            tokio::pin!(stdin_fut, stderr_fut, stdout_fut);

            let mut stdin_done = request.stdin.is_none();
            let mut stderr_output: Option<SupervisedStreamOutput> = None;
            let mut stdout_eof = false;

            while !(stdin_done && stderr_output.is_some() && stdout_eof) {
                tokio::select! {
                    result = &mut stdin_fut, if !stdin_done => {
                        result?;
                        stdin_done = true;
                    }
                    result = &mut stderr_fut, if stderr_output.is_none() => {
                        stderr_output = Some(result?);
                    }
                    result = &mut stdout_fut, if !stdout_eof => {
                        match result? {
                            StdoutLineOutcome::Eof => stdout_eof = true,
                            StdoutLineOutcome::StoppedEarly => {
                                if let Some(status) =
                                    child.try_wait().map_err(SupervisedRunError::Wait)?
                                {
                                    let stderr = match stderr_output {
                                        Some(output) => output,
                                        None => stderr_fut.await?,
                                    };
                                    return Ok(StreamingExecutionOutcome::Exited {
                                        status,
                                        stderr,
                                    });
                                }
                                return Ok(StreamingExecutionOutcome::StoppedEarly);
                            }
                        }
                    }
                }
            }
            let status = child.wait().await.map_err(SupervisedRunError::Wait)?;
            Ok(StreamingExecutionOutcome::Exited {
                status,
                stderr: stderr_output.expect("stderr completed before wait"),
            })
        };
        tokio::pin!(execution);
        select_execution_outcome_until(execution.as_mut(), deadline, cancellation).await
    };

    match outcome {
        ExecutionOutcome::Completed(result) => result,
        ExecutionOutcome::TimedOut => Err(SupervisedRunError::Timeout),
        ExecutionOutcome::Cancelled => Err(SupervisedRunError::Cancelled),
    }
}

async fn write_stdin(
    stdin: Option<tokio::process::ChildStdin>,
    input: Option<&[u8]>,
) -> Result<(), SupervisedRunError> {
    let (Some(mut stdin), Some(input)) = (stdin, input) else {
        return Ok(());
    };
    stdin
        .write_all(input)
        .await
        .map_err(SupervisedRunError::Stdin)?;
    stdin.shutdown().await.map_err(SupervisedRunError::Stdin)
}

async fn collect_output(
    mut reader: impl AsyncRead + Unpin,
    stream: &'static str,
    max_bytes: usize,
    overflow: SupervisedOverflow,
) -> Result<SupervisedStreamOutput, SupervisedRunError> {
    let mut bytes = Vec::with_capacity(max_bytes.min(64 * 1024));
    // The tail is a ring: it never holds more than `max_bytes`.
    let mut tail = std::collections::VecDeque::new();
    let mut observed_bytes = 0usize;
    let mut buffer = vec![0u8; PROCESS_OUTPUT_READ_BUFFER_BYTES];
    loop {
        let read = reader
            .read(&mut buffer)
            .await
            .map_err(|source| SupervisedRunError::Read { stream, source })?;
        if read == 0 {
            break;
        }
        observed_bytes = observed_bytes.saturating_add(read);
        if overflow == SupervisedOverflow::Tail {
            let kept = &buffer[read.saturating_sub(max_bytes)..read];
            let excess = (tail.len() + kept.len()).saturating_sub(max_bytes);
            tail.drain(..excess);
            tail.extend(kept);
            continue;
        }
        let remaining = max_bytes.saturating_sub(bytes.len());
        bytes.extend_from_slice(&buffer[..read.min(remaining)]);
        if observed_bytes > max_bytes && overflow == SupervisedOverflow::Error {
            return Err(SupervisedRunError::OutputLimit {
                stream,
                max_bytes,
                observed_bytes,
            });
        }
    }
    if overflow == SupervisedOverflow::Tail {
        bytes = tail.into();
    }
    Ok(SupervisedStreamOutput {
        bytes,
        observed_bytes,
    })
}

pub(crate) async fn terminate_and_wait(child: &mut dyn ChildWrapper) -> ProcessCleanupReport {
    terminate_and_wait_with_timeout(child, PROCESS_CLEANUP_WAIT_TIMEOUT).await
}

async fn terminate_and_wait_with_timeout(
    child: &mut dyn ChildWrapper,
    wait_timeout: Duration,
) -> ProcessCleanupReport {
    let mut report = ProcessCleanupReport::default();
    if request_termination_with_mid_exit_grace(child, &mut report, wait_timeout).await {
        return report;
    }
    match tokio::time::timeout(wait_timeout, child.wait()).await {
        Ok(Ok(_)) => report.record_success(),
        Ok(Err(error)) => report.record_failure(format!("wait: {error}")),
        Err(_) => report.record_failure(format!(
            "wait timed out after {} ms",
            wait_timeout.as_millis()
        )),
    }
    report
}

/// Kills the ownership unit and waits for the root, then sends `reports` one
/// [`TerminationReport`]. The kill also sweeps a group whose root already stopped when asked
/// (`stopped_when_asked`), for descendants that ignored the request. A root that outlives
/// the wait is reaped in the background, and the report follows that reap.
async fn terminate_and_wait_owned(
    mut child: Box<dyn ChildWrapper>,
    wait_timeout: Duration,
    operation: &'static str,
    stopped_when_asked: bool,
    reports: Option<TerminationReports>,
) {
    let before_force = if stopped_when_asked {
        None
    } else {
        reports
            .as_ref()
            .and_then(|reports| reports.before_force.as_ref())
            .and_then(|check| child.id().map(|pid| check(pid)))
    };
    let mut report = ProcessCleanupReport::default();
    let stopped = move |exited| TerminationReport {
        requested: true,
        forced: !stopped_when_asked,
        exited,
        before_force,
    };
    if request_termination_with_mid_exit_grace(&mut *child, &mut report, wait_timeout).await {
        send_report(reports.as_ref(), stopped(true));
        log_cleanup_failures(operation, &report);
        return;
    }
    match tokio::time::timeout(wait_timeout, child.wait()).await {
        Ok(Ok(_)) => {
            report.record_success();
            send_report(reports.as_ref(), stopped(true));
        }
        Ok(Err(error)) => {
            report.record_failure(format!("wait: {error}"));
            send_report(reports.as_ref(), stopped(false));
        }
        Err(_) => {
            report.record_failure(format!(
                "wait timed out after {} ms",
                wait_timeout.as_millis()
            ));
            log_cleanup_failures(operation, &report);
            tokio::spawn(async move {
                let mut final_report = ProcessCleanupReport::default();
                match child.wait().await {
                    Ok(_) => {
                        final_report.record_success();
                        send_report(reports.as_ref(), stopped(true));
                    }
                    Err(error) => {
                        final_report.record_failure(format!("wait: {error}"));
                        send_report(reports.as_ref(), stopped(false));
                    }
                }
                if final_report.failure_count > 0 {
                    log_cleanup_failures(operation, &final_report);
                } else {
                    tracing::debug!(
                        operation,
                        attempted = final_report.attempted,
                        succeeded = final_report.succeeded,
                        "background supervised process reap completed"
                    );
                }
            });
            return;
        }
    }
    log_cleanup_failures(operation, &report);
}

/// Bounded grace wait on macOS when `killpg` returns `EPERM` while the group's
/// sole member is mid-exit before `waitid(WNOWAIT|WNOHANG)` sees it (#481).
#[cfg(target_os = "macos")]
const MACOS_MID_EXIT_REAP_GRACE: Duration = Duration::from_millis(50);

/// Like [`request_termination`], plus on macOS checks whether an `EPERM` group
/// kill came from a root that is already mid-exit: if the root reaps on its own
/// within [`MACOS_MID_EXIT_REAP_GRACE`], counts both the group stop and wait as
/// succeeded and returns `true` (already reaped). A root still running past the
/// grace window keeps the cleanup failure and falls back to killing the root.
async fn request_termination_with_mid_exit_grace(
    child: &mut dyn ChildWrapper,
    report: &mut ProcessCleanupReport,
    wait_timeout: Duration,
) -> bool {
    match child.start_kill() {
        Ok(()) => {
            report.record_success();
            return false;
        }
        Err(error) if kill_target_is_gone(&error) => {
            report.record_success();
            if matches!(child.try_wait(), Ok(Some(_))) {
                return false;
            }
        }
        Err(error) if only_exited_members_refused(child, &error) => {
            report.record_success();
            return false;
        }
        #[cfg(target_os = "macos")]
        Err(error) if error.raw_os_error() == Some(libc::EPERM) => {
            let grace = wait_timeout.min(MACOS_MID_EXIT_REAP_GRACE);
            if matches!(tokio::time::timeout(grace, child.wait()).await, Ok(Ok(_))) {
                report.record_success();
                report.record_success();
                return true;
            }
            report.record_failure(format!("kill ownership unit: {error}"));
        }
        Err(error) => {
            let _ = wait_timeout;
            report.record_failure(format!("kill ownership unit: {error}"));
        }
    }
    match child.inner_mut().start_kill() {
        Ok(()) => report.record_success(),
        Err(error) => report.record_failure(format!("kill root child: {error}")),
    }
    false
}

/// Kills the ownership unit, falling back to the root alone if that fails.
///
/// A process group that no longer exists (`ESRCH`) has nothing left to stop,
/// so it counts as stopped, not as a failure. Its leader, the root, has
/// normally exited with it and may already be reaped, so the root is killed
/// only if it still runs, having left its group: a kill by the PID of a
/// reaped root could reach an unrelated process. On macOS a group whose
/// members have all exited unreaped refuses the kill (`EPERM`); with the
/// root exited it too counts as stopped (`only_exited_members_refused`).
/// Windows needs no counterpart: terminating an empty job succeeds.
fn request_termination(child: &mut dyn ChildWrapper, report: &mut ProcessCleanupReport) {
    match child.start_kill() {
        Ok(()) => {
            report.record_success();
            return;
        }
        Err(error) if kill_target_is_gone(&error) => {
            report.record_success();
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
        }
        Err(error) if only_exited_members_refused(child, &error) => {
            report.record_success();
            return;
        }
        Err(error) => report.record_failure(format!("kill ownership unit: {error}")),
    }
    match child.inner_mut().start_kill() {
        Ok(()) => report.record_success(),
        Err(error) => report.record_failure(format!("kill root child: {error}")),
    }
}

/// Whether a refused group kill means the group has nothing left to stop. macOS refuses
/// (`EPERM`) a `killpg` whose members have all exited but are not yet reaped, where Linux
/// signals them; a root that exited on its own and is still unreaped leaves its group just
/// so. `EPERM` means no member could be signalled, so with the root exited there is nothing
/// a kill could still stop, and the root itself must not be killed by PID. Read without
/// reaping, so the owner still reads the root's status.
fn only_exited_members_refused(child: &dyn ChildWrapper, error: &io::Error) -> bool {
    #[cfg(target_os = "macos")]
    {
        crate::process::group_kill_refusal_is_stopped(
            error.raw_os_error(),
            crate::process::exited_status(child).is_some(),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (child, error);
        false
    }
}

fn kill_target_is_gone(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

pub(crate) fn log_cleanup_failures(operation: &'static str, report: &ProcessCleanupReport) {
    if report.failure_count > 0 {
        tracing::warn!(
            operation,
            attempted = report.attempted,
            succeeded = report.succeeded,
            failure_count = report.failure_count,
            failures = ?report.failures,
            "supervised process cleanup was incomplete"
        );
    }
}

#[cfg(not(windows))]
fn spawn_wrapped(command: &mut CommandWrap) -> io::Result<Box<dyn ChildWrapper>> {
    command.spawn()
}

#[cfg(not(windows))]
const SPAWN_BUSY_RETRY_DELAY: Duration = Duration::from_millis(25);
#[cfg(not(windows))]
const SPAWN_BUSY_RETRY_BUDGET: Duration = Duration::from_secs(1);

/// Spawns the command, retrying briefly while the executable is busy.
///
/// Linux refuses to execute a file that any process still holds open for
/// writing (`ETXTBSY`). A freshly installed or rewritten executable hits this
/// when the writer is still closing it, or when another thread of this
/// process forked between the writer's open and close and the child has not
/// exec'd yet. The condition clears within milliseconds, so the spawn retries
/// for at most one second inside the caller's deadline; every other error,
/// and a deadline that would be crossed by the next retry, returns
/// immediately.
///
/// Shared by the supervised runner and provider-terminal helper launchers.
#[cfg(not(windows))]
pub(crate) async fn spawn_retrying_busy_executable(
    command: &mut CommandWrap,
    deadline: tokio::time::Instant,
) -> io::Result<Box<dyn ChildWrapper>> {
    let retry_until = deadline.min(tokio::time::Instant::now() + SPAWN_BUSY_RETRY_BUDGET);
    loop {
        match spawn_wrapped(command) {
            Err(error)
                if error.kind() == io::ErrorKind::ExecutableFileBusy
                    && tokio::time::Instant::now() + SPAWN_BUSY_RETRY_DELAY < retry_until =>
            {
                tokio::time::sleep(SPAWN_BUSY_RETRY_DELAY).await;
            }
            result => return result,
        }
    }
}

#[cfg(windows)]
fn spawn_wrapped(command: &mut CommandWrap) -> io::Result<Box<dyn ChildWrapper>> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE},
        System::Threading::GetCurrentProcess,
    };

    let mut duplicated: HANDLE = std::ptr::null_mut();
    let result = command.spawn_with(|command| {
        let child = command.spawn()?;
        let raw_handle = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("spawned process handle is unavailable"))?;
        let process = raw_handle.cast();
        // SAFETY: the source process handle belongs to the newly spawned child,
        // both process pseudo-handles refer to the current process, and
        // `duplicated` is valid writable storage for the new owned handle.
        if unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                process,
                GetCurrentProcess(),
                &mut duplicated,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            cleanup_failed_windows_spawn_handle(process, "duplicate process handle");
            return Err(error);
        }
        Ok(child)
    });

    if result.is_err() && !duplicated.is_null() {
        cleanup_failed_windows_spawn_handle(duplicated, "process-wrap hook");
    }
    if !duplicated.is_null() {
        // SAFETY: this closes the duplicate created above exactly once. The
        // wrapped child retains its original process handle on success.
        unsafe { CloseHandle(duplicated) };
    }
    result
}

#[cfg(windows)]
fn cleanup_failed_windows_spawn_handle(
    process: windows_sys::Win32::Foundation::HANDLE,
    stage: &'static str,
) {
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::Threading::{TerminateProcess, WaitForSingleObject},
    };

    const SPAWN_FAILURE_WAIT_MS: u32 = 5_000;

    // SAFETY: the handle names the newly spawned process and remains valid
    // through this bounded termination and wait sequence.
    let terminated = unsafe { TerminateProcess(process, 1) };
    // SAFETY: the same live process handle may be synchronously waited.
    let waited = unsafe { WaitForSingleObject(process, SPAWN_FAILURE_WAIT_MS) };
    if terminated == 0 || waited != WAIT_OBJECT_0 {
        let error = io::Error::last_os_error();
        tracing::warn!(
            stage,
            error = %super::cleanup::bound_process_cleanup_failure(error),
            "failed to fully clean up process-wrap spawn failure"
        );
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::Future,
        pin::Pin,
        process::{ExitStatus, Stdio},
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        task::{Context, Poll},
    };

    use tokio::{process::Child, sync::watch};

    use super::*;

    #[derive(Debug)]
    struct TrackingChild {
        child: Child,
        kill_calls: Arc<AtomicUsize>,
        wait_calls: Arc<AtomicUsize>,
        kill_error: Option<fn() -> io::Error>,
    }

    #[derive(Debug)]
    struct ControlledExecution<T> {
        ready: Arc<AtomicBool>,
        output: Option<T>,
        polls: Arc<AtomicUsize>,
    }

    impl<T: Unpin> Future for ControlledExecution<T> {
        type Output = T;

        fn poll(mut self: Pin<&mut Self>, _context: &mut Context<'_>) -> Poll<Self::Output> {
            self.polls.fetch_add(1, Ordering::SeqCst);
            if self.ready.load(Ordering::SeqCst) {
                Poll::Ready(
                    self.output
                        .take()
                        .expect("controlled execution must complete only once"),
                )
            } else {
                Poll::Pending
            }
        }
    }

    impl ChildWrapper for TrackingChild {
        fn inner(&self) -> &dyn ChildWrapper {
            &self.child
        }

        fn inner_mut(&mut self) -> &mut dyn ChildWrapper {
            &mut self.child
        }

        fn into_inner(self: Box<Self>) -> Box<dyn ChildWrapper> {
            Box::new(self.child)
        }

        fn start_kill(&mut self) -> io::Result<()> {
            self.kill_calls.fetch_add(1, Ordering::SeqCst);
            match self.kill_error {
                Some(error) => Err(error()),
                None => self.child.start_kill(),
            }
        }

        fn wait(&mut self) -> Pin<Box<dyn Future<Output = io::Result<ExitStatus>> + Send + '_>> {
            self.wait_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(self.child.wait())
        }
    }

    /// A process ID above every supported `pid_max`, so even a misused fake ID
    /// names no process.
    const NONEXISTENT_PROCESS_ID: u32 = 2_147_483_647;

    #[derive(Debug)]
    struct PendingChild {
        id: Option<u32>,
        kill_calls: Arc<AtomicUsize>,
        wait_calls: Arc<AtomicUsize>,
    }

    impl ChildWrapper for PendingChild {
        fn inner(&self) -> &dyn ChildWrapper {
            self
        }

        fn inner_mut(&mut self) -> &mut dyn ChildWrapper {
            self
        }

        fn into_inner(self: Box<Self>) -> Box<dyn ChildWrapper> {
            self
        }

        fn id(&self) -> Option<u32> {
            self.id
        }

        fn start_kill(&mut self) -> io::Result<()> {
            self.kill_calls.fetch_add(1, Ordering::SeqCst);
            Err(io::Error::other("injected pending-child kill failure"))
        }

        fn wait(&mut self) -> Pin<Box<dyn Future<Output = io::Result<ExitStatus>> + Send + '_>> {
            self.wait_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(std::future::pending())
        }
    }

    #[derive(Debug)]
    struct DelayedReapChild {
        release: watch::Receiver<bool>,
        wait_calls: Arc<AtomicUsize>,
        drop_calls: Arc<AtomicUsize>,
    }

    impl Drop for DelayedReapChild {
        fn drop(&mut self) {
            self.drop_calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl ChildWrapper for DelayedReapChild {
        fn inner(&self) -> &dyn ChildWrapper {
            self
        }

        fn inner_mut(&mut self) -> &mut dyn ChildWrapper {
            self
        }

        fn into_inner(self: Box<Self>) -> Box<dyn ChildWrapper> {
            self
        }

        fn start_kill(&mut self) -> io::Result<()> {
            Ok(())
        }

        fn wait(&mut self) -> Pin<Box<dyn Future<Output = io::Result<ExitStatus>> + Send + '_>> {
            self.wait_calls.fetch_add(1, Ordering::SeqCst);
            let mut release = self.release.clone();
            Box::pin(async move {
                while !*release.borrow() {
                    release
                        .changed()
                        .await
                        .map_err(|_| io::Error::other("reap release sender dropped"))?;
                }
                Ok(successful_exit_status())
            })
        }
    }

    #[cfg(unix)]
    fn successful_exit_status() -> ExitStatus {
        use std::os::unix::process::ExitStatusExt;

        ExitStatus::from_raw(0)
    }

    #[cfg(windows)]
    fn successful_exit_status() -> ExitStatus {
        use std::os::windows::process::ExitStatusExt;

        ExitStatus::from_raw(0)
    }

    fn pending_child(id: Option<u32>) -> (Box<PendingChild>, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        let kill_calls = Arc::new(AtomicUsize::new(0));
        let wait_calls = Arc::new(AtomicUsize::new(0));
        (
            Box::new(PendingChild {
                id,
                kill_calls: Arc::clone(&kill_calls),
                wait_calls: Arc::clone(&wait_calls),
            }),
            kill_calls,
            wait_calls,
        )
    }

    fn completed_command() -> Command {
        #[cfg(windows)]
        {
            let mut command = Command::new("cmd.exe");
            command.args(["/d", "/s", "/c", "exit /b 0"]);
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = Command::new("sh");
            command.args(["-c", "exit 0"]);
            command
        }
    }

    fn tracking_child_for(
        mut command: Command,
        fail_kill: bool,
    ) -> (Box<TrackingChild>, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        let child = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("tracking child should spawn");
        let kill_calls = Arc::new(AtomicUsize::new(0));
        let wait_calls = Arc::new(AtomicUsize::new(0));
        (
            Box::new(TrackingChild {
                child,
                kill_calls: Arc::clone(&kill_calls),
                wait_calls: Arc::clone(&wait_calls),
                kill_error: if fail_kill {
                    Some(|| io::Error::other("injected kill failure"))
                } else {
                    None
                },
            }),
            kill_calls,
            wait_calls,
        )
    }

    fn tracking_child(fail_kill: bool) -> (Box<TrackingChild>, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        tracking_child_for(completed_command(), fail_kill)
    }

    fn execution() -> SupervisedExecution {
        SupervisedExecution {
            stdin: None,
            timeout: Duration::from_secs(5),
            max_output_bytes: 1024,
            overflow: SupervisedOverflow::Error,
        }
    }

    fn controlled_execution<T>(
        output: T,
    ) -> (ControlledExecution<T>, Arc<AtomicBool>, Arc<AtomicUsize>) {
        let ready = Arc::new(AtomicBool::new(false));
        let polls = Arc::new(AtomicUsize::new(0));
        (
            ControlledExecution {
                ready: Arc::clone(&ready),
                output: Some(output),
                polls: Arc::clone(&polls),
            },
            ready,
            polls,
        )
    }

    #[cfg(target_os = "linux")]
    fn busy_executable_fixture(directory: &std::path::Path) -> (std::path::PathBuf, std::fs::File) {
        use std::os::unix::fs::PermissionsExt;

        let path = directory.join("busy.sh");
        std::fs::write(&path, "#!/bin/sh\nprintf ok\n").expect("write fixture script");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
            .expect("fixture script permissions");
        let writer = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("hold the fixture script open for writing");
        (path, writer)
    }

    #[cfg(target_os = "linux")]
    fn busy_executable_request(path: &std::path::Path, timeout: Duration) -> SupervisedRunRequest {
        let mut command = Command::new(path);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        SupervisedRunRequest {
            command,
            stdin: None,
            timeout,
            cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
            max_output_bytes: 1024,
            stop_policy: StopPolicy::Force,
            overflow: SupervisedOverflow::Error,
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn spawn_retries_while_the_executable_is_still_open_for_writing() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let (path, writer) = busy_executable_fixture(directory.path());
        let cancellation = CancellationToken::new();
        let run = tokio::spawn({
            let request = busy_executable_request(&path, Duration::from_secs(5));
            let cancellation = cancellation.clone();
            async move { run_supervised(request, &cancellation).await }
        });
        // The first attempts must fail with ETXTBSY while the writer is open.
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            !run.is_finished(),
            "spawn must keep retrying while the script is busy"
        );
        drop(writer);

        let output = run
            .await
            .expect("supervised run task")
            .expect("spawn must succeed once the writer closes");
        assert!(output.status.success());
        assert_eq!(output.stdout.bytes, b"ok");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn spawn_stops_retrying_a_busy_executable_at_the_run_deadline() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let (path, _writer) = busy_executable_fixture(directory.path());
        let cancellation = CancellationToken::new();
        let started = std::time::Instant::now();
        let error = run_supervised(
            busy_executable_request(&path, Duration::from_millis(100)),
            &cancellation,
        )
        .await
        .expect_err("a permanently busy executable must not spawn");

        assert!(
            matches!(&error, SupervisedRunError::Spawn(source) if source.kind() == io::ErrorKind::ExecutableFileBusy),
            "unexpected error: {error:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "retries must stop at the run deadline, not the retry budget"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn cancelling_a_held_spawn_never_starts_the_child() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let (path, writer) = busy_executable_fixture(directory.path());
        let cancellation = CancellationToken::new();
        let spawned = Arc::new(AtomicUsize::new(0));
        let run = tokio::spawn({
            let request = busy_executable_request(&path, Duration::from_secs(30));
            let (cancellation, spawned) = (cancellation.clone(), spawned.clone());
            async move {
                run_supervised_with_spawn_observer(request, &cancellation, move |_| {
                    spawned.fetch_add(1, Ordering::SeqCst);
                })
                .await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !run.is_finished(),
            "the spawn is held while the script is busy"
        );
        let started = std::time::Instant::now();
        cancellation.cancel();
        let error = run
            .await
            .expect("supervised run task")
            .expect_err("a cancelled run must not succeed");
        assert!(
            matches!(error, SupervisedRunError::Cancelled),
            "unexpected error: {error:?}"
        );
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "cancellation must end the held spawn, not the retry budget"
        );
        // Released after the cancelled call returned: nothing may start it now.
        drop(writer);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(spawned.load(Ordering::SeqCst), 0, "the child was started");
    }

    #[tokio::test]
    async fn pre_cancelled_run_rejects_before_spawning_the_command() {
        let cancellation = CancellationToken::new();
        cancellation.cancel();
        let error = run_supervised(
            SupervisedRunRequest {
                command: Command::new("bibcode-command-that-must-not-exist"),
                stdin: None,
                timeout: Duration::from_secs(5),
                cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
                max_output_bytes: 1024,
                stop_policy: StopPolicy::Force,
                overflow: SupervisedOverflow::Error,
            },
            &cancellation,
        )
        .await
        .expect_err("pre-cancelled execution must not attempt to spawn");

        assert!(matches!(error, SupervisedRunError::Cancelled));
    }

    #[tokio::test(start_paused = true)]
    async fn ready_execution_wins_the_timeout_wake_without_a_separate_waker() {
        let expected_status = successful_exit_status();
        let completed: Result<SupervisedRunOutput, SupervisedRunError> = Ok(SupervisedRunOutput {
            status: expected_status,
            stdout: SupervisedStreamOutput {
                bytes: b"stdout complete".to_vec(),
                observed_bytes: 15,
            },
            stderr: SupervisedStreamOutput {
                bytes: b"stderr complete".to_vec(),
                observed_bytes: 15,
            },
        });
        let (execution, ready, polls) = controlled_execution(completed);
        tokio::pin!(execution);
        let cancellation = CancellationToken::new();
        let outcome =
            select_execution_outcome(execution.as_mut(), Duration::from_secs(5), &cancellation);
        tokio::pin!(outcome);

        std::future::poll_fn(|context| {
            assert!(
                outcome.as_mut().poll(context).is_pending(),
                "the controlled complete execution must start pending"
            );
            std::task::Poll::Ready(())
        })
        .await;
        assert_eq!(polls.load(Ordering::SeqCst), 1);

        ready.store(true, Ordering::SeqCst);
        tokio::time::advance(Duration::from_secs(5)).await;

        let ExecutionOutcome::Completed(output) = outcome.await else {
            panic!("completed execution must win over the simultaneous timeout wake");
        };
        let output = output.expect("controlled execution output");
        assert_eq!(output.status, expected_status);
        assert_eq!(output.stdout.bytes, b"stdout complete");
        assert_eq!(output.stderr.bytes, b"stderr complete");
        assert_eq!(polls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn pending_execution_still_times_out_at_the_boundary() {
        let (execution, _ready, polls) = controlled_execution(37usize);
        tokio::pin!(execution);
        let cancellation = CancellationToken::new();
        let outcome =
            select_execution_outcome(execution.as_mut(), Duration::from_secs(5), &cancellation);
        tokio::pin!(outcome);

        std::future::poll_fn(|context| {
            assert!(outcome.as_mut().poll(context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        tokio::time::advance(Duration::from_secs(5)).await;

        assert!(matches!(outcome.await, ExecutionOutcome::TimedOut));
        assert_eq!(polls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn pending_execution_does_not_reanchor_a_precomputed_absolute_deadline() {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        tokio::time::advance(Duration::from_secs(4)).await;
        let (execution, _ready, polls) = controlled_execution(37usize);
        tokio::pin!(execution);
        let cancellation = CancellationToken::new();
        let outcome = select_execution_outcome_until(execution.as_mut(), deadline, &cancellation);
        tokio::pin!(outcome);

        std::future::poll_fn(|context| {
            assert!(outcome.as_mut().poll(context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        tokio::time::advance(Duration::from_secs(1)).await;

        assert!(matches!(outcome.await, ExecutionOutcome::TimedOut));
        assert_eq!(polls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_wins_over_simultaneous_completion_and_timeout() {
        let (execution, ready, polls) = controlled_execution(37usize);
        tokio::pin!(execution);
        let cancellation = CancellationToken::new();
        let outcome =
            select_execution_outcome(execution.as_mut(), Duration::from_secs(5), &cancellation);
        tokio::pin!(outcome);

        std::future::poll_fn(|context| {
            assert!(outcome.as_mut().poll(context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        ready.store(true, Ordering::SeqCst);
        cancellation.cancel();
        tokio::time::advance(Duration::from_secs(5)).await;

        assert!(matches!(outcome.await, ExecutionOutcome::Cancelled));
        assert_eq!(polls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn missing_required_stream_still_kills_and_waits() {
        let (mut child, kill_calls, wait_calls) = tracking_child(false);
        let error = execute_child(&mut *child, &execution(), &CancellationToken::new(), None)
            .await
            .expect_err("missing stdout should fail");
        assert!(matches!(
            error,
            SupervisedRunError::Pipe { stream: "stdout" }
        ));

        let report = terminate_and_wait(&mut *child).await;
        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
        assert_eq!(report.attempted, 2);
    }

    #[tokio::test]
    async fn failed_kill_still_waits_and_bounds_cleanup_failures() {
        let (mut child, kill_calls, wait_calls) = tracking_child(true);
        let report = terminate_and_wait(&mut *child).await;
        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
        assert_eq!(report.attempted, 3);
        assert_eq!(report.failure_count, 1);
        assert!(report.failures[0].chars().count() <= 160);

        let mut bounded = ProcessCleanupReport::default();
        for index in 0..32 {
            bounded.record_failure(format!("{index}:{}", "x".repeat(1_000)));
        }
        assert_eq!(bounded.failure_count, 32);
        assert_eq!(bounded.failures.len(), 8);
        assert!(
            bounded
                .failures
                .iter()
                .all(|failure| failure.chars().count() <= 160)
        );
    }

    /// A real child spawned the way the supervised runner and the provider
    /// runtime spawn theirs, running a command that exits at once.
    #[cfg(unix)]
    fn spawn_completed_supervised_child() -> Box<dyn ChildWrapper> {
        let mut command = completed_command();
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut command = CommandWrap::from(command);
        configure_supervised_background_command_wrap(&mut command);
        command.spawn().expect("supervised child should spawn")
    }

    /// Cleanup that finds the process group already gone has nothing left to
    /// stop (#83). `wait` reaps the root and the rest of its group, as when a
    /// run fails after its command exited; `try_wait` reaps the root behind
    /// tokio's back, as provider admission does for a provider that exited
    /// before it was attributed.
    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_of_an_already_reaped_process_group_reports_no_failure() {
        let mut waited = spawn_completed_supervised_child();
        waited
            .wait()
            .await
            .expect("reap the root and its process group");
        let mut polled = spawn_completed_supervised_child();
        tokio::time::timeout(Duration::from_secs(5), async {
            while polled.try_wait().expect("poll the root").is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the completed command exits");

        for (shape, mut child) in [("polled", polled), ("waited", waited)] {
            let report = terminate_and_wait(&mut *child).await;

            assert_eq!(report.failure_count, 0, "{shape}: {:?}", report.failures);
            assert_eq!(report.attempted, report.succeeded, "{shape}");
        }
    }

    /// A root that moves itself into another process group leaves its own
    /// group empty, so the group kill finds nothing (`ESRCH`) while the root
    /// still runs: cleanup must still kill it directly.
    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_still_kills_a_root_that_left_its_process_group() {
        let mut command = Command::new("sleep");
        command
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: getpgrp reads this process's group. The hook only calls the
        // async-signal-safe setpgid, after the wrapper has made the child the
        // leader of its own group, to join this test process's group.
        let group = unsafe { libc::getpgrp() };
        unsafe {
            command.pre_exec(move || {
                if libc::setpgid(0, group) == 0 {
                    Ok(())
                } else {
                    Err(io::Error::last_os_error())
                }
            });
        }
        let mut command = CommandWrap::from(command);
        configure_supervised_background_command_wrap(&mut command);
        let mut child = command.spawn().expect("supervised child should spawn");

        let report = terminate_and_wait(&mut *child).await;

        assert_eq!(report.failure_count, 0, "{:?}", report.failures);
        assert_eq!(report.attempted, report.succeeded);
    }

    #[cfg(unix)]
    #[derive(Clone, Default)]
    struct CapturedLog(Arc<std::sync::Mutex<Vec<u8>>>);

    #[cfg(unix)]
    impl io::Write for CapturedLog {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0
                .lock()
                .expect("captured log")
                .extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// The path that logged "supervised process cleanup was incomplete" for an
    /// already-exited group: a failed run hands its child to owned cleanup. In a
    /// process of its own, where no sibling test can turn the warning off for this
    /// capture and so pass the absence check without checking anything.
    #[cfg(unix)]
    #[tokio::test]
    async fn owned_cleanup_of_an_already_reaped_process_group_logs_no_warning() {
        let Some(isolated) = crate::test_support::in_own_process(
            "process::supervised::tests::owned_cleanup_of_an_already_reaped_process_group_logs_no_warning",
        ) else {
            return;
        };
        let log = CapturedLog::default();
        let _logging = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_ansi(false)
                .with_writer({
                    let log = log.clone();
                    move || log.clone()
                })
                .finish(),
        );
        let mut child = spawn_completed_supervised_child();
        child
            .wait()
            .await
            .expect("reap the root and its process group");

        terminate_and_wait_owned(
            child,
            PROCESS_CLEANUP_WAIT_TIMEOUT,
            "supervised process",
            false,
            None,
        )
        .await;

        let text =
            || String::from_utf8(log.0.lock().expect("captured log").clone()).expect("UTF-8 log");
        assert!(!text().contains("cleanup was incomplete"), "{}", text());

        // The same warning, for a cleanup that did fail, reaches this capture.
        let mut failed = ProcessCleanupReport::default();
        failed.record_failure("probe");
        log_cleanup_failures("supervised process", &failed);
        assert!(text().contains("cleanup was incomplete"), "{}", text());
        isolated.complete();
    }

    /// Only a target that no longer exists is exempt (or, on macOS, a refused
    /// group whose root has exited or exits during the mid-exit grace window):
    /// any other kill error on a running process is still a cleanup failure,
    /// and the root is still killed directly.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_refused_ownership_unit_kill_is_still_a_cleanup_failure() {
        let mut running = Command::new("sh");
        running.args(["-c", "sleep 30"]);
        let (mut child, kill_calls, _wait_calls) = tracking_child_for(running, false);
        child.kill_error = Some(|| io::Error::from_raw_os_error(libc::EPERM));

        let report = terminate_and_wait(&mut *child).await;

        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            report.failures,
            [format!(
                "kill ownership unit: {}",
                io::Error::from_raw_os_error(libc::EPERM)
            )]
        );
        // The ownership unit failed; the root kill and the wait succeeded.
        assert_eq!((report.attempted, report.succeeded), (3, 2));
    }

    /// #481: On macOS, Darwin returns `EPERM` from `killpg` while the group's
    /// only member is mid-exit before `waitid(WNOWAIT|WNOHANG)` reports it.
    /// If the root exits on its own within the bounded wait, no cleanup failure
    /// is recorded.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_macos_refused_group_kill_on_mid_exit_root_reports_no_cleanup_failure() {
        #[derive(Debug)]
        struct MidExitEpermChild {
            kill_calls: Arc<AtomicUsize>,
            wait_calls: Arc<AtomicUsize>,
        }

        impl ChildWrapper for MidExitEpermChild {
            fn inner(&self) -> &dyn ChildWrapper {
                self
            }

            fn inner_mut(&mut self) -> &mut dyn ChildWrapper {
                self
            }

            fn into_inner(self: Box<Self>) -> Box<dyn ChildWrapper> {
                self
            }

            fn id(&self) -> Option<u32> {
                None
            }

            fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
                Ok(None)
            }

            fn start_kill(&mut self) -> io::Result<()> {
                self.kill_calls.fetch_add(1, Ordering::SeqCst);
                Err(io::Error::from_raw_os_error(libc::EPERM))
            }

            fn wait(
                &mut self,
            ) -> Pin<Box<dyn Future<Output = io::Result<ExitStatus>> + Send + '_>> {
                self.wait_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(successful_exit_status()) })
            }
        }

        let kill_calls = Arc::new(AtomicUsize::new(0));
        let wait_calls = Arc::new(AtomicUsize::new(0));
        let mut child: Box<dyn ChildWrapper> = Box::new(MidExitEpermChild {
            kill_calls: Arc::clone(&kill_calls),
            wait_calls: Arc::clone(&wait_calls),
        });

        let report = terminate_and_wait(&mut *child).await;

        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
        assert!(
            report.failures.is_empty(),
            "mid-exit EPERM whose root reaps cleanly must not fail: {:?}",
            report.failures
        );
        assert_eq!((report.attempted, report.succeeded), (2, 2));
    }

    #[tokio::test]
    async fn pending_child_with_failed_owner_and_root_kills_returns_bounded_report() {
        let (mut child, kill_calls, wait_calls) = pending_child(Some(NONEXISTENT_PROCESS_ID));
        let cleanup =
            tokio::time::timeout(Duration::from_secs(3), terminate_and_wait(&mut *child)).await;
        let report = cleanup.expect("cleanup must return within its bounded wait deadline");

        assert_eq!(kill_calls.load(Ordering::SeqCst), 2);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
        assert_eq!(report.attempted, 3);
        assert_eq!(report.failure_count, 3);
        assert!(
            report
                .failures
                .iter()
                .all(|failure| failure.chars().count() <= 160)
        );
    }

    #[tokio::test]
    async fn owned_cleanup_retains_reaper_after_initial_wait_timeout() {
        let (release, release_receiver) = watch::channel(false);
        let wait_calls = Arc::new(AtomicUsize::new(0));
        let drop_calls = Arc::new(AtomicUsize::new(0));
        let child: Box<dyn ChildWrapper> = Box::new(DelayedReapChild {
            release: release_receiver,
            wait_calls: Arc::clone(&wait_calls),
            drop_calls: Arc::clone(&drop_calls),
        });

        terminate_and_wait_owned(
            child,
            Duration::from_millis(10),
            "delayed-reap test process",
            false,
            None,
        )
        .await;

        tokio::time::timeout(Duration::from_secs(1), async {
            while wait_calls.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("background reaper must take ownership after the initial wait expires");
        assert_eq!(
            drop_calls.load(Ordering::SeqCst),
            0,
            "child owner must remain live while the background wait is pending"
        );

        release.send_replace(true);
        tokio::time::timeout(Duration::from_secs(1), async {
            while drop_calls.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("background reaper must release its owner after wait completes");
        assert_eq!(wait_calls.load(Ordering::SeqCst), 2);
        assert_eq!(drop_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn dropping_an_armed_guard_terminates_the_child_once_without_waiting() {
        let (child, kill_calls, wait_calls) = tracking_child(false);

        drop(SupervisedChildGuard::arm(child));

        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_disarmed_guard_hands_the_child_over_without_signalling_it() {
        let (child, kill_calls, wait_calls) = tracking_child(false);

        let mut child = SupervisedChildGuard::arm(child).disarm();
        child
            .wait()
            .await
            .expect("the new owner can still reap the child");
        drop(child);

        assert_eq!(kill_calls.load(Ordering::SeqCst), 0);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_guard_whose_root_was_reaped_does_not_signal_its_id() {
        let (mut child, kill_calls, _wait_calls) = tracking_child(false);
        child.wait().await.expect("reap the completed root");
        assert_eq!(child.id(), None, "tokio retires the id once it reaps");

        drop(SupervisedChildGuard::arm(child));

        assert_eq!(kill_calls.load(Ordering::SeqCst), 0);
    }

    /// The background stop of a dropped ask-first run may never be polled, when its runtime
    /// ends first. The group must still be killed then, as a plain dropped run is.
    #[cfg(unix)]
    #[test]
    fn git_stop_a_dropped_run_is_killed_even_if_its_background_stop_never_runs() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let (child, kill_calls, _wait_calls) = runtime.block_on(async { tracking_child(false) });

        runtime.block_on(async {
            drop(SupervisedChildGuard::arm_with(
                child,
                StopPolicy::AskThenForce,
                None,
            ));
        });
        drop(runtime);

        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_guard_without_a_root_id_is_not_signalled() {
        let (child, kill_calls, wait_calls) = pending_child(None);

        drop(SupervisedChildGuard::arm(child));

        assert_eq!(kill_calls.load(Ordering::SeqCst), 0);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_dropped_guard_falls_back_to_the_root_and_never_waits() {
        let (child, kill_calls, wait_calls) = pending_child(Some(NONEXISTENT_PROCESS_ID));

        drop(SupervisedChildGuard::arm(child));

        // The ownership-unit kill fails, so the root is killed directly; the
        // child never exits, so any wait would hang this test.
        assert_eq!(kill_calls.load(Ordering::SeqCst), 2);
        assert_eq!(wait_calls.load(Ordering::SeqCst), 0);
    }

    /// This isolated subreaper adopts the double-forked helper as soon as its
    /// intermediate shell exits, so only this process can reap it. A parent
    /// shell can reap a killed helper while waiting for any child, even `mv`
    /// after publishing the PIDs, leaving the adopter nothing to observe.
    /// Killing the adopted helper proves the guard signals the whole process
    /// group; tokio must also reap the root.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_dropped_run_kills_its_process_group_and_leaves_no_zombie_root() {
        use crate::test_support::{reexec, run_on_current_thread};

        const TEST: &str = "process::supervised::tests::a_dropped_run_kills_its_process_group_and_leaves_no_zombie_root";
        let Some(phase) = reexec::enter(TEST, "subreaper") else {
            reexec::run(TEST, "subreaper", None, |_| {});
            return;
        };
        // SAFETY: prctl has no pointer arguments here and changes only this
        // isolated test process.
        assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) }, 0);
        let directory = tempfile::tempdir().expect("subreaper fixture");
        let pids_path = directory.path().join("pids");

        run_on_current_thread(async {
            let mut command = Command::new("sh");
            command
                .args([
                    "-c",
                    "helper=$(sleep 30 >/dev/null 2>&1 & echo $!); printf '%s %s' \"$$\" \"$helper\" > \"$1.tmp\" && mv \"$1.tmp\" \"$1\"; exec sleep 30",
                    "tree",
                ])
                .arg(&pids_path)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let request = SupervisedRunRequest {
                command,
                stdin: None,
                timeout: Duration::from_secs(30),
                cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
                max_output_bytes: 1024,
                stop_policy: StopPolicy::Force,
                overflow: SupervisedOverflow::Error,
            };
            let cancellation = CancellationToken::new();
            let mut run = Box::pin(run_supervised(request, &cancellation));
            tokio::select! {
                () = async {
                    while !pids_path.exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                } => {}
                result = &mut run => panic!("the tree must still be running, got {result:?}"),
            }
            let pids = std::fs::read_to_string(&pids_path).expect("fixture PIDs");
            let (root, helper) = pids.split_once(' ').expect("root and helper PIDs");
            let root = root.parse::<libc::pid_t>().expect("numeric root PID");
            let helper = helper.parse::<libc::pid_t>().expect("numeric helper PID");

            drop(run);

            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let helper_status = loop {
                let mut status = 0;
                // SAFETY: waitpid targets only the fixture helper and writes a
                // valid status. The helper becomes this process's child once its
                // intermediate shell finishes exiting; until then waitpid may
                // report ECHILD.
                let waited = unsafe { libc::waitpid(helper, &mut status, libc::WNOHANG) };
                if waited == helper {
                    break status;
                }
                let error = io::Error::last_os_error();
                assert!(
                    waited == 0 || error.raw_os_error() == Some(libc::ECHILD),
                    "waitpid for the helper failed: {error}"
                );
                assert!(
                    std::time::Instant::now() < deadline,
                    "the helper outlived the dropped run"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            assert!(
                libc::WIFSIGNALED(helper_status) && libc::WTERMSIG(helper_status) == libc::SIGKILL,
                "the process-group kill must end the helper, got status {helper_status}"
            );

            let root_process = std::path::PathBuf::from(format!("/proc/{root}"));
            while root_process.exists() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "tokio never reaped the dropped run's root"
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        });
        phase.complete();
    }

    #[tokio::test]
    async fn a_panic_while_the_guard_is_armed_terminates_the_child() {
        let (child, kill_calls, _wait_calls) = tracking_child(false);

        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _guard = SupervisedChildGuard::arm(child);
            panic!("supervised caller panicked");
        }));

        assert!(unwound.is_err());
        assert_eq!(kill_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn output_collection_enforces_or_records_overflow() {
        let error = collect_output(&b"abcdef"[..], "stdout", 3, SupervisedOverflow::Error)
            .await
            .expect_err("strict output should fail");
        assert!(matches!(
            error,
            SupervisedRunError::OutputLimit {
                stream: "stdout",
                max_bytes: 3,
                observed_bytes: 6,
            }
        ));

        let truncated = collect_output(&b"abcdef"[..], "stderr", 4, SupervisedOverflow::Truncate)
            .await
            .expect("truncate output should complete");
        assert_eq!(truncated.bytes, b"abcd");
        assert_eq!(truncated.observed_bytes, 6);
        assert!(truncated.truncated());
    }

    /// A job log keeps its end, where failures print: the tail survives reads
    /// that cross the 8 KiB buffer, and the dropped head is counted.
    #[tokio::test]
    async fn output_collection_tail_keeps_the_last_bytes_across_reads() {
        let input: Vec<u8> = (0..20_000u32).map(|i| (i % 251) as u8).collect();
        let tail = collect_output(&input[..], "stdout", 10_000, SupervisedOverflow::Tail)
            .await
            .expect("tail output completes");
        assert_eq!(tail.bytes, &input[10_000..]);
        assert_eq!(tail.observed_bytes, 20_000);
        assert!(tail.truncated());
        assert_eq!(
            tail.observed_bytes - tail.bytes.len(),
            10_000,
            "dropped head"
        );

        let short = collect_output(&b"abc"[..], "stdout", 10, SupervisedOverflow::Tail)
            .await
            .unwrap();
        assert_eq!(short.bytes, b"abc");
        assert!(!short.truncated());
    }

    #[test]
    fn output_collection_future_keeps_read_buffer_off_stack() {
        let future = collect_output(&b""[..], "stdout", 1, SupervisedOverflow::Error);
        let future_size = std::mem::size_of_val(&future);

        assert!(
            future_size < PROCESS_OUTPUT_READ_BUFFER_BYTES,
            "output collection future retained an inline 8 KiB read buffer ({future_size} bytes)"
        );
    }

    #[cfg(unix)]
    fn shell_request(script: &str, timeout: Duration) -> SupervisedRunRequest {
        let mut command = Command::new("sh");
        command
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        SupervisedRunRequest {
            command,
            stdin: None,
            timeout,
            cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
            max_output_bytes: 1024,
            stop_policy: StopPolicy::Force,
            overflow: SupervisedOverflow::Truncate,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_a_signal_bibcode_did_not_send_reports_a_command_crash() {
        let captured = crate::diagnostics::profiler::exits::CapturedExits::start();
        let cancellation = CancellationToken::new();
        let killed = run_supervised(
            shell_request("kill -USR1 $$", Duration::from_secs(10)),
            &cancellation,
        )
        .await
        .expect("signalled run completes");
        assert!(!killed.status.success());
        let failed = run_supervised(
            shell_request("exit 3", Duration::from_secs(10)),
            &cancellation,
        )
        .await
        .expect("failed run completes");
        assert_eq!(failed.status.code(), Some(3));
        let timed_out = run_supervised(
            shell_request("sleep 30", Duration::from_millis(200)),
            &cancellation,
        )
        .await;
        assert!(matches!(timed_out, Err(SupervisedRunError::Timeout)));

        assert_eq!(captured.take(), [["command", "sh", "SIGUSR1"]]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdin_failure_cleans_up_before_returning() {
        let mut command = Command::new("sh");
        command
            .args(["-c", "exec 0<&-; sleep 30"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let cancellation = CancellationToken::new();
        let error = run_supervised(
            SupervisedRunRequest {
                command,
                stdin: Some(vec![b'x'; 1024 * 1024]),
                timeout: Duration::from_secs(5),
                cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
                max_output_bytes: 1024,
                stop_policy: StopPolicy::Force,
                overflow: SupervisedOverflow::Error,
            },
            &cancellation,
        )
        .await
        .expect_err("closed stdin should fail");
        assert!(matches!(error, SupervisedRunError::Stdin(_)));
    }

    /// Runs `request` with its stop report and cancels it once `ready` exists. Returns the
    /// outcome, the report and the time from the cancellation to the outcome.
    async fn cancel_when_ready(
        request: SupervisedRunRequest,
        ready: &std::path::Path,
    ) -> (
        Result<SupervisedRunOutput, SupervisedRunError>,
        TerminationReport,
        Duration,
    ) {
        let cancellation = CancellationToken::new();
        let (report_sender, mut report) = tokio::sync::mpsc::unbounded_channel();
        let run = run_supervised_reporting(
            request,
            &cancellation,
            Some(TerminationReports::new(report_sender)),
        );
        tokio::pin!(run);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        tokio::select! {
            () = async {
                while !ready.exists() {
                    assert!(tokio::time::Instant::now() < deadline, "the child never started");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            } => {}
            result = &mut run => panic!("the child must still be running, got {result:?}"),
        }
        let cancelled = Instant::now();
        cancellation.cancel();
        let outcome = run.await;
        let elapsed = cancelled.elapsed();
        let report = tokio::time::timeout(Duration::from_secs(10), report.recv())
            .await
            .expect("the report arrives")
            .expect("the report is sent");
        (outcome, report, elapsed)
    }

    #[cfg(unix)]
    fn stop_policy_request(
        script: &str,
        marker: &std::path::Path,
        policy: StopPolicy,
    ) -> SupervisedRunRequest {
        let mut command = Command::new("sh");
        command
            .args(["-c", script, "fixture"])
            .arg(marker)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        SupervisedRunRequest {
            command,
            stdin: None,
            timeout: Duration::from_secs(30),
            cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
            max_output_bytes: 1024,
            overflow: SupervisedOverflow::Truncate,
            stop_policy: policy,
        }
    }

    /// Stops when asked: the trap removes the marker, as Git removes its lock. Git cleans up on
    /// `SIGPIPE` too, and so does this shell: a cancelled run has closed the output pipes, and
    /// the shell's notice about its killed `sleep` would otherwise end it before the trap ran.
    #[cfg(unix)]
    const STOPS_WHEN_ASKED: &str =
        "trap 'rm -f \"$1\"; exit 0' TERM PIPE; touch \"$1\"; while :; do sleep 0.05; done";
    /// Ignores the request: the group ignores TERM, and only a forced stop ends it.
    #[cfg(unix)]
    const IGNORES_THE_REQUEST: &str = "trap '' TERM; echo $$ > \"$1\"; exec sleep 30";

    #[cfg(unix)]
    #[tokio::test]
    async fn git_stop_asks_first_and_the_child_exits_cleanly() {
        let directory = tempfile::tempdir().expect("marker folder");
        let marker = directory.path().join("lock");

        let (outcome, _, elapsed) = cancel_when_ready(
            stop_policy_request(STOPS_WHEN_ASKED, &marker, StopPolicy::AskThenForce),
            &marker,
        )
        .await;

        assert!(matches!(outcome, Err(SupervisedRunError::Cancelled)));
        assert!(!marker.exists(), "the child removed its marker when asked");
        assert!(elapsed < GRACEFUL_STOP_WAIT, "stopped in {elapsed:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_stop_forces_after_two_seconds_when_ignored() {
        let directory = tempfile::tempdir().expect("marker folder");
        let marker = directory.path().join("pid");

        let (outcome, _, elapsed) = cancel_when_ready(
            stop_policy_request(IGNORES_THE_REQUEST, &marker, StopPolicy::AskThenForce),
            &marker,
        )
        .await;

        assert!(matches!(outcome, Err(SupervisedRunError::Cancelled)));
        assert!(elapsed >= GRACEFUL_STOP_WAIT, "forced after {elapsed:?}");
        let pid = std::fs::read_to_string(&marker)
            .expect("child PID")
            .trim()
            .parse::<libc::pid_t>()
            .expect("numeric PID");
        // SAFETY: signal 0 only checks whether the reaped fixture PID still names a process.
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        assert!(!alive, "the ignoring child is gone");
    }

    #[tokio::test]
    async fn git_stop_default_policy_still_forces_at_once() {
        let directory = tempfile::tempdir().expect("marker folder");
        let marker = directory.path().join("ready");
        #[cfg(unix)]
        let request = stop_policy_request(STOPS_WHEN_ASKED, &marker, StopPolicy::Force);
        #[cfg(windows)]
        let request = {
            let mut command = Command::new("cmd");
            command
                .arg("/C")
                .raw_arg(format!(
                    "type nul > \"{}\" & ping -n 30 127.0.0.1 > nul",
                    marker.display()
                ))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            SupervisedRunRequest {
                command,
                stdin: None,
                timeout: Duration::from_secs(30),
                cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
                max_output_bytes: 1024,
                overflow: SupervisedOverflow::Truncate,
                stop_policy: StopPolicy::Force,
            }
        };

        let (outcome, report, elapsed) = cancel_when_ready(request, &marker).await;

        assert!(matches!(outcome, Err(SupervisedRunError::Cancelled)));
        assert!(elapsed < GRACEFUL_STOP_WAIT, "forced in {elapsed:?}");
        assert!(report.forced, "{report:?}");
    }

    /// A run dropped while it waits for an asked child keeps the first deadline: the forced
    /// stop comes 2 seconds after the first request, not 2 seconds after the drop.
    #[cfg(unix)]
    #[tokio::test]
    async fn git_stop_a_run_dropped_while_asking_keeps_the_first_deadline() {
        let directory = tempfile::tempdir().expect("marker folder");
        let marker = directory.path().join("pid");
        let cancellation = CancellationToken::new();
        let (report_sender, mut report) = tokio::sync::mpsc::unbounded_channel();
        let mut run = Box::pin(run_supervised_reporting(
            stop_policy_request(IGNORES_THE_REQUEST, &marker, StopPolicy::AskThenForce),
            &cancellation,
            Some(TerminationReports::new(report_sender)),
        ));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        tokio::select! {
            () = async {
                while !marker.exists() {
                    assert!(tokio::time::Instant::now() < deadline, "the child never started");
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            } => {}
            result = &mut run => panic!("the child must still be running, got {result:?}"),
        }

        let cancelled = Instant::now();
        cancellation.cancel();
        let waiting = tokio::time::timeout(Duration::from_millis(1500), &mut run).await;
        drop(run);
        let report = tokio::time::timeout(Duration::from_secs(10), report.recv())
            .await
            .expect("the report arrives")
            .expect("the report is sent");
        let elapsed = cancelled.elapsed();

        assert!(waiting.is_err(), "the run was still asking when dropped");
        assert!(report.forced, "{report:?}");
        // 1 second of margin for the kill and the reap; a fresh wait after the drop takes 3.5 s.
        assert!(
            elapsed < GRACEFUL_STOP_WAIT + Duration::from_secs(1),
            "forced {elapsed:?} after the first request"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_stop_reports_whether_the_stop_was_forced() {
        let directory = tempfile::tempdir().expect("marker folder");
        let asked = directory.path().join("asked");
        let ignored = directory.path().join("ignored");

        let (_, stopped_when_asked, _) = cancel_when_ready(
            stop_policy_request(STOPS_WHEN_ASKED, &asked, StopPolicy::AskThenForce),
            &asked,
        )
        .await;
        let (_, forced, _) = cancel_when_ready(
            stop_policy_request(IGNORES_THE_REQUEST, &ignored, StopPolicy::AskThenForce),
            &ignored,
        )
        .await;

        assert_eq!(
            stopped_when_asked,
            TerminationReport {
                requested: true,
                forced: false,
                exited: true,
                before_force: None
            }
        );
        assert_eq!(
            forced,
            TerminationReport {
                requested: true,
                forced: true,
                exited: true,
                before_force: None
            }
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streaming_lines_preserves_exit_code_and_stderr_when_child_exits_before_stop() {
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                "printf 'first-line\\n'; printf 'fatal error\\n' >&2; exit 42",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let cancellation = CancellationToken::new();
        let callback = std::sync::Mutex::new(|_line: &str| {
            std::thread::sleep(Duration::from_millis(80));
            LineControl::Stop
        });

        let output = run_supervised_streaming_lines(
            SupervisedRunRequest {
                command,
                stdin: None,
                timeout: Duration::from_secs(5),
                cleanup_timeout: PROCESS_CLEANUP_WAIT_TIMEOUT,
                max_output_bytes: 16 * 1024,
                overflow: SupervisedOverflow::Truncate,
                stop_policy: StopPolicy::AskThenForce,
            },
            &cancellation,
            &callback,
        )
        .await
        .expect("streaming lines completes");

        assert!(
            !output.stopped_early,
            "already-exited child is not stopped early"
        );
        assert_eq!(
            output.status.and_then(|status| status.code()),
            Some(42),
            "must preserve exit code 42 instead of masking as stopped_early"
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stderr.bytes).trim(),
            "fatal error"
        );
    }
}
