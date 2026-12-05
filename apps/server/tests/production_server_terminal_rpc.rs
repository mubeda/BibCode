#[path = "support/hermetic_providers.rs"]
mod hermetic_providers;

use std::{
    collections::{BTreeMap, BTreeSet},
    net::SocketAddr,
    panic::AssertUnwindSafe,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures_util::{FutureExt, SinkExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};
use tokio_util::sync::CancellationToken;

use bibcode_server::production::server_terminal::{
    JsonFuture, JsonStream, ProductionServerControl, ServerTerminalServices,
    register_server_terminal_rpc,
};
use bibcode_server::{
    CauseItem, RpcExit, RpcRegistry, ServerConfig, ServerMessage, ServerRuntime, cloud,
    diagnostics, provider_usage,
    terminal::{self, PtyBackend, PtyExit, PtyProcess, PtySpawnInput},
    worktree_catalog::{
        AdoptedWorktreeAvailability, WorkspaceAvailabilityRegistry, WorkspaceLossTransition,
    },
};

#[path = "support/websocket_frames.rs"]
mod websocket_frames;

#[path = "support/reexec.rs"]
mod reexec;
use websocket_frames::next_frame_past_heartbeat;

const TERMINAL_RPC_INTEGRATION_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Debug)]
struct GateTestPty {
    identity: diagnostics::ProcessIdentity,
    killed: AtomicBool,
    writes: std::sync::Mutex<Vec<String>>,
    output: tokio::sync::broadcast::Sender<String>,
    exit: tokio::sync::watch::Sender<Option<PtyExit>>,
}

impl GateTestPty {
    fn new() -> Self {
        static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
        let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
        assert_ne!(generation, 0, "synthetic PTY generation wrapped to zero");
        let (output, _) = tokio::sync::broadcast::channel(8);
        let (exit, _) = tokio::sync::watch::channel(None);
        Self {
            identity: diagnostics::ProcessIdentity {
                pid: 42_424,
                started_at: generation,
            },
            killed: AtomicBool::new(false),
            writes: std::sync::Mutex::new(Vec::new()),
            output,
            exit,
        }
    }
}

impl PtyProcess for GateTestPty {
    fn pid(&self) -> u32 {
        self.identity.pid
    }

    fn process_identity(&self) -> Option<diagnostics::ProcessIdentity> {
        Some(self.identity)
    }

    fn write(&self, data: &str) -> Result<(), String> {
        self.writes
            .lock()
            .expect("input writes")
            .push(data.to_owned());
        Ok(())
    }

    fn resize(&self, _cols: u16, _rows: u16) -> Result<(), String> {
        Ok(())
    }

    fn kill(&self) -> Result<(), String> {
        self.killed.store(true, Ordering::Release);
        self.exit.send_replace(Some(PtyExit {
            exit_code: None,
            signal: None,
        }));
        Ok(())
    }

    fn subscribe_output(&self) -> tokio::sync::broadcast::Receiver<String> {
        self.output.subscribe()
    }

    fn subscribe_exit(&self) -> tokio::sync::watch::Receiver<Option<PtyExit>> {
        self.exit.subscribe()
    }
}

#[tokio::test]
async fn ordered_input_rpc_delivers_in_order_and_binds_lease_to_physical_socket() {
    let temp = TempDir::new().expect("temp");
    let process = Arc::new(GateTestPty::new());
    let (release, released) = std::sync::mpsc::channel();
    release.send(()).expect("allow spawn");
    let backend = Arc::new(GateTestBackend {
        process: process.clone(),
        started: std::sync::Mutex::new(None),
        release: std::sync::Mutex::new(released),
    });
    let manager =
        terminal::TerminalManager::new(backend, terminal::TerminalManagerOptions::default());
    let services = fixture_services_with_manager(manager.clone(), empty_usage());
    let mut rpc = RpcRegistry::empty();
    register_server_terminal_rpc(&mut rpc, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), rpc)
        .await
        .expect("server");
    let mut socket = open_socket(handle.local_addr()).await;
    let mut other = open_socket(handle.local_addr()).await;
    assert_success(
        request(
            &mut socket,
            "1",
            "terminal.open",
            json!({
                "threadId":"ordered", "terminalId":"term", "cwd":temp.path().to_string_lossy(),
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
            }),
        )
        .await,
    );
    let lease = success_value(
        request(
            &mut socket,
            "2",
            "terminal.beginInput",
            json!({"threadId":"ordered", "terminalId":"term", "attachmentSequence":0}),
        )
        .await,
    );
    let frame = |sequence, data| json!({"threadId":"ordered", "terminalId":"term", "inputId":lease["inputId"], "sequence":sequence, "data":data});
    assert_error_tag(
        request(&mut other, "1", "terminal.writeInput", frame(0, "foreign")).await,
        "TerminalInputError",
    );
    send_request(&mut socket, "3", "terminal.writeInput", frame(1, "b")).await;
    send_request(&mut socket, "4", "terminal.writeInput", frame(0, "a")).await;
    let mut sequences = Vec::new();
    for _ in 0..2 {
        sequences.push(
            success_value(next_message(&mut socket).await)["sequence"]
                .as_u64()
                .expect("sequence"),
        );
    }
    sequences.sort_unstable();
    assert_eq!(sequences, [0, 1]);
    assert_eq!(*process.writes.lock().expect("input writes"), ["a", "b"]);
    assert_error_tag(
        request(
            &mut socket,
            "5",
            "terminal.writeInput",
            frame(0, "duplicate"),
        )
        .await,
        "TerminalInputError",
    );
    assert_eq!(*process.writes.lock().expect("input writes"), ["a", "b"]);
    socket.close(None).await.expect("close socket");
    assert_error_tag(
        request(
            &mut other,
            "2",
            "terminal.writeInput",
            frame(2, "after disconnect"),
        )
        .await,
        "TerminalInputError",
    );
    other.close(None).await.expect("close other");
    manager.shutdown().await;
    handle.shutdown();
    handle.join().await.expect("server joins");
}

#[tokio::test]
async fn ordered_input_rpc_reserves_capacity_for_control_requests() {
    let temp = TempDir::new().expect("temp");
    let (started, mut starts) = mpsc::channel(64);
    let mut registry = RpcRegistry::empty();
    registry.register_unary("test.hold", move |_request, cancellation| {
        let started = started.clone();
        async move {
            started.send(()).await.expect("started observer");
            cancellation.cancelled().await;
            Ok(Value::Null)
        }
    });
    registry.register_unary("terminal.writeInput", |_request, _cancellation| async {
        Ok(Value::Null)
    });
    registry.register_unary("test.control", |_request, _cancellation| async {
        Ok(json!({"ready":true}))
    });
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("server");
    let mut socket = open_socket(handle.local_addr()).await;
    for id in 1..=56 {
        send_request(&mut socket, &id.to_string(), "test.hold", json!({})).await;
    }
    for _ in 0..56 {
        tokio::time::timeout(Duration::from_secs(2), starts.recv())
            .await
            .expect("request starts")
            .expect("start signal");
    }
    let rejected =
        failure_value(request(&mut socket, "57", "terminal.writeInput", json!({})).await);
    assert_eq!(rejected["_tag"], "TerminalInputError");
    assert_eq!(rejected["code"], "capacity");
    let control = success_value(request(&mut socket, "58", "test.control", json!({})).await);
    assert_eq!(control["ready"], true);
    socket.close(None).await.expect("close");
    handle.shutdown();
    handle.join().await.expect("join");
}

#[test]
fn gate_test_ptys_distinguish_same_pid_generations() {
    let first = GateTestPty::new();
    let replacement = GateTestPty::new();
    assert_eq!(first.identity.pid, replacement.identity.pid);
    assert_ne!(first.identity.started_at, 0);
    assert!(replacement.identity.started_at > first.identity.started_at);
    assert_ne!(first.identity, replacement.identity);
}

#[derive(Debug)]
struct GateTestBackend {
    process: Arc<GateTestPty>,
    started: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>>,
    release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
}

impl PtyBackend for GateTestBackend {
    fn spawn(&self, _input: &PtySpawnInput) -> Result<Arc<dyn PtyProcess>, String> {
        if let Some(started) = self.started.lock().expect("started lock").take() {
            started.send(()).expect("spawn-started receiver");
        }
        self.release
            .lock()
            .expect("release lock")
            .recv_timeout(Duration::from_secs(5))
            .expect("spawn release");
        Ok(self.process.clone())
    }
}

#[derive(Debug)]
struct FixtureControl;

impl ProductionServerControl for FixtureControl {
    fn call(
        &self,
        method: &'static str,
        payload: Value,
        _cancellation: CancellationToken,
    ) -> JsonFuture {
        Box::pin(async move {
            Ok(match method {
                "server.getConfig" => json!({ "source": "rust", "payload": payload }),
                "server.getSettings" => json!({ "automaticGitFetchInterval": 180000 }),
                _ => json!({ "method": method, "payload": payload }),
            })
        })
    }

    fn subscribe(&self, method: &'static str, _cancellation: CancellationToken) -> JsonStream {
        let (sender, receiver) = mpsc::channel(2);
        sender
            .try_send(Ok(vec![json!({ "source": "rust", "method": method })]))
            .expect("fixture stream has capacity");
        receiver
    }
}

type TestSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[tokio::test]
async fn workspace_unavailable_rejects_terminal_starts_and_write_but_allows_close() {
    let temp = TempDir::new().expect("temporary directory");
    let registry = WorkspaceAvailabilityRegistry::new();
    assert!(
        registry
            .mark_unavailable(WorkspaceLossTransition {
                thread_id: "thread-guarded".to_owned(),
                repository_key: "repository-1".to_owned(),
                generation: 3,
                path: temp.path().to_path_buf(),
                availability: AdoptedWorktreeAvailability::MissingRegistered,
            })
            .await
            .expect("physical identity resolves")
    );
    let services = fixture_services().with_availability_registry(registry);
    let mut rpc = RpcRegistry::empty();
    register_server_terminal_rpc(&mut rpc, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), rpc)
        .await
        .expect("server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let client = socket.as_mut().expect("socket");
    let start = json!({
        "threadId":"thread-guarded",
        "terminalId":"terminal-1",
        "cwd":temp.path().to_string_lossy(),
        "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                },
        "cols":80,
        "rows":24,
    });

    for (id, method, payload) in [
        ("1", "terminal.open", start.clone()),
        ("2", "terminal.restart", start.clone()),
        (
            "3",
            "terminal.write",
            json!({
                "threadId":"thread-guarded","terminalId":"terminal-1","data":"secret"
            }),
        ),
        (
            "4",
            "terminal.attach",
            json!({
                "threadId":"thread-guarded",
                "terminalId":"terminal-1",
                "cwd":temp.path().to_string_lossy(),
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                },
                "restartIfNotRunning":true,
            }),
        ),
    ] {
        let error = failure_value(request(client, id, method, payload).await);
        assert_eq!(error["_tag"], "WorkspaceUnavailableError");
        assert_eq!(error["threadId"], "thread-guarded");
    }
    assert_success(
        request(
            client,
            "5",
            "terminal.close",
            json!({
                "threadId":"thread-guarded","terminalId":"terminal-1"
            }),
        )
        .await,
    );

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
}

#[cfg(unix)]
#[tokio::test]
async fn workspace_unavailable_quiesce_retains_transcript_for_read_only_attach() {
    let temp = TempDir::new().expect("temporary directory");
    let availability = WorkspaceAvailabilityRegistry::new();
    let services = fixture_services().with_availability_registry(availability.clone());
    let quiescer = services.clone();
    let mut rpc = RpcRegistry::empty();
    register_server_terminal_rpc(&mut rpc, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), rpc)
        .await
        .expect("server starts");
    let mut writer = Some(open_socket(handle.local_addr()).await);
    let writer_socket = writer.as_mut().expect("writer");
    assert_success(
        request(
            writer_socket,
            "1",
            "terminal.open",
            json!({
                "threadId":"thread-history",
                "terminalId":"terminal-history",
                "cwd":temp.path().to_string_lossy(),
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                },
                "cols":80,
                "rows":24,
            }),
        )
        .await,
    );

    let mut reader = Some(open_socket(handle.local_addr()).await);
    let reader_socket = reader.as_mut().expect("reader");
    send_request(
        reader_socket,
        "1",
        "terminal.attach",
        json!({
            "threadId":"thread-history","terminalId":"terminal-history"
        }),
    )
    .await;
    let _initial = next_chunk_and_ack(reader_socket, "1").await;
    assert_success(
        request(
            writer_socket,
            "2",
            "terminal.write",
            json!({
                "threadId":"thread-history",
                "terminalId":"terminal-history",
                "data":"retained-history\r",
            }),
        )
        .await,
    );
    let _output = next_terminal_event_and_ack(reader_socket, "1", "retained output", |value| {
        value["type"] == "output"
            && value["data"]
                .as_str()
                .is_some_and(|data| data.contains("retained-history"))
    })
    .await;

    assert!(
        availability
            .mark_unavailable(WorkspaceLossTransition {
                thread_id: "thread-history".to_owned(),
                repository_key: "repository-1".to_owned(),
                generation: 8,
                path: temp.path().to_path_buf(),
                availability: AdoptedWorktreeAvailability::MissingRegistered,
            })
            .await
            .expect("physical identity resolves")
    );
    quiescer
        .quiesce_thread_terminals_for_workspace_loss("thread-history")
        .await
        .expect("thread terminal quiesce");

    let mut history_reader = Some(open_socket(handle.local_addr()).await);
    let history_socket = history_reader.as_mut().expect("history reader");
    send_request(
        history_socket,
        "1",
        "terminal.attach",
        json!({
            "threadId":"thread-history","terminalId":"terminal-history"
        }),
    )
    .await;
    let snapshot = next_chunk_and_ack(history_socket, "1").await;
    assert_eq!(snapshot[0]["snapshot"]["status"], "exited");
    assert!(
        snapshot[0]["snapshot"]["history"]
            .as_str()
            .expect("history")
            .contains("retained-history")
    );

    for socket in [&mut reader, &mut history_reader, &mut writer] {
        close_socket(socket).await;
    }
    handle.shutdown();
    handle.join().await.expect("server joins");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_loss_fences_inflight_terminal_spawn_before_publication() {
    let temp = TempDir::new().expect("temporary directory");
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let process = Arc::new(GateTestPty::new());
    let manager = terminal::TerminalManager::new(
        Arc::new(GateTestBackend {
            process: process.clone(),
            started: std::sync::Mutex::new(Some(started_tx)),
            release: std::sync::Mutex::new(release_rx),
        }),
        terminal::TerminalManagerOptions::default(),
    );
    let availability = WorkspaceAvailabilityRegistry::new();
    let services = fixture_services_with_manager(manager, empty_usage())
        .with_availability_registry(availability.clone());
    let quiescer = services.clone();
    let mut rpc = RpcRegistry::empty();
    register_server_terminal_rpc(&mut rpc, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), rpc)
        .await
        .expect("server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let client = socket.as_mut().expect("socket");
    send_request(
        client,
        "1",
        "terminal.open",
        json!({
            "threadId":"panel-racing",
            "terminalId":"terminal-racing",
            "cwd":temp.path().to_string_lossy(),
            "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                },
            "cols":80,
            "rows":24,
        }),
    )
    .await;
    tokio::task::spawn_blocking(move || {
        started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("terminal spawn reaches publication barrier");
    })
    .await
    .expect("spawn barrier waiter");

    let loss = WorkspaceLossTransition {
        thread_id: "workspace-owner".to_owned(),
        repository_key: "repository-1".to_owned(),
        generation: 9,
        path: temp.path().to_path_buf(),
        availability: AdoptedWorktreeAvailability::MissingRegistered,
    };
    assert!(
        availability
            .mark_unavailable(loss.clone())
            .await
            .expect("physical identity resolves")
    );
    let cleanup_services = quiescer.clone();
    let cleanup = tokio::spawn(async move {
        cleanup_services
            .quiesce_thread_terminals_for_workspace_loss("panel-racing")
            .await
            .expect("visible panel terminals quiesce promptly");
    });
    cleanup
        .await
        .expect("loss cleanup finishes without admission drain");
    assert!(!process.killed.load(Ordering::Acquire));

    release_tx.send(()).expect("release terminal spawn");
    let error = failure_value(next_message(client).await);
    assert_eq!(error["_tag"], "WorkspaceUnavailableError");
    // The loss error can arrive before the blocking spawn returns and drops its PTY.
    tokio::time::timeout(TERMINAL_RPC_INTEGRATION_DEADLINE, async {
        while !process.killed.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the uncommitted PTY must be killed when spawn returns after loss");
    assert!(
        !quiescer
            .terminal_exists("panel-racing", "terminal-racing")
            .await
    );

    let error = failure_value(
        request(
            client,
            "2",
            "terminal.open",
            json!({
                "threadId":"panel-racing",
                "terminalId":"terminal-after-loss",
                "cwd":temp.path().to_string_lossy(),
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                },
                "cols":80,
                "rows":24,
            }),
        )
        .await,
    );
    assert_eq!(error["_tag"], "WorkspaceUnavailableError");

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
}

#[tokio::test]
async fn independent_agent_activity_settings_control_routed_rpc_gates_and_trace() {
    let temp = TempDir::new().expect("temporary directory");
    let config = test_config(&temp);
    let trace_path = config.state_dir().join("logs/server.trace.ndjson");
    hermetic_providers::write_hermetic_settings(
        &config.state_dir(),
        json!({"enableAgentActivity": false}),
    );
    let handle = ServerRuntime::start(config)
        .await
        .expect("production server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        let disabled = failure_value(
            request(
                socket,
                "1",
                "activity.getSnapshot",
                json!({ "_tag": "thread", "threadId": "production-toggle" }),
            )
            .await,
        );
        assert_eq!(disabled["reason"], "featureDisabled");

        let terminal_disabled = failure_value(
            request(
                socket,
                "2",
                "activity.getSnapshot",
                json!({
                    "_tag": "terminal",
                    "threadId": "production-toggle",
                    "terminalId": "terminal-toggle"
                }),
            )
            .await,
        );
        assert_eq!(terminal_disabled["reason"], "featureDisabled");

        let terminal_enabled = success_value(
            request(
                socket,
                "3",
                "server.updateSettings",
                json!({ "patch": { "enableTerminalAgentActivity": true } }),
            )
            .await,
        );
        assert_eq!(terminal_enabled["enableTerminalAgentActivity"], true);
        let terminal_missing = failure_value(
            request(
                socket,
                "4",
                "activity.getSnapshot",
                json!({
                    "_tag": "terminal",
                    "threadId": "production-toggle",
                    "terminalId": "terminal-toggle"
                }),
            )
            .await,
        );
        assert_eq!(terminal_missing["reason"], "notFound");
        let chat_still_disabled = failure_value(
            request(
                socket,
                "5",
                "activity.getSnapshot",
                json!({ "_tag": "thread", "threadId": "production-toggle" }),
            )
            .await,
        );
        assert_eq!(chat_still_disabled["reason"], "featureDisabled");

        let chat_enabled = success_value(
            request(
                socket,
                "6",
                "server.updateSettings",
                json!({ "patch": { "enableChatAgentActivity": true } }),
            )
            .await,
        );
        assert_eq!(chat_enabled["enableChatAgentActivity"], true);
        let missing = failure_value(
            request(
                socket,
                "7",
                "activity.getSnapshot",
                json!({ "_tag": "thread", "threadId": "production-toggle" }),
            )
            .await,
        );
        assert_eq!(missing["reason"], "notFound");

        let disabled_again = success_value(
            request(
                socket,
                "8",
                "server.updateSettings",
                json!({ "patch": { "enableChatAgentActivity": false } }),
            )
            .await,
        );
        assert_eq!(disabled_again["enableChatAgentActivity"], false);
        let disabled = failure_value(
            request(
                socket,
                "9",
                "activity.getSnapshot",
                json!({ "_tag": "thread", "threadId": "production-toggle" }),
            )
            .await,
        );
        assert_eq!(disabled["reason"], "featureDisabled");

        let diagnostics =
            success_value(request(socket, "10", "server.getTraceDiagnostics", json!({})).await);
        assert!(
            diagnostics["recordCount"]
                .as_u64()
                .is_some_and(|count| count >= 5)
        );
        let spans = diagnostics["topSpansByCount"]
            .as_array()
            .expect("trace span summaries");
        assert!(spans.iter().any(|span| {
            span["name"] == "agent_activity_change_requested" && span["count"] == 3
        }));
        assert!(spans.iter().any(|span| {
            span["name"] == "agent_activity_disabled"
                && span["count"].as_u64().is_some_and(|count| count >= 2)
        }));
        assert!(
            spans
                .iter()
                .any(|span| span["name"] == "agent_activity_enabled" && span["count"] == 2)
        );

        let records = std::fs::read_to_string(&trace_path)
            .expect("production transition trace")
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).expect("valid transition trace"))
            .filter(|record| {
                matches!(
                    record["name"].as_str(),
                    Some(
                        "agent_activity_change_requested"
                            | "agent_activity_enabled"
                            | "agent_activity_disabled"
                    )
                )
            })
            .collect::<Vec<_>>();
        let requested_sources = records
            .iter()
            .filter(|record| record["name"] == "agent_activity_change_requested")
            .flat_map(|record| record["events"].as_array().expect("trace events"))
            .map(|event| {
                event["attributes"]["source"]
                    .as_str()
                    .expect("bounded source label")
            })
            .collect::<Vec<_>>();
        assert_eq!(requested_sources, vec!["terminal", "chat", "chat"]);
        for record in records.iter().filter(|record| {
            matches!(
                record["name"].as_str(),
                Some("agent_activity_enabled" | "agent_activity_disabled")
            )
        }) {
            let attributes = record["events"][0]["attributes"]
                .as_object()
                .expect("effective transition attributes");
            assert_eq!(attributes["unavailableObservers"], 0);
            let epochs = attributes["terminalObservationEpochs"]
                .as_object()
                .expect("fixed provider epoch object");
            assert_eq!(
                epochs.keys().map(String::as_str).collect::<BTreeSet<_>>(),
                BTreeSet::from(["claude", "codex", "opencode"])
            );
            assert!(epochs.values().all(Value::is_u64));
        }
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// In a process of its own: the profiler is process-wide, so turning it on here would make a
/// sibling server's client batches accepted, and a sibling server's start would reset it.
#[tokio::test]
async fn production_profiler_status_follows_the_setting_live() {
    let Some(isolated) =
        reexec::in_own_process("production_profiler_status_follows_the_setting_live")
    else {
        return;
    };
    let temp = TempDir::new().expect("temporary directory");
    let config = test_config(&temp);
    hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
    let handle = ServerRuntime::start(config)
        .await
        .expect("production server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        // Request ids must be unique unsigned decimal strings.
        let mut next_id = 1_u32..;
        let mut id = move || next_id.next().expect("ids never run out").to_string();
        let off =
            success_value(request(socket, &id(), "server.getProfilerStatus", json!({})).await);
        assert_eq!(off["enabled"], false);
        assert_eq!(off["capabilities"]["storage"], "ok");

        for enabled in [true, false] {
            let updated = success_value(
                request(
                    socket,
                    &id(),
                    "server.updateSettings",
                    json!({ "patch": { "enableProfiler": enabled } }),
                )
                .await,
            );
            assert_eq!(updated["enableProfiler"], enabled);
            let mut status = Value::Null;
            for _ in 0..100 {
                status = success_value(
                    request(socket, &id(), "server.getProfilerStatus", json!({})).await,
                );
                if status["enabled"] == enabled {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(
                status["enabled"], enabled,
                "the toggle applies without a restart"
            );
            assert_eq!(status["recordingSince"].is_string(), enabled);
            assert_eq!(status["capabilities"]["storage"], "ok");
        }
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
    isolated.complete();
}

#[tokio::test]
async fn a_failed_production_start_releases_the_profiler_directory() {
    let temp = TempDir::new().expect("temporary directory");
    let config = test_config(&temp);
    hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
    let key_pair = config.state_dir().join("environment-jwt.json");
    std::fs::write(&key_pair, b"not a key pair").expect("corrupt key pair");
    assert!(
        ServerRuntime::start(config.clone()).await.is_err(),
        "a corrupt key pair fails startup after the production runtime exists"
    );
    std::fs::remove_file(&key_pair).expect("remove corrupt key pair");

    // The failed start's profiler tears down in the background; a retry then owns the directory.
    let mut storage = Value::Null;
    for _ in 0..20 {
        let handle = ServerRuntime::start(config.clone())
            .await
            .expect("production server starts");
        let mut socket = Some(open_socket(handle.local_addr()).await);
        let status = success_value(
            request(
                socket.as_mut().expect("socket"),
                "1",
                "server.getProfilerStatus",
                json!({}),
            )
            .await,
        );
        close_socket(&mut socket).await;
        handle.shutdown();
        handle.join().await.expect("server joins");
        storage = status["capabilities"]["storage"].clone();
        if storage == "ok" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(storage, "ok", "the failed start kept the profiler lock");
}

#[tokio::test]
async fn registrar_serves_concrete_server_and_terminal_metadata_rpcs() {
    let temp = TempDir::new().expect("temporary directory");
    let services = fixture_services();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");

        send_request(socket, "1", "server.getConfig", json!({})).await;
        assert_eq!(
            success_value(next_message(socket).await),
            json!({
                "source": "rust",
                "payload": {}
            })
        );

        send_request(socket, "2", "server.getProviderUsage", json!({})).await;
        let usage = success_value(next_message(socket).await);
        assert_eq!(usage["isFetching"], false);
        assert_eq!(usage["providers"][0]["provider"], "claude");
        assert_eq!(usage["providers"][1]["provider"], "codex");

        send_request(socket, "3", "subscribeTerminalMetadata", json!({})).await;
        let chunk = next_message(socket).await;
        assert!(matches!(
            chunk,
            ServerMessage::Chunk { values, .. }
                if values == vec![json!({ "type": "snapshot", "terminals": [] })]
        ));
        send_ack(socket, "3").await;

        let terminal_payload = json!({
            "threadId": "thread-1",
            "terminalId": "term-1",
            "cwd": temp.path().to_string_lossy(),
            "cols": 120,
            "rows": 30,
            "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
        });
        send_request(socket, "4", "terminal.open", terminal_payload.clone()).await;
        let first = next_message(socket).await;
        let second = next_message(socket).await;
        assert_terminal_open_and_metadata_upsert([first, second]);

        send_request(socket, "5", "terminal.open", terminal_payload).await;
        assert!(matches!(
            next_message(socket).await,
            ServerMessage::Exit {
                exit: RpcExit::Success { .. },
                ..
            }
        ));
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn provider_usage_refresh_rpc_forces_a_fetch_only_when_requested() {
    let temp = TempDir::new().expect("temporary directory");
    let calls = Arc::new(AtomicUsize::new(0));
    let now = time::OffsetDateTime::now_utc();
    let usage = provider_usage::ProviderUsageService::new(
        vec![provider_usage::ProviderUsageFetcher {
            provider: provider_usage::ProviderUsageProvider::Claude,
            fetch: Arc::new({
                let calls = calls.clone();
                move || {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async move {
                        Ok(provider_usage::ProviderUsageSnapshot {
                            provider: provider_usage::ProviderUsageProvider::Claude,
                            status: provider_usage::ProviderUsageStatus::Ok,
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
                        })
                    })
                }
            }),
        }],
        Arc::new(move || now),
    );
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, fixture_services_with_usage(usage));
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        success_value(
            request(
                socket,
                "1",
                "server.refreshProviderUsage",
                json!({ "providers": ["claude"] }),
            )
            .await,
        );
        success_value(
            request(
                socket,
                "2",
                "server.refreshProviderUsage",
                json!({ "providers": ["claude"] }),
            )
            .await,
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        success_value(
            request(
                socket,
                "3",
                "server.refreshProviderUsage",
                json!({ "providers": ["claude"], "force": true }),
            )
            .await,
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// A fake `agy` (Unix shell) that records any invocation to `invocations`.
#[cfg(unix)]
fn fake_antigravity_cli(
    directory: &std::path::Path,
    invocations: &std::path::Path,
) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = directory.join("agy");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{}\"\nprintf 1.5.14\n",
            invocations.display()
        ),
    )
    .expect("fake agy");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("executable");
    path
}

/// Antigravity quota polling (#452) is registered in `production_fetchers` and opt-in: omitting it
/// returns Claude and Codex only, and explicitly naming `antigravity` (even forced) while consent
/// is `ask` returns an unavailable snapshot without ever spawning the configured `agy` binary.
#[cfg(unix)]
#[tokio::test]
async fn provider_usage_rpcs_answer_antigravity_only_when_named() {
    let temp = TempDir::new().expect("temporary directory");
    let invocations = temp.path().join("agy-invocations.log");
    let agy = fake_antigravity_cli(temp.path(), &invocations);
    let settings_root = temp.path().join("settings");
    std::fs::create_dir_all(&settings_root).expect("settings root");
    std::fs::write(
        settings_root.join("settings.json"),
        json!({
            "providerInstances": {"antigravity": {
                "driver": "antigravity",
                "enabled": true,
                "config": {"binaryPath": agy.to_string_lossy()}
            }}
        })
        .to_string(),
    )
    .expect("settings");
    let antigravity = provider_usage::production_fetchers(
        bibcode_server::server_settings::ProviderSettingsStore::new(&settings_root),
        None,
    )
    .into_iter()
    .filter(|fetcher| fetcher.provider == provider_usage::ProviderUsageProvider::Antigravity)
    .collect::<Vec<_>>();
    assert_eq!(
        antigravity.len(),
        1,
        "production_fetchers must register the opt-in Antigravity usage fetcher"
    );
    let usage = provider_usage::ProviderUsageService::with_usage_access_consent(
        antigravity,
        Arc::new(time::OffsetDateTime::now_utc),
        bibcode_server::server_settings::UsageAccessSettings::default(),
    );
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, fixture_services_with_usage(usage));
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        let names = |value: &Value| -> Vec<String> {
            value["providers"]
                .as_array()
                .expect("providers")
                .iter()
                .map(|snapshot| snapshot["provider"].as_str().unwrap().to_owned())
                .collect()
        };
        let legacy = ["claude", "codex"];
        let omitted =
            success_value(request(socket, "1", "server.refreshProviderUsage", json!({})).await);
        assert_eq!(names(&omitted), legacy);
        let named = success_value(
            request(
                socket,
                "2",
                "server.refreshProviderUsage",
                json!({ "providers": ["antigravity"], "force": true }),
            )
            .await,
        );
        assert_eq!(names(&named), ["claude", "codex", "antigravity"]);
        let antigravity = &named["providers"][2];
        assert_eq!(antigravity["status"], "unavailable", "{antigravity}");
        assert!(
            !invocations.exists(),
            "forced Antigravity usage refresh must never spawn agy"
        );

        let read_omitted =
            success_value(request(socket, "3", "server.getProviderUsage", json!({})).await);
        assert_eq!(names(&read_omitted), legacy);
        let read_named = success_value(
            request(
                socket,
                "4",
                "server.getProviderUsage",
                json!({ "providers": ["antigravity"] }),
            )
            .await,
        );
        assert_eq!(names(&read_named), ["claude", "codex", "antigravity"]);
        assert_eq!(read_named["providers"][2]["status"], "unavailable");
        let refresh_omitted = success_value(
            request(
                socket,
                "5",
                "server.refreshProviderUsage",
                json!({ "force": true }),
            )
            .await,
        );
        assert_eq!(names(&refresh_omitted), legacy);
        assert!(!invocations.exists());
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn terminal_command_activity_hint_decodes_strictly_without_entering_launch_env() {
    let temp = TempDir::new().expect("temporary directory");
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, fixture_services());
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        let env_probe = temp.path().join("activity-env-probe.txt");
        let (executable, args) = environment_probe_command(&env_probe);
        let valid = json!({
            "threadId": "thread-command-activity",
            "terminalId": "term-valid",
            "cwd": temp.path().to_string_lossy(),
            "env": {
                "COMMAND_ONLY": "command",
                "RUNTIME_ONLY": "runtime",
                "SHARED": "runtime",
            },
            "command": {
                "executable": executable,
                "args": args,
                "activity": {
                    "driverKind": "codex",
                    "providerInstanceId": "activity_instance_marker",
                },
            },
        });
        assert_success(request(socket, "1", "terminal.open", valid).await);
        let env_probe_contents = read_file_with_retry(&env_probe).await;
        assert_eq!(env_probe_contents, "command|runtime|runtime|clean");
        assert_success(
            request(
                socket,
                "2",
                "terminal.close",
                json!({
                    "threadId": "thread-command-activity",
                    "terminalId": "term-valid",
                }),
            )
            .await,
        );

        let invalid_activities = [
            json!({
                "driverKind": "unknown.driver",
                "providerInstanceId": "codex",
            }),
            json!({
                "driverKind": "codex",
                "providerInstanceId": "",
            }),
            json!({
                "driverKind": "codex",
                "providerInstanceId": "x".repeat(65),
            }),
            json!({
                "driverKind": "codex",
            }),
            json!({
                "driverKind": "codex",
                "providerInstanceId": "codex",
                "token": "secret",
            }),
            json!({
                "driverKind": "codex",
                "providerInstanceId": "codex",
                "secret": "secret",
            }),
            Value::Null,
        ];
        for (index, activity) in invalid_activities.into_iter().enumerate() {
            let invalid_probe = temp.path().join(format!("invalid-activity-{index}.txt"));
            let (executable, args) = environment_probe_command(&invalid_probe);
            assert_error_tag(
                request(
                    socket,
                    &format!("{}", index + 3),
                    "terminal.open",
                    json!({
                        "threadId": "thread-command-activity",
                        "terminalId": format!("term-invalid-{index}"),
                        "cwd": temp.path().to_string_lossy(),
                        "command": {
                            "executable": executable,
                            "args": args,
                            "activity": activity,
                        },
                    }),
                )
                .await,
                "RpcRequestInvalid",
            );
        }
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn provider_usage_reset_rpc_rejects_blank_request_ids_with_typed_error() {
    let temp = TempDir::new().expect("temporary directory");
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, fixture_services());
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = request(
        socket.as_mut().expect("socket"),
        "1",
        "server.consumeCodexRateLimitReset",
        json!({ "requestId": " \t\r\n " }),
    )
    .await;
    match result {
        ServerMessage::Exit {
            exit: RpcExit::Failure { cause: ref items },
            ..
        } => {
            let [CauseItem::Fail { error }] = items.as_slice() else {
                panic!("expected a single failure cause, got {items:?}");
            };
            assert_eq!(error["_tag"], "ServerProviderUsageResetError");
            assert_eq!(error["message"], "Codex reset request ID is required.");
        }
        other => panic!("expected typed reset failure, got {other:?}"),
    }

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
}

#[tokio::test]
async fn terminal_rpc_attach_tracks_activity_and_cleans_up_running_child_processes() {
    let temp = TempDir::new().expect("temporary directory");
    let services = fixture_services();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");

    let mut events = Some(open_socket(handle.local_addr()).await);
    let mut metadata = Some(open_socket(handle.local_addr()).await);
    let mut attach = Some(open_socket(handle.local_addr()).await);
    let mut control = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let events = events.as_mut().expect("events socket");
        let metadata = metadata.as_mut().expect("metadata socket");
        let attach = attach.as_mut().expect("attach socket");
        let control = control.as_mut().expect("control socket");

        send_request(events, "1", "subscribeTerminalEvents", json!({})).await;
        send_request(metadata, "1", "subscribeTerminalMetadata", json!({})).await;
        assert_eq!(
            next_chunk_and_ack(metadata, "1").await,
            vec![json!({ "type": "snapshot", "terminals": [] })]
        );

        send_request(
            attach,
            "1",
            "terminal.attach",
            json!({
                "threadId": "thread-activity",
                "terminalId": "term-activity",
                "cwd": temp.path().to_string_lossy(),
                "cols": 120,
                "rows": 30,
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
            }),
        )
        .await;
        let snapshot = next_chunk_and_ack(attach, "1").await;
        assert_eq!(snapshot[0]["type"], "snapshot");
        assert_eq!(snapshot[0]["snapshot"]["terminalId"], "term-activity");
        assert_eq!(snapshot[0]["snapshot"]["status"], "running");

        let started = next_terminal_event_and_ack(events, "1", "started", |value| {
            value["type"] == "started" && value["terminalId"] == "term-activity"
        })
        .await;
        assert_eq!(started["snapshot"]["status"], "running");

        let upsert =
            next_matching_chunk_value(metadata, "1", "initial running metadata upsert", |value| {
                value["type"] == "upsert" && value["terminal"]["terminalId"] == "term-activity"
            })
            .await;
        assert_eq!(upsert["terminal"]["status"], "running");

        maybe_prime_terminal(control, "thread-activity", "term-activity").await;
        assert_success(
            request(
                control,
                "2",
                "terminal.write",
                json!({
                    "threadId": "thread-activity",
                    "terminalId": "term-activity",
                    "data": long_running_command(),
                }),
            )
            .await,
        );

        let output = next_terminal_event_and_ack(attach, "1", "marked output", |value| {
            value["type"] == "output"
                && value["data"]
                    .as_str()
                    .is_some_and(|data| data.contains(long_running_output_marker()))
        })
        .await;
        assert!(
            output["data"]
                .as_str()
                .is_some_and(|data| data.contains(long_running_output_marker())),
            "long-running child should emit observable output"
        );

        let activity = next_terminal_event_and_ack(events, "1", "running activity", |value| {
            value["type"] == "activity"
                && value["terminalId"] == "term-activity"
                && value["hasRunningSubprocess"] == true
                && value["label"] == long_running_label()
        })
        .await;
        assert_eq!(activity["label"].as_str(), Some(long_running_label()));

        let metadata_activity = next_matching_chunk_value(
            metadata,
            "1",
            "running subprocess metadata upsert",
            |value| {
                value["type"] == "upsert"
                    && value["terminal"]["terminalId"] == "term-activity"
                    && value["terminal"]["hasRunningSubprocess"] == true
                    && value["terminal"]["label"] == long_running_label()
            },
        )
        .await;
        assert_eq!(
            metadata_activity["terminal"]["label"].as_str(),
            Some(long_running_label())
        );

        assert_success(
            request(
                control,
                "3",
                "terminal.close",
                json!({
                    "threadId": "thread-activity",
                    "terminalId": "term-activity",
                }),
            )
            .await,
        );

        let closed = next_terminal_event_and_ack(attach, "1", "closed", |value| {
            value["type"] == "closed" && value["terminalId"] == "term-activity"
        })
        .await;
        assert_eq!(closed["threadId"], "thread-activity");
        let removed =
            next_expected_chunk_value_and_ack(metadata, "1", "metadata remove", |value| {
                value["type"] == "remove" && value["terminalId"] == "term-activity"
            })
            .await;
        assert_eq!(removed["threadId"], "thread-activity");

        assert_error_tag(
            request(
                control,
                "4",
                "terminal.write",
                json!({
                    "threadId": "thread-activity",
                    "terminalId": "term-activity",
                    "data": "echo should-not-run\r\n",
                }),
            )
            .await,
            "TerminalSessionLookupError",
        );
    })
    .catch_unwind()
    .await;

    close_socket(&mut attach).await;
    close_socket(&mut metadata).await;
    close_socket(&mut events).await;
    close_socket(&mut control).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn terminal_rpc_clear_resize_restart_exit_and_restart_if_not_running_round_trip() {
    let temp = TempDir::new().expect("temporary directory");
    let services = fixture_services();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");

    let mut events = Some(open_socket(handle.local_addr()).await);
    let mut metadata = Some(open_socket(handle.local_addr()).await);
    let mut attach = Some(open_socket(handle.local_addr()).await);
    let mut control = Some(open_socket(handle.local_addr()).await);
    let mut reattach = None;
    let mut post_restart_attach = None;
    let mut failing_attach = None;
    let mut restarting_attach = None;

    let result = AssertUnwindSafe(async {
        let events = events.as_mut().expect("events socket");
        let metadata = metadata.as_mut().expect("metadata socket");
        let attach = attach.as_mut().expect("attach socket");
        let control = control.as_mut().expect("control socket");

        send_request(events, "1", "subscribeTerminalEvents", json!({})).await;
        send_request(metadata, "1", "subscribeTerminalMetadata", json!({})).await;
        assert_eq!(
            next_chunk_and_ack(metadata, "1").await,
            vec![json!({ "type": "snapshot", "terminals": [] })]
        );

        let opened = success_value(
            request(
                control,
                "2",
                "terminal.open",
                json!({
                    "threadId": "thread-restart",
                    "terminalId": "term-restart",
                    "cwd": temp.path().to_string_lossy(),
                    "cols": 151,
                    "rows": 50,
                    "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
                }),
            )
            .await,
        );
        assert_eq!(opened["status"], "running");
        assert_eq!(opened["size"]["cols"], 151);
        assert_eq!(opened["size"]["rows"], 50);
        assert!(opened["size"]["sizeClaim"].is_null());
        let first_pid = opened["pid"].as_u64().expect("terminal pid");

        let started = next_terminal_event_and_ack(events, "1", "started", |value| {
            value["type"] == "started" && value["terminalId"] == "term-restart"
        })
        .await;
        assert_eq!(started["snapshot"]["status"], "running");
        let running_metadata =
            next_matching_chunk_value(metadata, "1", "opened terminal metadata upsert", |value| {
                value["type"] == "upsert" && value["terminal"]["terminalId"] == "term-restart"
            })
            .await;
        assert_eq!(running_metadata["terminal"]["status"], "running");

        send_request(
            attach,
            "1",
            "terminal.attach",
            json!({
                "threadId": "thread-restart",
                "terminalId": "term-restart",
                "sizeClaim": "rpc-renderer",
            }),
        )
        .await;
        let attached = next_chunk_and_ack(attach, "1").await;
        assert_eq!(attached[0]["snapshot"]["pid"].as_u64(), Some(first_pid));

        maybe_prime_terminal(control, "thread-restart", "term-restart").await;
        let token = "BIBCODE_RPC_CLEAR_RESTART";
        assert_success(
            request(
                control,
                "3",
                "terminal.write",
                json!({
                    "threadId": "thread-restart",
                    "terminalId": "term-restart",
                    "data": shell_echo_command(token),
                }),
            )
            .await,
        );
        let output = next_terminal_event_and_ack(attach, "1", "echo output", |value| {
            value["type"] == "output"
                && value["data"]
                    .as_str()
                    .is_some_and(|data| data.contains(token))
        })
        .await;
        assert!(
            output["data"]
                .as_str()
                .is_some_and(|data| data.contains(token))
        );

        assert_success(
            request(
                control,
                "4",
                "terminal.clear",
                json!({
                    "threadId": "thread-restart",
                    "terminalId": "term-restart",
                }),
            )
            .await,
        );
        let cleared = next_terminal_event_and_ack(attach, "1", "cleared", |value| {
            value["type"] == "cleared" && value["terminalId"] == "term-restart"
        })
        .await;
        assert_eq!(cleared["threadId"], "thread-restart");
        let cleared_sequence = cleared["sequence"]
            .as_u64()
            .expect("cleared event sequence");
        let cleared_event = next_terminal_event_and_ack(events, "1", "cleared", |value| {
            value["type"] == "cleared" && value["terminalId"] == "term-restart"
        })
        .await;
        assert_eq!(cleared_event["threadId"], "thread-restart");

        reattach = Some(open_socket(handle.local_addr()).await);
        let reattach_socket = reattach.as_mut().expect("reattach socket");
        send_request(
            reattach_socket,
            "1",
            "terminal.attach",
            json!({
                "threadId": "thread-restart",
                "terminalId": "term-restart",
            }),
        )
        .await;
        let cleared_snapshot = next_chunk_and_ack(reattach_socket, "1").await;
        let snapshot = &cleared_snapshot[0]["snapshot"];
        let snapshot_sequence = snapshot["sequence"]
            .as_u64()
            .expect("reattached snapshot sequence");
        assert!(snapshot_sequence >= cleared_sequence);
        let history = snapshot["history"]
            .as_str()
            .expect("reattached snapshot history");
        assert!(
            !history.contains(token),
            "cleared history must not retain pre-clear output"
        );
        // #431 intentionally replays `\x1b[?2004h` across `terminal.clear` when a running shell
        // (such as bash with readline 8.1+ on Linux) already enabled bracketed paste mode.
        let history_without_mode_restore = history.strip_prefix("\x1b[?2004h").unwrap_or(history);
        if !history_without_mode_restore.is_empty() {
            assert!(
                snapshot_sequence > cleared_sequence,
                "non-empty history must contain output received after terminal.clear (got {history:?})"
            );
        }

        assert_success(
            request(
                control,
                "5",
                "terminal.resize",
                json!({
                    "threadId": "thread-restart",
                    "terminalId": "term-restart",
                    "cols": 100,
                    "rows": 24,
                    "sizeClaim": "rpc-renderer",
                }),
            )
            .await,
        );
        let resized =
            next_terminal_event_and_ack(attach, "1", "resized", |value| value["type"] == "resized")
                .await;
        assert_eq!(resized["size"]["cols"], 100);
        assert_eq!(resized["size"]["rows"], 24);
        assert_eq!(resized["size"]["sizeClaim"], "rpc-renderer");
        assert_error_tag(
            request(
                control,
                "6",
                "terminal.restart",
                json!({
                    "threadId": "thread-restart",
                    "terminalId": "term-restart",
                    "cwd": temp.path().to_string_lossy(),
                    "rows": 24,
                    "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
                }),
            )
            .await,
            "RpcRequestInvalid",
        );

        let restarted = success_value(
            request(
                control,
                "7",
                "terminal.restart",
                json!({
                    "threadId": "thread-restart",
                    "terminalId": "term-restart",
                    "cwd": temp.path().to_string_lossy(),
                    "cols": 80,
                    "rows": 20,
                    "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
                }),
            )
            .await,
        );
        assert_eq!(restarted["status"], "running");
        assert_ne!(restarted["pid"].as_u64(), Some(first_pid));

        let (attach_restarted, attach_saw_exit) =
            next_restart_event_and_ack(attach, "1", "thread-restart", "term-restart").await;
        assert_eq!(attach_restarted["snapshot"]["status"], "running");
        let (restarted_event, events_saw_exit) =
            next_restart_event_and_ack(events, "1", "thread-restart", "term-restart").await;
        assert_eq!(events_saw_exit, attach_saw_exit);
        assert_eq!(restarted_event["snapshot"]["status"], "running");
        let (restarted_metadata, metadata_saw_exit) =
            next_restart_metadata_upsert(metadata, "1", "thread-restart", "term-restart").await;
        assert_eq!(metadata_saw_exit, events_saw_exit);
        assert_eq!(restarted_metadata["terminal"]["status"], "running");

        post_restart_attach = Some(open_socket(handle.local_addr()).await);
        let post_restart_attach_socket = post_restart_attach
            .as_mut()
            .expect("post-restart attach socket");
        send_request(
            post_restart_attach_socket,
            "2",
            "terminal.attach",
            json!({
                "threadId": "thread-restart",
                "terminalId": "term-restart",
            }),
        )
        .await;
        let restarted_snapshot = next_chunk_and_ack(post_restart_attach_socket, "2").await;
        let restarted_pid = restarted["pid"].as_u64().expect("restarted terminal pid");
        assert_eq!(
            restarted_snapshot[0]["snapshot"]["pid"].as_u64(),
            Some(restarted_pid)
        );
        let diagnostics =
            success_value(request(control, "8", "server.getProcessDiagnostics", json!({})).await);
        let restarted_process_key = diagnostics["processes"]
            .as_array()
            .expect("diagnostic processes")
            .iter()
            .find(|process| process["pid"].as_u64() == Some(restarted_pid))
            .and_then(|process| process["processKey"].as_str())
            .expect("restarted terminal process key");

        let signal_result = success_value(
            request(
                control,
                "9",
                "server.signalProcess",
                json!({
                    "pid": restarted_pid,
                    "processKey": restarted_process_key,
                    "signal": "SIGKILL",
                }),
            )
            .await,
        );
        let signal_supported = signal_result["signaled"] == true;
        assert_eq!(
            signal_supported,
            cfg!(any(target_os = "linux", windows)),
            "only identity-bound platform signal implementations may report success"
        );
        if !signal_supported {
            assert_success(
                request(
                    control,
                    "10",
                    "terminal.write",
                    json!({
                        "threadId": "thread-restart",
                        "terminalId": "term-restart",
                        "data": "exit 0\r\n",
                    }),
                )
                .await,
            );
        }
        let expected_exit_code = if signal_supported {
            expected_killed_exit_code()
        } else {
            json!(0)
        };

        let exited =
            next_terminal_event_and_ack(post_restart_attach_socket, "2", "exited", |value| {
                value["type"] == "exited" && value["terminalId"] == "term-restart"
            })
            .await;
        assert_eq!(exited["exitCode"], expected_exit_code);
        assert_eq!(exited["exitSignal"], expected_killed_exit_signal());
        let exited_metadata =
            next_matching_chunk_value(metadata, "1", "exited terminal metadata upsert", |value| {
                value["type"] == "upsert"
                    && value["terminal"]["terminalId"] == "term-restart"
                    && value["terminal"]["status"] == "exited"
            })
            .await;
        assert_eq!(exited_metadata["terminal"]["pid"], Value::Null);
        assert_eq!(exited_metadata["terminal"]["exitCode"], expected_exit_code);

        failing_attach = Some(open_socket(handle.local_addr()).await);
        let failing_attach_socket = failing_attach.as_mut().expect("failing attach socket");
        send_request(
            failing_attach_socket,
            "1",
            "terminal.attach",
            json!({
                "threadId": "thread-restart",
                "terminalId": "term-restart",
                "restartIfNotRunning": true,
            }),
        )
        .await;
        assert_error_tag(
            next_message(failing_attach_socket).await,
            "TerminalNotRunningError",
        );

        restarting_attach = Some(open_socket(handle.local_addr()).await);
        let restarting_attach_socket = restarting_attach
            .as_mut()
            .expect("restarting attach socket");
        send_request(
            restarting_attach_socket,
            "1",
            "terminal.attach",
            json!({
                "threadId": "thread-restart",
                "terminalId": "term-restart",
                "cwd": temp.path().to_string_lossy(),
                "restartIfNotRunning": true,
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                },
                "cols": 90,
                "rows": 25,
            }),
        )
        .await;
        let attach_restart_snapshot = next_chunk_and_ack(restarting_attach_socket, "1").await;
        assert_eq!(attach_restart_snapshot[0]["snapshot"]["status"], "running");
        let (attach_restart, _) =
            next_restart_event_and_ack(events, "1", "thread-restart", "term-restart").await;
        assert_eq!(attach_restart["snapshot"]["status"], "running");
        assert_eq!(
            attach_restart["snapshot"]["pid"],
            attach_restart_snapshot[0]["snapshot"]["pid"]
        );
        let attach_restart_metadata =
            next_expected_chunk_value_and_ack(metadata, "1", "running metadata upsert", |value| {
                value["type"] == "upsert"
                    && value["terminal"]["terminalId"] == "term-restart"
                    && value["terminal"]["status"] == "running"
                    && value["terminal"]["pid"] == attach_restart_snapshot[0]["snapshot"]["pid"]
            })
            .await;
        assert_eq!(attach_restart_metadata["terminal"]["status"], "running");
    })
    .catch_unwind()
    .await;

    close_socket(&mut reattach).await;
    close_socket(&mut post_restart_attach).await;
    close_socket(&mut restarting_attach).await;
    close_socket(&mut failing_attach).await;
    close_socket(&mut attach).await;
    close_socket(&mut metadata).await;
    close_socket(&mut events).await;
    close_socket(&mut control).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// Two viewers of one terminal (#348). The owner's renderer holds a stale size, so its fit
/// differs from what it shows while the server already holds that fit: the repair claim is an
/// exact no-op. The server answers with the size it holds and acknowledges the claim on the
/// owner's stream alone, in order, so the owner ends at the right size with no width change.
#[tokio::test]
async fn terminal_rpc_repair_claim_for_the_held_size_is_answered_and_acknowledged_in_order() {
    let temp = TempDir::new().expect("temporary directory");
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, fixture_services());
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut owner = Some(open_socket(handle.local_addr()).await);
    let mut mirror = Some(open_socket(handle.local_addr()).await);
    let mut control = Some(open_socket(handle.local_addr()).await);
    let ids = json!({ "threadId": "thread-repair", "terminalId": "term-repair" });

    let result = AssertUnwindSafe(async {
        let owner = owner.as_mut().expect("owner socket");
        let mirror = mirror.as_mut().expect("mirror socket");
        let control = control.as_mut().expect("control socket");
        success_value(
            request(
                control,
                "1",
                "terminal.open",
                json!({
                    "threadId": "thread-repair",
                    "terminalId": "term-repair",
                    "cwd": temp.path().to_string_lossy(),
                    "cols": 80,
                    "rows": 30,
                    "env": {
                        "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                        "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                    }
                }),
            )
            .await,
        );
        let attach = |claim: &str| {
            let mut input = ids.clone();
            input["sizeClaim"] = json!(claim);
            input
        };
        send_request(owner, "1", "terminal.attach", attach("owner-viewer")).await;
        let owned = next_chunk_and_ack(owner, "1").await;
        assert_eq!(owned[0]["snapshot"]["size"]["sizeClaim"], "owner-viewer");
        let generation = owned[0]["snapshot"]["generation"].clone();
        assert!(
            generation["process"]
                .as_u64()
                .is_some_and(|process| process >= 1)
        );
        send_request(mirror, "1", "terminal.attach", attach("mirror-viewer")).await;
        next_chunk_and_ack(mirror, "1").await;

        // The owner fits 20 rows; both viewers see the applied size.
        let mut resize = ids.clone();
        resize["cols"] = json!(80);
        resize["rows"] = json!(20);
        resize["sizeClaim"] = json!("owner-viewer");
        // A current client reads the structured answer; an older one gets null (#348).
        resize["structuredResult"] = json!(true);
        let applied = success_value(request(control, "2", "terminal.resize", resize.clone()).await);
        assert_eq!(applied["outcome"], "applied");
        assert_eq!(applied["generation"], generation);
        for socket in [&mut *owner, &mut *mirror] {
            let event = next_terminal_event_and_ack(socket, "1", "applied size", |value| {
                value["type"] == "resized"
            })
            .await;
            assert_eq!(event["sequence"], applied["sequence"]);
            assert_eq!(event["size"]["rows"], 20);
        }

        // The owner's renderer kept 30 rows (a stale size); it claims its fit again, which the
        // server already holds.
        let repair = success_value(request(control, "3", "terminal.resize", resize).await);
        assert_eq!(repair["outcome"], "unchanged");
        assert_eq!(
            repair["size"],
            json!({ "cols": 80, "rows": 20, "sizeClaim": "owner-viewer" })
        );
        let acknowledgement = next_terminal_event_and_ack(owner, "1", "acknowledgement", |value| {
            value["type"] == "resized"
        })
        .await;
        assert_eq!(acknowledgement["sequence"], repair["sequence"]);
        assert_eq!(acknowledgement["size"]["rows"], 20);
        assert_eq!(acknowledgement["size"]["cols"], 80);

        // The mirror gets no acknowledgement of another viewer's claim.
        maybe_prime_terminal(control, "thread-repair", "term-repair").await;
        let token = "BIBCODE_RPC_REPAIR";
        let mut write = ids.clone();
        write["data"] = json!(shell_echo_command(token));
        assert_success(request(control, "4", "terminal.write", write).await);
        let next = next_terminal_event_and_ack(mirror, "1", "mirror output", |value| {
            value["type"] == "resized"
                || value["data"]
                    .as_str()
                    .is_some_and(|data| data.contains(token))
        })
        .await;
        assert_eq!(next["type"], "output");

        // A claim from a viewer the server does not know changes nothing and says so.
        let mut unknown = ids.clone();
        unknown["cols"] = json!(90);
        unknown["rows"] = json!(40);
        unknown["sizeClaim"] = json!("departed-viewer");
        unknown["structuredResult"] = json!(true);
        let declined = success_value(request(control, "5", "terminal.resize", unknown).await);
        assert_eq!(declined["outcome"], "claimNotRegistered");
        assert_eq!(declined["size"]["rows"], 20);
    })
    .catch_unwind()
    .await;

    close_socket(&mut owner).await;
    close_socket(&mut mirror).await;
    close_socket(&mut control).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// In a process of its own: it checks that client batches are refused while the profiler is
/// off, and the profiler is process-wide, so a sibling test that turns it on would make them
/// accepted.
#[tokio::test]
async fn server_terminal_auxiliary_rpcs_surface_runtime_state_validation_and_interrupts() {
    let Some(isolated) = reexec::in_own_process(
        "server_terminal_auxiliary_rpcs_surface_runtime_state_validation_and_interrupts",
    ) else {
        return;
    };
    let temp = TempDir::new().expect("temporary directory");
    let services = fixture_services();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, services);
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");

    let mut control = Some(open_socket(handle.local_addr()).await);
    let mut cloud_install = Some(open_socket(handle.local_addr()).await);
    let mut interruptible_attach = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let control = control.as_mut().expect("control socket");
        let cloud_install = cloud_install.as_mut().expect("cloud install socket");
        let interruptible_attach = interruptible_attach
            .as_mut()
            .expect("interruptible attach socket");

        let settings = success_value(request(control, "1", "server.getSettings", json!({})).await);
        assert_eq!(settings["automaticGitFetchInterval"], 180000);

        let diagnostics =
            success_value(request(control, "2", "server.getProcessDiagnostics", json!({})).await);
        assert_eq!(
            diagnostics["serverPid"].as_u64(),
            Some(u64::from(std::process::id()))
        );
        assert!(
            diagnostics["totals"]["combined"]["processCount"]
                .as_u64()
                .is_some()
        );

        let history = success_value(
            request(
                control,
                "3",
                "server.getProcessResourceHistory",
                json!({
                    "windowMs": 5_000,
                    "bucketMs": 1_000,
                }),
            )
            .await,
        );
        assert_eq!(history["windowMs"], 5_000);
        assert_eq!(history["bucketMs"], 1_000);

        let profiler =
            success_value(request(control, "10", "server.getProfilerStatus", json!({})).await);
        assert_eq!(profiler["enabled"], false);
        assert_eq!(profiler["capabilities"]["storage"], "ok");
        assert_eq!(profiler["findings"], json!([]));
        // A valid batch is ignored while the profiler is off.
        let reported = success_value(
            request(
                control,
                "11",
                "server.reportProfilerClientBatch",
                client_batch(1),
            )
            .await,
        );
        assert_eq!(reported["accepted"], false);
        // Over 64 records, and over 64 KiB: typed errors, and the connection stays open.
        assert_error_tag(
            request(
                control,
                "12",
                "server.reportProfilerClientBatch",
                client_batch(65),
            )
            .await,
            "ProfilerClientBatchTooLarge",
        );
        let mut oversized = client_batch(1);
        oversized["capabilities"] = json!(["x".repeat(70 * 1024)]);
        assert_error_tag(
            request(control, "13", "server.reportProfilerClientBatch", oversized).await,
            "ProfilerClientBatchTooLarge",
        );
        let at_the_limit = success_value(
            request(
                control,
                "14",
                "server.reportProfilerClientBatch",
                client_batch(64),
            )
            .await,
        );
        assert_eq!(at_the_limit["accepted"], false);

        let refreshed = success_value(
            request(
                control,
                "4",
                "server.refreshProviderUsage",
                json!({
                    "providers": ["claude"],
                }),
            )
            .await,
        );
        assert_eq!(refreshed["providers"][0]["provider"], "claude");
        assert_error_tag(
            request(
                control,
                "5",
                "server.refreshProviderUsage",
                json!({
                    "providers": ["invalid-provider"],
                }),
            )
            .await,
            "RpcRequestInvalid",
        );

        let relay_status =
            success_value(request(control, "6", "cloud.getRelayClientStatus", json!({})).await);
        assert_eq!(relay_status["status"], "missing");
        assert_eq!(relay_status["version"], "1.0.0");

        send_request(cloud_install, "1", "cloud.installRelayClient", json!({})).await;
        // Items queued behind an unacknowledged chunk may share the next one.
        let mut events = next_chunk_and_ack(cloud_install, "1").await;
        while events.len() < 2 {
            events.extend(next_chunk_and_ack(cloud_install, "1").await);
        }
        assert_eq!(
            events,
            vec![
                json!({ "type": "progress", "stage": "download" }),
                json!({
                    "type": "complete",
                    "status": { "status": "missing", "version": "1.0.0" }
                }),
            ]
        );
        assert!(matches!(
            next_message(cloud_install).await,
            ServerMessage::Exit {
                exit: RpcExit::Success { value: None },
                ..
            }
        ));

        send_request(
            interruptible_attach,
            "1",
            "terminal.attach",
            json!({
                "threadId": "thread-interrupt",
                "terminalId": "term-interrupt",
                "cwd": temp.path().to_string_lossy(),
                "cols": 120,
                "rows": 30,
                "env": {
                    "HOME": hermetic_providers::isolated_terminal_home(temp.path()),
                    "USERPROFILE": hermetic_providers::isolated_terminal_home(temp.path()),
                }
            }),
        )
        .await;
        let snapshot = next_chunk(interruptible_attach, "1").await;
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0]["type"], "snapshot");
        send_interrupt(interruptible_attach, "1").await;
        assert!(matches!(
            next_message(interruptible_attach).await,
            ServerMessage::Exit {
                request_id,
                exit: RpcExit::Failure { cause },
            } if request_id.as_str() == "1"
                && cause == vec![CauseItem::Interrupt { fiber_id: None }]
        ));

        assert_error_tag(
            request(
                control,
                "7",
                "server.signalProcess",
                json!({
                    "pid": std::process::id(),
                    "processKey": format!("{}:0", std::process::id()),
                    "signal": "SIGHUP",
                }),
            )
            .await,
            "RpcRequestInvalid",
        );
        let not_signaled = success_value(
            request(
                control,
                "8",
                "server.signalProcess",
                json!({
                    "pid": u32::MAX,
                    "processKey": format!("{}:999", u32::MAX),
                    "signal": "SIGINT",
                }),
            )
            .await,
        );
        assert_eq!(not_signaled["signaled"], false);
        assert_eq!(not_signaled["pid"], u32::MAX);
        let server_process_key = diagnostics["processes"]
            .as_array()
            .expect("diagnostic processes")
            .iter()
            .find(|process| process["pid"].as_u64() == Some(u64::from(std::process::id())))
            .and_then(|process| process["processKey"].as_str())
            .expect("server process key");
        let core_not_signaled = success_value(
            request(
                control,
                "9",
                "server.signalProcess",
                json!({
                    "pid": std::process::id(),
                    "processKey": server_process_key,
                    "signal": "SIGINT",
                }),
            )
            .await,
        );
        assert_eq!(core_not_signaled["signaled"], false);
    })
    .catch_unwind()
    .await;

    close_socket(&mut interruptible_attach).await;
    close_socket(&mut cloud_install).await;
    close_socket(&mut control).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
    isolated.complete();
}

fn assert_terminal_open_and_metadata_upsert(messages: [ServerMessage; 2]) {
    assert!(messages.iter().any(|message| matches!(
        message,
        ServerMessage::Exit {
            exit: RpcExit::Success { .. },
            ..
        }
    )));
    assert!(messages.iter().any(|message| matches!(
        message,
        ServerMessage::Chunk { values, .. }
            if values.iter().any(|value|
                value["type"] == "upsert"
                    && value["terminal"]["terminalId"] == "term-1"
                    && value["terminal"]["status"] == "running"
            )
    )));
}

#[test]
fn registrar_source_contains_every_owned_rpc_name() {
    let source = include_str!("../src/production/server_terminal.rs");
    for method in [
        "terminal.open",
        "terminal.attach",
        "terminal.write",
        "terminal.resize",
        "terminal.clear",
        "terminal.restart",
        "terminal.close",
        "subscribeTerminalEvents",
        "subscribeTerminalMetadata",
        "server.getConfig",
        "server.getProcessDiagnostics",
        "server.getProcessResourceHistory",
        "server.subscribeHostMetrics",
        "server.getHostMetrics",
        "server.getProfilerStatus",
        "server.reportProfilerClientBatch",
        "server.getProviderUsage",
        "server.consumeCodexRateLimitReset",
        "server.getSettings",
        "server.getTraceDiagnostics",
        "server.refreshProviders",
        "server.refreshProviderUsage",
        "server.removeKeybinding",
        "server.signalProcess",
        "server.updateProvider",
        "server.updateTool",
        "server.updateSettings",
        "server.upsertKeybinding",
        "subscribeServerConfig",
        "subscribeServerLifecycle",
        "subscribeDiscoveredLocalServers",
        "cloud.getRelayClientStatus",
        "cloud.installRelayClient",
    ] {
        assert!(source.contains(method), "registrar is missing {method}");
    }
}

/// A `ProfilerClientBatch` as the web collector sends it, with `records` slow requests.
fn client_batch(records: usize) -> Value {
    json!({
        "clientId": "c1",
        "capabilities": ["heartbeat", "event"],
        "windowMs": 10_000,
        "records": (1..=records)
            .map(|n| json!({
                "correlationId": format!("c1:{n}"),
                "method": "server.getConfig",
                "rttMs": 1_500.5,
                "renderMs": 12.25,
                "startedAtMs": 2_000.0,
            }))
            .collect::<Vec<_>>(),
        "histograms": [{ "method": "server.getConfig", "buckets": [[3, 7], [64, 1]] }],
        "stalls": { "count": 1, "totalMs": 200, "maxMs": 200 },
        "interactions": { "count": 0, "maxMs": 0 },
        "jsHeapBytes": 52_428_800,
    })
}

fn fixture_services() -> ServerTerminalServices {
    fixture_services_with_usage(empty_usage())
}

fn empty_usage() -> provider_usage::ProviderUsageService {
    provider_usage::ProviderUsageService::new(Vec::new(), Arc::new(time::OffsetDateTime::now_utc))
}

fn fixture_services_with_usage(
    usage: provider_usage::ProviderUsageService,
) -> ServerTerminalServices {
    fixture_services_with_manager(
        terminal::TerminalManager::new(
            Arc::new(terminal::PortablePtyBackend),
            terminal::TerminalManagerOptions {
                subprocess_poll_interval: Duration::from_millis(100),
                ..terminal::TerminalManagerOptions::default()
            },
        ),
        usage,
    )
}

fn fixture_services_with_manager(
    terminal: terminal::TerminalManager,
    usage: provider_usage::ProviderUsageService,
) -> ServerTerminalServices {
    let sampler = Arc::new(diagnostics::NativeProcessSampler::default());
    let resource_sampler = Arc::new(diagnostics::NativeResourceSampler::new(
        sampler.clone(),
        diagnostics::ProcessAttributionRegistry::new(),
        Arc::new(diagnostics::NotApplicableUiProcessObserver),
    ));
    let monitor = Arc::new(diagnostics::DiagnosticsMonitor::new(
        resource_sampler.clone(),
        Duration::from_secs(60),
    ));
    let relay = cloud::RelayClientService::new(
        || async {
            cloud::RelayClientStatus::Missing {
                version: "1.0.0".into(),
            }
        },
        |report| async move {
            report(cloud::RelayClientInstallEvent::Progress {
                stage: "download".into(),
            })
            .await?;
            Ok(cloud::RelayClientStatus::Missing {
                version: "1.0.0".into(),
            })
        },
    );
    ServerTerminalServices::new(
        terminal,
        sampler,
        resource_sampler,
        monitor,
        usage,
        relay,
        Arc::new(FixtureControl),
    )
}

fn test_config(temp: &TempDir) -> ServerConfig {
    ServerConfig::new(temp.path())
        .with_bind("127.0.0.1", 0)
        .with_unsafe_no_auth()
}

async fn send_request(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    id: &str,
    tag: &str,
    payload: Value,
) {
    let message =
        json!({ "_tag": "Request", "id": id, "tag": tag, "payload": payload, "headers": [] });
    socket
        .send(Message::Text(message.to_string().into()))
        .await
        .expect("request sends");
}

async fn send_ack(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    request_id: &str,
) {
    let message = json!({ "_tag": "Ack", "requestId": request_id });
    socket
        .send(Message::Text(message.to_string().into()))
        .await
        .expect("acknowledgement sends");
}

async fn send_interrupt(socket: &mut TestSocket, request_id: &str) {
    let message = json!({ "_tag": "Interrupt", "requestId": request_id });
    socket
        .send(Message::Text(message.to_string().into()))
        .await
        .expect("interrupt sends");
}

async fn next_message(socket: &mut TestSocket) -> ServerMessage {
    next_message_for(socket, "server message").await
}

async fn next_message_for(socket: &mut TestSocket, expected: &str) -> ServerMessage {
    let message = tokio::time::timeout(
        TERMINAL_RPC_INTEGRATION_DEADLINE,
        next_frame_past_heartbeat(socket),
    )
    .await
    .unwrap_or_else(|error| panic!("response timeout while waiting for {expected}: {error}"))
    .expect("socket remains open")
    .expect("valid socket message");
    let Message::Text(text) = message else {
        panic!("expected text message")
    };
    serde_json::from_str(&text).expect("valid server message")
}

fn success_value(message: ServerMessage) -> Value {
    match message {
        ServerMessage::Exit {
            exit: RpcExit::Success { value: Some(value) },
            ..
        } => value,
        other => panic!("expected successful RPC response, got {other:?}"),
    }
}

fn failure_value(message: ServerMessage) -> Value {
    match message {
        ServerMessage::Exit {
            exit: RpcExit::Failure { cause },
            ..
        } => match cause.as_slice() {
            [CauseItem::Fail { error }] => error.clone(),
            other => panic!("expected one failure value, got {other:?}"),
        },
        other => panic!("expected failed RPC response, got {other:?}"),
    }
}

async fn open_socket(local_addr: SocketAddr) -> TestSocket {
    connect_async(format!("ws://{local_addr}/ws"))
        .await
        .expect("WebSocket connects")
        .0
}

async fn close_socket(socket: &mut Option<TestSocket>) {
    if let Some(socket) = socket.as_mut() {
        let _ = socket.close(None).await;
    }
}

async fn request(socket: &mut TestSocket, id: &str, tag: &str, payload: Value) -> ServerMessage {
    send_request(socket, id, tag, payload).await;
    next_message_for(socket, &format!("{tag} response (request {id})")).await
}

fn assert_success(message: ServerMessage) {
    assert!(
        matches!(
            message,
            ServerMessage::Exit {
                exit: RpcExit::Success { .. },
                ..
            }
        ),
        "expected a successful response, got {message:?}"
    );
}

fn assert_error_tag(message: ServerMessage, expected_tag: &str) {
    match message {
        ServerMessage::Exit {
            exit: RpcExit::Failure { cause: ref items },
            ..
        } => {
            let [CauseItem::Fail { error }] = items.as_slice() else {
                panic!("expected a single failure cause, got {items:?}");
            };
            assert_eq!(error["_tag"], expected_tag);
        }
        other => panic!("expected failure response, got {other:?}"),
    }
}

async fn next_chunk_and_ack(socket: &mut TestSocket, request_id: &str) -> Vec<Value> {
    let values = next_chunk(socket, request_id).await;
    send_ack(socket, request_id).await;
    values
}

async fn next_matching_chunk_value<F>(
    socket: &mut TestSocket,
    request_id: &str,
    expected: &str,
    matches: F,
) -> Value
where
    F: Fn(&Value) -> bool,
{
    loop {
        let values = next_chunk_for(socket, request_id, expected).await;
        send_ack(socket, request_id).await;
        if let Some(value) = values.into_iter().find(&matches) {
            return value;
        }
    }
}

async fn next_expected_chunk_value_and_ack<F>(
    socket: &mut TestSocket,
    request_id: &str,
    expected: &str,
    matches: F,
) -> Value
where
    F: Fn(&Value) -> bool,
{
    let values = next_chunk_for(socket, request_id, expected).await;
    let [value] = values.as_slice() else {
        panic!("expected one {expected} chunk value, got {values:?}");
    };
    assert!(matches(value), "expected {expected}, got {value:?}");
    let value = value.clone();
    send_ack(socket, request_id).await;
    value
}

async fn next_terminal_event_and_ack<F>(
    socket: &mut TestSocket,
    request_id: &str,
    expected: &str,
    matches: F,
) -> Value
where
    F: Fn(&Value) -> bool,
{
    // A chunk carries every event that was waiting, in order.
    loop {
        let values = next_chunk_for(socket, request_id, expected).await;
        send_ack(socket, request_id).await;
        for value in values {
            if matches(&value) {
                return value;
            }
            assert!(
                matches!(value["type"].as_str(), Some("output" | "activity")),
                "expected {expected}, got unexpected terminal lifecycle event {value:?}"
            );
        }
    }
}

async fn next_restart_event_and_ack(
    socket: &mut TestSocket,
    request_id: &str,
    thread_id: &str,
    terminal_id: &str,
) -> (Value, bool) {
    let mut saw_exit = false;

    // A chunk carries every event that was waiting, in order.
    loop {
        let values = next_chunk_for(socket, request_id, "restarted terminal event").await;
        send_ack(socket, request_id).await;
        for value in values {
            let matching_terminal =
                value["threadId"] == thread_id && value["terminalId"] == terminal_id;
            match value["type"].as_str() {
                Some("output" | "activity") => {}
                Some("exited") if matching_terminal => saw_exit = true,
                Some("restarted") if matching_terminal => return (value, saw_exit),
                _ => {
                    panic!(
                        "expected exited or restarted for {thread_id}/{terminal_id}, got {value:?}"
                    )
                }
            }
        }
    }
}

async fn next_restart_metadata_upsert(
    socket: &mut TestSocket,
    request_id: &str,
    thread_id: &str,
    terminal_id: &str,
) -> (Value, bool) {
    let mut saw_exit = false;

    loop {
        let values =
            next_chunk_for(socket, request_id, "running metadata upsert after restart").await;
        let [value] = values.as_slice() else {
            panic!("expected one metadata event while waiting for running upsert, got {values:?}");
        };
        let matching_terminal = value["type"] == "upsert"
            && value["terminal"]["threadId"] == thread_id
            && value["terminal"]["terminalId"] == terminal_id;

        match value["terminal"]["status"].as_str() {
            Some("exited") if matching_terminal => saw_exit = true,
            Some("running") if matching_terminal => {
                let upsert = value.clone();
                send_ack(socket, request_id).await;
                return (upsert, saw_exit);
            }
            _ => panic!(
                "expected exited or running metadata upsert for {thread_id}/{terminal_id}, got {value:?}"
            ),
        }
        send_ack(socket, request_id).await;
    }
}

async fn next_chunk(socket: &mut TestSocket, request_id: &str) -> Vec<Value> {
    next_chunk_for(socket, request_id, "stream chunk").await
}

async fn next_chunk_for(socket: &mut TestSocket, request_id: &str, expected: &str) -> Vec<Value> {
    match next_message_for(socket, &format!("{expected} (request {request_id})")).await {
        ServerMessage::Chunk {
            request_id: actual_request_id,
            values,
        } => {
            assert_eq!(actual_request_id.as_str(), request_id);
            values
        }
        other => panic!("expected chunk for request {request_id}, got {other:?}"),
    }
}

async fn maybe_prime_terminal(socket: &mut TestSocket, thread_id: &str, terminal_id: &str) {
    if cfg!(windows) {
        assert_success(
            request(
                socket,
                "90",
                "terminal.write",
                json!({
                    "threadId": thread_id,
                    "terminalId": terminal_id,
                    "data": "\u{1b}[1;1R",
                }),
            )
            .await,
        );
    }
}

fn shell_echo_command(token: &str) -> String {
    if cfg!(windows) {
        format!("echo {token}\r\n")
    } else {
        // Split the token in the command text so PTY input echo never matches the expected
        // stdout token before the shell finishes executing the command.
        let split = token
            .char_indices()
            .nth(token.chars().count() / 2)
            .map_or(0, |(idx, _)| idx);
        let (head, tail) = token.split_at(split);
        format!("printf '%s%s\\n' '{head}' '{tail}'\n")
    }
}

fn long_running_command() -> &'static str {
    if cfg!(windows) {
        // The default Windows shell is PowerShell (`pwsh`, else Windows PowerShell 5.1), where
        // `&` between commands is a parse error on 5.1; `;` separates them in both.
        "echo BIBCODE_RPC_LONG_RUNNING_READY; ping 127.0.0.1 -n 31\r\n"
    } else {
        "printf 'BIBCODE_RPC_%s\\n' 'LONG_RUNNING_READY'; sleep 30\n"
    }
}

fn environment_probe_command(output_path: &std::path::Path) -> (String, Vec<String>) {
    if cfg!(windows) {
        (
            "powershell.exe".to_owned(),
            vec![
                "-NoLogo".to_owned(),
                "-NoProfile".to_owned(),
                "-Command".to_owned(),
                format!(
                    "$activity = if (Get-ChildItem Env: | Where-Object {{ $_.Value -eq 'activity_instance_marker' }}) {{ 'activity' }} else {{ 'clean' }}; Set-Content -NoNewline -Path '{}' -Value \"$env:COMMAND_ONLY|$env:RUNTIME_ONLY|$env:SHARED|$activity\"",
                    output_path.display()
                ),
            ],
        )
    } else {
        (
            "/bin/sh".to_owned(),
            vec![
                "-c".to_owned(),
                format!(
                    "activity=clean; if env | grep -F 'activity_instance_marker' >/dev/null; then activity=activity; fi; printf '%s|%s|%s|%s' \"$COMMAND_ONLY\" \"$RUNTIME_ONLY\" \"$SHARED\" \"$activity\" > '{}'",
                    output_path.display()
                ),
            ],
        )
    }
}

async fn read_file_with_retry(path: &std::path::Path) -> String {
    tokio::time::timeout(TERMINAL_RPC_INTEGRATION_DEADLINE, async {
        loop {
            if let Ok(contents) = tokio::fs::read_to_string(path).await
                && !contents.is_empty()
            {
                return contents;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {}", path.display()))
}

fn long_running_output_marker() -> &'static str {
    "BIBCODE_RPC_LONG_RUNNING_READY"
}

fn long_running_label() -> &'static str {
    if cfg!(windows) { "PING" } else { "sleep" }
}

fn expected_killed_exit_code() -> Value {
    json!(1)
}

fn expected_killed_exit_signal() -> Value {
    Value::Null
}

/// A host source for the host metrics stream tests: fixed readings at once, no volumes.
#[derive(Debug)]
struct FixtureHostMetricsSource;

impl diagnostics::HostMetricsSource for FixtureHostMetricsSource {
    fn host_facts(&self) -> diagnostics::host_metrics::HostFacts {
        diagnostics::host_metrics::HostFacts {
            os: "linux",
            arch: "x86_64",
            cpu_count: 12,
            memory_total_bytes: 34_359_738_368,
        }
    }

    fn read_cpu_memory(
        &self,
    ) -> Result<diagnostics::host_metrics::CpuMemoryReading, diagnostics::SamplingError> {
        Ok(diagnostics::host_metrics::CpuMemoryReading {
            cpu_percent: 23.5,
            memory_total_bytes: 34_359_738_368,
            memory_used_bytes: 12_025_908_428,
        })
    }

    fn list_volumes(&self) -> Vec<diagnostics::host_metrics::VolumeDescriptor> {
        Vec::new()
    }

    fn read_volume_space(
        &self,
        _mount_point: &std::path::Path,
    ) -> Result<diagnostics::host_metrics::VolumeSpace, String> {
        Err("no volumes".to_owned())
    }
}

fn fixture_host_metrics() -> Arc<diagnostics::HostMetricsCollector> {
    Arc::new(diagnostics::HostMetricsCollector::new(
        Arc::new(FixtureHostMetricsSource),
        diagnostics::HostMetricsRates::default(),
        diagnostics::HostMetricsIdentity {
            boot_id: Some("00000000-0000-0000-0000-000000000000".to_owned()),
            started_at_ms: 1_700_000_000_000,
        },
    ))
}

fn sampled_at_ms(item: &Value) -> i128 {
    let text = item["sample"]["sampledAt"].as_str().expect("sampledAt");
    time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
        .expect("an RFC 3339 time")
        .unix_timestamp_nanos()
        / 1_000_000
}

#[tokio::test]
async fn host_metrics_stream_sends_a_snapshot_then_samples() {
    let temp = TempDir::new().expect("temporary directory");
    let collector = fixture_host_metrics();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(
        &mut registry,
        fixture_services().with_host_metrics(collector.clone()),
    );
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        send_request(socket, "1", "server.subscribeHostMetrics", json!({})).await;

        let snapshot = next_chunk_and_ack(socket, "1").await;
        let [snapshot] = snapshot.as_slice() else {
            panic!("one snapshot, got {snapshot:?}");
        };
        assert_eq!(snapshot["_tag"], "Snapshot");
        assert_eq!(snapshot["bootId"], "00000000-0000-0000-0000-000000000000");
        assert!(snapshot["startedAt"].is_string());
        assert_eq!(snapshot["host"]["cpuCount"], 12);
        let mut samples = Vec::new();
        while samples.len() < 2 {
            samples.extend(next_chunk_and_ack(socket, "1").await);
        }
        for sample in &samples {
            assert_eq!(sample["_tag"], "Sample");
            assert_eq!(sample["cpu"]["current"], 23.5);
        }
        // Liveness only: the cadence is tested on a paused clock in the collector's own tests.
        let sequence = |sample: &Value| sample["sample"]["sequence"].as_u64().expect("a sequence");
        assert!(sequence(&samples[1]) > sequence(&samples[0]), "{samples:?}");
        let gap = sampled_at_ms(&samples[1]) - sampled_at_ms(&samples[0]);
        assert!((1..=10_000).contains(&gap), "samples {gap} ms apart");
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    collector.shutdown().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// R82: the MCP `host_metrics` tool reads one Snapshot through `server.getHostMetrics`.
#[tokio::test]
async fn host_metrics_unary_answers_one_snapshot() {
    let temp = TempDir::new().expect("temporary directory");
    let collector = fixture_host_metrics();
    collector.start_background();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(
        &mut registry,
        fixture_services().with_host_metrics(collector.clone()),
    );
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        let snapshot =
            success_value(request(socket, "1", "server.getHostMetrics", json!({})).await);
        assert_eq!(snapshot["_tag"], "Snapshot");
        assert_eq!(snapshot["host"]["cpuCount"], 12);
        assert_eq!(snapshot["sample"]["cpuPercent"], 23.5);
        assert_eq!(snapshot["hiddenVolumes"], json!([]));
        // A unary read never holds the collector at the live rate.
        assert_eq!(collector.live_subscribers(), 0);
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    collector.shutdown().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn host_metrics_stream_ends_when_the_client_leaves() {
    let temp = TempDir::new().expect("temporary directory");
    let collector = fixture_host_metrics();
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(
        &mut registry,
        fixture_services().with_host_metrics(collector.clone()),
    );
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let result = AssertUnwindSafe(async {
        let socket_ref = socket.as_mut().expect("socket");
        send_request(socket_ref, "1", "server.subscribeHostMetrics", json!({})).await;
        let _ = next_chunk_and_ack(socket_ref, "1").await;
        assert_eq!(collector.live_subscribers(), 1);

        close_socket(&mut socket).await;
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while collector.live_subscribers() != 0 {
            assert!(
                std::time::Instant::now() < deadline,
                "the stream still holds the collector live"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    collector.shutdown().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn storage_timeout_diagnostics_enforces_scope_validation_rate_limit_and_survives_restart_into_bundle()
 {
    use std::io::Read as _;
    const DESKTOP_BOOTSTRAP: &str = "desktop-bootstrap-storage-timeout-test";
    const TOKEN_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
    const ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
    const BOOTSTRAP_TOKEN_TYPE: &str = "urn:bibcode:params:oauth:token-type:environment-bootstrap";

    async fn exchange(client: &reqwest::Client, base: &str, credential: &str) -> String {
        let resp = client
            .post(format!("{base}/oauth/token"))
            .form(&[
                ("grant_type", TOKEN_GRANT_TYPE),
                ("subject_token", credential),
                ("subject_token_type", BOOTSTRAP_TOKEN_TYPE),
                ("requested_token_type", ACCESS_TOKEN_TYPE),
            ])
            .send()
            .await
            .expect("oauth token exchange");
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body: Value = resp.json().await.expect("oauth json");
        body["access_token"]
            .as_str()
            .expect("access_token")
            .to_owned()
    }

    let temp = TempDir::new().expect("temporary directory");
    hermetic_providers::write_hermetic_settings(&temp.path().join("userdata"), json!({}));

    let config = ServerConfig::new(temp.path())
        .with_bind("127.0.0.1", 0)
        .with_desktop(DESKTOP_BOOTSTRAP)
        .expect("desktop config");
    let handle = ServerRuntime::start(config)
        .await
        .expect("production server starts");

    let client = reqwest::Client::new();
    let base = format!("http://{}", handle.local_addr());
    let admin_access = exchange(&client, &base, DESKTOP_BOOTSTRAP).await;

    let issue_scoped_socket = |scopes: Value, label: &'static str| {
        let client = client.clone();
        let base = base.clone();
        let admin_access = admin_access.clone();
        let addr = handle.local_addr();
        async move {
            let pairing: Value = client
                .post(format!("{base}/api/auth/pairing-token"))
                .bearer_auth(&admin_access)
                .json(&json!({ "label": label, "scopes": scopes }))
                .send()
                .await
                .expect("pairing")
                .json()
                .await
                .expect("pairing json");
            let scoped_access = exchange(
                &client,
                &base,
                pairing["credential"].as_str().expect("credential"),
            )
            .await;
            let ticket: Value = client
                .post(format!("{base}/api/auth/websocket-ticket"))
                .bearer_auth(&scoped_access)
                .send()
                .await
                .expect("ws ticket")
                .json()
                .await
                .expect("ws ticket json");
            let (socket, _) = connect_async(format!(
                "ws://{addr}/ws?wsTicket={}",
                ticket["ticket"].as_str().expect("ticket")
            ))
            .await
            .expect("scoped websocket");
            socket
        }
    };

    // 1. Under-scoped token (`terminal:operate`) is refused with EnvironmentAuthorizationError.
    let mut underscoped = Some(
        issue_scoped_socket(json!(["terminal:operate"]), "Under-scoped storage timeout").await,
    );
    let denied = request(
        underscoped.as_mut().unwrap(),
        "1",
        "diagnostics.reportStorageTimeout",
        json!({
            "reportId": "0123456789abcdef",
            "operation": "write",
            "store": "thread",
            "valueBytes": 4096,
            "elapsedMs": 10020,
            "visibilityState": "visible",
            "lateAnswer": "none",
        }),
    )
    .await;
    assert_error_tag(denied, "EnvironmentAuthorizationError");
    close_socket(&mut underscoped).await;

    // 2. Read-only `orchestration:read` token is accepted; invalid inputs are rejected.
    let mut conn1 =
        Some(issue_scoped_socket(json!(["orchestration:read"]), "Read-only client 1").await);
    let mut conn2 =
        Some(issue_scoped_socket(json!(["orchestration:read"]), "Read-only client 2").await);

    let mut invalid_conn =
        Some(issue_scoped_socket(json!(["orchestration:read"]), "Invalid payload probe").await);
    let invalid_cases = [
        json!({
            "reportId": "NOT-HEX-16-CHARS",
            "operation": "write",
            "store": "thread",
            "valueBytes": 100,
            "elapsedMs": 10000,
            "visibilityState": "visible",
            "lateAnswer": "none",
        }),
        json!({
            "reportId": "0123456789abcdef",
            "operation": "drop_table",
            "store": "thread",
            "valueBytes": 100,
            "elapsedMs": 10000,
            "visibilityState": "visible",
            "lateAnswer": "none",
        }),
        json!({
            "reportId": "0123456789abcdef",
            "operation": "write",
            "store": "thread",
            "valueBytes": 300_000_000,
            "elapsedMs": 10000,
            "visibilityState": "visible",
            "lateAnswer": "none",
        }),
        json!({
            "reportId": "0123456789abcdef",
            "operation": "write",
            "store": "thread",
            "valueBytes": 100,
            "elapsedMs": "CANARY_RAW_STRING_IN_NUMERIC",
            "visibilityState": "visible",
            "lateAnswer": "none",
        }),
        json!({
            "reportId": "0123456789abcdef",
            "operation": "write",
            "store": "thread",
            "valueBytes": 100,
            "elapsedMs": 10000,
            "visibilityState": "visible",
            "lateAnswer": "none",
            "extraSecret": "DO_NOT_LOG_SECRET",
        }),
    ];
    for (idx, payload) in invalid_cases.into_iter().enumerate() {
        let error_reply = request(
            invalid_conn.as_mut().unwrap(),
            &format!("{}", 100 + idx),
            "diagnostics.reportStorageTimeout",
            payload,
        )
        .await;
        assert_error_tag(error_reply.clone(), "RpcRequestInvalid");
        let serialized_error = format!("{error_reply:?}");
        assert!(
            !serialized_error.contains("CANARY_RAW_STRING_IN_NUMERIC")
                && !serialized_error.contains("extraSecret")
                && !serialized_error.contains("DO_NOT_LOG_SECRET"),
            "validation error must never echo raw input: {serialized_error}"
        );
    }
    close_socket(&mut invalid_conn).await;

    // 3. Per-connection 20/min limiter on conn1; 21st returns rateLimited=true and does not log;
    // conn2 keeps its own independent 20/min budget.
    let accepted_marker = "aabbccdd00112233";
    let dropped_marker = "ffeeddcc99887766";
    let conn2_marker = "1122334455667788";
    for idx in 0..20 {
        let report_id = if idx == 0 {
            accepted_marker.to_owned()
        } else {
            format!("00000000000000{idx:02x}")
        };
        let reply = success_value(
            request(
                conn1.as_mut().unwrap(),
                &format!("{}", 200 + idx),
                "diagnostics.reportStorageTimeout",
                json!({
                    "reportId": report_id,
                    "operation": "write",
                    "store": "thread",
                    "valueBytes": 49152,
                    "elapsedMs": 10050,
                    "visibilityState": "visible",
                    "lateAnswer": "abort",
                    "lateElapsedMs": 12050,
                }),
            )
            .await,
        );
        assert_eq!(reply, json!({ "accepted": true, "rateLimited": false }));
    }
    let limited = success_value(
        request(
            conn1.as_mut().unwrap(),
            "300",
            "diagnostics.reportStorageTimeout",
            json!({
                "reportId": dropped_marker,
                "operation": "write",
                "store": "thread",
                "valueBytes": 1024,
                "elapsedMs": 10010,
                "visibilityState": "visible",
                "lateAnswer": "none",
            }),
        )
        .await,
    );
    assert_eq!(limited, json!({ "accepted": false, "rateLimited": true }));

    let conn2_reply = success_value(
        request(
            conn2.as_mut().unwrap(),
            "400",
            "diagnostics.reportStorageTimeout",
            json!({
                "reportId": conn2_marker,
                "operation": "open",
                "store": "open",
                "valueBytes": null,
                "elapsedMs": 10015,
                "visibilityState": "hidden",
                "lateAnswer": "success",
                "lateElapsedMs": 13015,
            }),
        )
        .await,
    );
    assert_eq!(
        conn2_reply,
        json!({ "accepted": true, "rateLimited": false })
    );
    // Idempotent duplicate delivery on conn2 returns accepted=true without writing a second log line.
    let conn2_dup_reply = success_value(
        request(
            conn2.as_mut().unwrap(),
            "401",
            "diagnostics.reportStorageTimeout",
            json!({
                "reportId": conn2_marker,
                "operation": "open",
                "store": "open",
                "valueBytes": null,
                "elapsedMs": 10015,
                "visibilityState": "hidden",
                "lateAnswer": "success",
                "lateElapsedMs": 13015,
            }),
        )
        .await,
    );
    assert_eq!(
        conn2_dup_reply,
        json!({ "accepted": true, "rateLimited": false })
    );

    close_socket(&mut conn1).await;
    close_socket(&mut conn2).await;
    handle.shutdown();
    handle.join().await.expect("first server joins");

    // 4. Restart the server on the same data root with Profiler OFF, export the diagnostics bundle
    // ZIP, and verify the persisted server warning logs survived restart without sensitive extras.
    let restart_config = ServerConfig::new(temp.path())
        .with_bind("127.0.0.1", 0)
        .with_desktop(DESKTOP_BOOTSTRAP)
        .expect("restart config");
    let restarted = ServerRuntime::start(restart_config)
        .await
        .expect("restarted server starts");
    let restarted_base = format!("http://{}", restarted.local_addr());
    let restarted_admin_access = exchange(&client, &restarted_base, DESKTOP_BOOTSTRAP).await;
    let bundle_response = client
        .post(format!("{restarted_base}/api/diagnostics/logs.zip"))
        .bearer_auth(&restarted_admin_access)
        .json(&json!({ "frontendLog": "" }))
        .send()
        .await
        .expect("download bundle zip");
    assert_eq!(bundle_response.status(), reqwest::StatusCode::OK);
    let zip_bytes = bundle_response.bytes().await.expect("zip bytes");
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).expect("valid bundle zip");
    let mut combined_logs = String::new();
    let mut combined_all = String::new();
    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).expect("zip entry");
        let name = entry.name().expect("zip entry name").into_owned();
        let mut text = String::new();
        if entry.read_to_string(&mut text).is_ok() {
            combined_all.push_str(&text);
            if name.ends_with(".log") {
                combined_logs.push_str(&text);
            }
        }
    }
    assert!(
        combined_logs.contains(accepted_marker),
        "expected accepted reportId {accepted_marker} in exported bundle logs: {combined_logs}"
    );
    assert_eq!(
        combined_logs.matches(conn2_marker).count(),
        1,
        "expected idempotent duplicate delivery for {conn2_marker} to log exactly once: {combined_logs}"
    );
    assert!(
        combined_logs.contains("operation=\"write\"")
            && combined_logs.contains("store=\"thread\"")
            && combined_logs.contains("late_answer=\"abort\""),
        "expected structured storage timeout fields in bundle logs: {combined_logs}"
    );
    assert!(
        !combined_all.contains(dropped_marker),
        "rate-limited reportId {dropped_marker} must not appear in bundle"
    );
    assert!(
        !combined_all.contains("DO_NOT_LOG_SECRET")
            && !combined_all.contains("extraSecret")
            && !combined_all.contains("CANARY_RAW_STRING_IN_NUMERIC"),
        "rejected payload fields and values must never appear in any bundle entry (including server.trace.ndjson)"
    );

    restarted.shutdown();
    restarted.join().await.expect("restarted server joins");
}

/// In a process of its own: the profiler is process-wide, so turning it on here would race
/// with sibling servers starting and stopping in the same integration test binary.
#[tokio::test]
async fn storage_timeout_diagnostics_emits_allowlisted_profiler_event_when_profiler_enabled() {
    let Some(isolated) = reexec::in_own_process(
        "storage_timeout_diagnostics_emits_allowlisted_profiler_event_when_profiler_enabled",
    ) else {
        return;
    };
    let temp = TempDir::new().expect("temp dir");
    hermetic_providers::write_hermetic_settings(&temp.path().join("userdata"), json!({}));
    let config = ServerConfig::new(temp.path())
        .with_bind("127.0.0.1", 0)
        .with_unsafe_no_auth();
    let state_dir = config.state_dir();
    let handle = ServerRuntime::start(config)
        .await
        .expect("production server starts");
    let (socket, _) = connect_async(format!("ws://{}/ws", handle.local_addr()))
        .await
        .expect("WebSocket connects");
    let mut socket = Some(socket);

    // Enable the profiler and wait until it reports enabled=true.
    let updated = success_value(
        request(
            socket.as_mut().unwrap(),
            "1",
            "server.updateSettings",
            json!({ "patch": { "enableProfiler": true } }),
        )
        .await,
    );
    assert_eq!(updated["enableProfiler"], true);
    for _ in 0..100 {
        let status = success_value(
            request(
                socket.as_mut().unwrap(),
                "2",
                "server.getProfilerStatus",
                json!({}),
            )
            .await,
        );
        if status["enabled"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let profiler_report_id = "deafbeef12345678";
    let reply = success_value(
        request(
            socket.as_mut().unwrap(),
            "3",
            "diagnostics.reportStorageTimeout",
            json!({
                "reportId": profiler_report_id,
                "operation": "write",
                "store": "shell",
                "valueBytes": 2048,
                "elapsedMs": 10025,
                "visibilityState": "visible",
                "lateAnswer": "abort",
                "lateElapsedMs": 11025,
            }),
        )
        .await,
    );
    assert_eq!(reply, json!({ "accepted": true, "rateLimited": false }));

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");

    // Read persisted profiler events-*.ndjson and confirm the emitted client.storage_timeout event.
    let profiler_dir = bibcode_server::diagnostics::profiler::profiler_dir(&state_dir);
    let mut matched: Option<Value> = None;
    for entry in std::fs::read_dir(&profiler_dir).expect("profiler dir exists") {
        let path = entry.expect("dir entry").path();
        if !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("events-") && name.ends_with(".ndjson"))
        {
            continue;
        }
        let contents = std::fs::read_to_string(&path).expect("read events ndjson");
        for line in contents.lines() {
            if let Ok(event) = serde_json::from_str::<Value>(line)
                && event["kind"] == "client.storage_timeout"
                && event["reportId"] == profiler_report_id
            {
                matched = Some(event);
            }
        }
    }
    let event = matched.expect("expected persisted client.storage_timeout profiler event");
    let obj = event.as_object().expect("event json object");
    assert_eq!(obj["reportId"], profiler_report_id);
    assert_eq!(obj["operation"], "write");
    assert_eq!(obj["store"], "shell");
    assert_eq!(obj["valueBytes"], 2048);
    assert_eq!(obj["elapsedMs"], 10025);
    assert_eq!(obj["visibilityState"], "visible");
    assert_eq!(obj["lateAnswer"], "abort");
    assert_eq!(obj["lateElapsedMs"], 11025);
    for key in obj.keys() {
        assert!(
            matches!(
                key.as_str(),
                "v" | "bibcode"
                    | "seq"
                    | "sid"
                    | "eventId"
                    | "ts"
                    | "kind"
                    | "source"
                    | "reportId"
                    | "operation"
                    | "store"
                    | "valueBytes"
                    | "elapsedMs"
                    | "visibilityState"
                    | "lateAnswer"
                    | "lateElapsedMs"
            ),
            "unexpected field {key} in client.storage_timeout profiler event: {obj:?}"
        );
    }
    isolated.complete();
}

#[tokio::test]
async fn provider_usage_wire_carries_per_provider_usage_access_over_rpc() {
    let now = time::OffsetDateTime::UNIX_EPOCH;
    let usage = provider_usage::ProviderUsageService::with_usage_access_consent(
        Vec::new(),
        Arc::new(move || now),
        bibcode_server::server_settings::UsageAccessSettings {
            claude: bibcode_server::server_settings::ProviderUsageAccess::Ask,
            codex: bibcode_server::server_settings::ProviderUsageAccess::Deny,
            antigravity: bibcode_server::server_settings::ProviderUsageAccess::Ask,
        },
    );
    let temp = TempDir::new().expect("temporary directory");
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, fixture_services_with_usage(usage));
    let handle = ServerRuntime::start_with_registry(test_config(&temp), registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        let usage =
            success_value(request(socket, "1", "server.refreshProviderUsage", json!({})).await);
        assert_eq!(usage["providers"][0]["provider"], "claude");
        assert_eq!(usage["providers"][0]["status"], "unavailable");
        assert_eq!(usage["providers"][0]["usageAccess"], "ask");
        assert_eq!(usage["providers"][1]["provider"], "codex");
        assert_eq!(usage["providers"][1]["status"], "unavailable");
        assert_eq!(usage["providers"][1]["usageAccess"], "deny");
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn server_update_settings_revokes_in_flight_provider_usage_and_guards_reset_over_rpc() {
    let temp = TempDir::new().expect("temporary directory");
    let config = test_config(&temp);
    hermetic_providers::write_hermetic_settings(
        &config.state_dir(),
        json!({
            "usageAccess": {
                "claude": "allow",
                "codex": "allow"
            }
        }),
    );
    let control = bibcode_server::production::control::NativeServerControl::new(
        config.clone(),
        json!({ "policy": "test" }),
    )
    .await;

    let now = time::OffsetDateTime::now_utc();
    let claude_calls = Arc::new(AtomicUsize::new(0));
    let (claude_entered_tx, claude_entered_rx) = tokio::sync::oneshot::channel();
    let (claude_release_tx, claude_release_rx) = tokio::sync::oneshot::channel();
    let claude_entered_tx = Arc::new(std::sync::Mutex::new(Some(claude_entered_tx)));
    let claude_release_rx = Arc::new(std::sync::Mutex::new(Some(claude_release_rx)));

    let codex_calls = Arc::new(AtomicUsize::new(0));
    let (codex_entered_tx, codex_entered_rx) = tokio::sync::oneshot::channel();
    let (codex_release_tx, codex_release_rx) = tokio::sync::oneshot::channel();
    let codex_entered_tx = Arc::new(std::sync::Mutex::new(Some(codex_entered_tx)));
    let codex_release_rx = Arc::new(std::sync::Mutex::new(Some(codex_release_rx)));

    let usage = provider_usage::ProviderUsageService::with_usage_access_consent(
        vec![
            provider_usage::ProviderUsageFetcher {
                provider: provider_usage::ProviderUsageProvider::Claude,
                fetch: Arc::new({
                    let claude_calls = claude_calls.clone();
                    let claude_entered_tx = claude_entered_tx.clone();
                    let claude_release_rx = claude_release_rx.clone();
                    move || {
                        let call = claude_calls.fetch_add(1, Ordering::SeqCst);
                        let claude_entered_tx = claude_entered_tx.clone();
                        let claude_release_rx = claude_release_rx.clone();
                        Box::pin(async move {
                            if call > 0 {
                                let tx = claude_entered_tx.lock().expect("tx").take();
                                if let Some(tx) = tx {
                                    let _ = tx.send(());
                                }
                                let rx = claude_release_rx.lock().expect("rx").take();
                                if let Some(rx) = rx {
                                    let _ = rx.await;
                                }
                            }
                            Ok(provider_usage::ProviderUsageSnapshot {
                                provider: provider_usage::ProviderUsageProvider::Claude,
                                status: provider_usage::ProviderUsageStatus::Ok,
                                session: Some(provider_usage::ProviderUsageWindow {
                                    used_percent: if call == 0 { 20 } else { 88 },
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
                                metadata: BTreeMap::new(),
                                usage_access: None,
                            })
                        })
                    }
                }),
            },
            provider_usage::ProviderUsageFetcher {
                provider: provider_usage::ProviderUsageProvider::Codex,
                fetch: Arc::new({
                    let codex_calls = codex_calls.clone();
                    let codex_entered_tx = codex_entered_tx.clone();
                    let codex_release_rx = codex_release_rx.clone();
                    move || {
                        let call = codex_calls.fetch_add(1, Ordering::SeqCst);
                        let codex_entered_tx = codex_entered_tx.clone();
                        let codex_release_rx = codex_release_rx.clone();
                        Box::pin(async move {
                            if call > 0 {
                                let tx = codex_entered_tx.lock().expect("tx").take();
                                if let Some(tx) = tx {
                                    let _ = tx.send(());
                                }
                                let rx = codex_release_rx.lock().expect("rx").take();
                                if let Some(rx) = rx {
                                    let _ = rx.await;
                                }
                            }
                            Ok(provider_usage::ProviderUsageSnapshot {
                                provider: provider_usage::ProviderUsageProvider::Codex,
                                status: provider_usage::ProviderUsageStatus::Ok,
                                session: Some(provider_usage::ProviderUsageWindow {
                                    used_percent: if call == 0 { 10 } else { 55 },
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
                                metadata: BTreeMap::new(),
                                usage_access: None,
                            })
                        })
                    }
                }),
            },
        ],
        Arc::new(move || now),
        control.usage_access_settings().await,
    );
    control.attach_provider_usage(usage.clone()).await;

    let terminal = terminal::TerminalManager::new(
        Arc::new(terminal::PortablePtyBackend),
        terminal::TerminalManagerOptions {
            subprocess_poll_interval: Duration::from_millis(100),
            ..terminal::TerminalManagerOptions::default()
        },
    );
    let sampler = Arc::new(diagnostics::NativeProcessSampler::default());
    let resource_sampler = Arc::new(diagnostics::NativeResourceSampler::new(
        sampler.clone(),
        diagnostics::ProcessAttributionRegistry::new(),
        Arc::new(diagnostics::NotApplicableUiProcessObserver),
    ));
    let monitor = Arc::new(diagnostics::DiagnosticsMonitor::new(
        resource_sampler.clone(),
        Duration::from_secs(60),
    ));
    let relay = cloud::RelayClientService::new(
        || async {
            cloud::RelayClientStatus::Missing {
                version: "1.0.0".into(),
            }
        },
        |_report| async move {
            Ok(cloud::RelayClientStatus::Missing {
                version: "1.0.0".into(),
            })
        },
    );
    let services = ServerTerminalServices::new(
        terminal,
        sampler,
        resource_sampler,
        monitor,
        usage.clone(),
        relay,
        Arc::new(control),
    );
    let mut registry = RpcRegistry::empty();
    register_server_terminal_rpc(&mut registry, services);
    let handle = ServerRuntime::start_with_registry(config, registry)
        .await
        .expect("Rust server starts");
    let mut socket = Some(open_socket(handle.local_addr()).await);
    let mut second_socket = Some(open_socket(handle.local_addr()).await);

    let result = AssertUnwindSafe(async {
        let socket = socket.as_mut().expect("socket");
        let second_socket = second_socket.as_mut().expect("second socket");

        let initial =
            success_value(request(socket, "1", "server.refreshProviderUsage", json!({})).await);
        assert_eq!(initial["providers"][0]["status"], "ok");
        assert_eq!(initial["providers"][1]["status"], "ok");

        send_request(
            socket,
            "2",
            "server.refreshProviderUsage",
            json!({ "providers": ["claude", "codex"], "force": true }),
        )
        .await;
        claude_entered_rx.await.expect("claude entered");
        codex_entered_rx.await.expect("codex entered");

        let updated = success_value(
            request(
                second_socket,
                "3",
                "server.updateSettings",
                json!({ "patch": { "usageAccess": { "claude": "deny" } } }),
            )
            .await,
        );
        assert_eq!(
            updated["usageAccess"],
            json!({ "antigravity": "ask", "claude": "deny", "codex": "allow" })
        );

        let immediate =
            success_value(request(second_socket, "4", "server.getProviderUsage", json!({})).await);
        assert_eq!(immediate["providers"][0]["status"], "unavailable");
        assert_eq!(immediate["providers"][0]["usageAccess"], "deny");
        assert_eq!(immediate["providers"][0]["session"], Value::Null);
        assert_eq!(immediate["providers"][1]["usageAccess"], "allow");

        let _ = claude_release_tx.send(());
        let _ = codex_release_tx.send(());
        let in_flight_done = success_value(next_message(socket).await);
        assert_eq!(in_flight_done["providers"][0]["status"], "unavailable");
        assert_eq!(in_flight_done["providers"][0]["usageAccess"], "deny");
        assert_eq!(in_flight_done["providers"][1]["status"], "ok");
        assert_eq!(in_flight_done["providers"][1]["session"]["usedPercent"], 55);

        success_value(
            request(
                second_socket,
                "5",
                "server.updateSettings",
                json!({ "patch": { "usageAccess": { "codex": "deny" } } }),
            )
            .await,
        );
        let reset = request(
            second_socket,
            "6",
            "server.consumeCodexRateLimitReset",
            json!({ "requestId": "req-1" }),
        )
        .await;
        match reset {
            ServerMessage::Exit {
                exit: RpcExit::Failure { cause: ref items },
                ..
            } => {
                let [CauseItem::Fail { error }] = items.as_slice() else {
                    panic!("expected single failure cause, got {items:?}");
                };
                assert_eq!(error["_tag"], "ServerProviderUsageResetError");
                assert_eq!(error["code"], "usage_access_denied");
            }
            other => panic!("expected typed usage_access_denied error, got {other:?}"),
        }
    })
    .catch_unwind()
    .await;

    close_socket(&mut socket).await;
    close_socket(&mut second_socket).await;
    handle.shutdown();
    handle.join().await.expect("server joins");
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
