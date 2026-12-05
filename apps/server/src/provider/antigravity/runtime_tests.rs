//! Fixture-peer tests: the runtime talks to a scripted ACP agent over in-memory pipes. The
//! shapes follow `agy` 1.5.13 as measured on 2026-11-20, with placeholder ids, models and paths.

use super::*;
use crate::provider::antigravity::{AcpConnectionConfig, AcpJsonRpcConnection};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines, duplex};
use tokio::task::JoinHandle;
use tokio::time::{Duration, timeout};

const SESSION: &str = "session-a";
const SAVED: &str = "saved-session";
const CWD: &str = "/workspace/checkout";
const MARKER: &str = "SYNTHETIC-SECRET-7f3a";

struct Peer {
    requests: Lines<BufReader<DuplexStream>>,
    output: DuplexStream,
    stderr: DuplexStream,
}

impl Peer {
    async fn next(&mut self) -> Value {
        let line = timeout(Duration::from_secs(5), self.requests.next_line())
            .await
            .expect("the client wrote nothing in time")
            .expect("peer read")
            .expect("client stream open");
        serde_json::from_str(&line).expect("the client writes JSON")
    }

    async fn expect(&mut self, method: &str) -> Value {
        let message = self.next().await;
        assert_eq!(message["method"], method, "{message}");
        message
    }

    async fn send(&mut self, message: Value) {
        let mut line = message.to_string();
        line.push('\n');
        self.output
            .write_all(line.as_bytes())
            .await
            .expect("peer write");
    }

    async fn reply(&mut self, request: &Value, result: Value) {
        self.send(json!({ "jsonrpc": "2.0", "id": request["id"], "result": result }))
            .await;
    }

    async fn fail(&mut self, request: &Value, code: i64, message: &str) {
        self.send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": { "code": code, "message": message },
        }))
        .await;
    }

    async fn update(&mut self, session: &str, update: Value) {
        self.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": session, "update": update },
        }))
        .await;
    }

    async fn permission(&mut self, options: Value) {
        self.permission_as(json!("1"), SESSION, "edit", options)
            .await;
    }

    async fn permission_as(&mut self, id: Value, session: &str, kind: &str, options: Value) {
        self.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/request_permission",
            "params": {
                "sessionId": session,
                "toolCall": {
                    "toolCallId": "call-1",
                    "status": "pending",
                    "kind": kind,
                    "title": "File notes.txt",
                    "_meta": { "marker": MARKER },
                },
                "options": options,
            },
        }))
        .await;
    }

    async fn silent(&mut self) -> bool {
        timeout(Duration::from_millis(200), self.requests.next_line())
            .await
            .is_err()
    }
}

fn allow_or_deny() -> Value {
    json!([
        { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
        { "optionId": "deny", "name": "Deny", "kind": "reject_once" },
    ])
}

fn options(runtime_mode: &str) -> AntigravitySessionOptions {
    AntigravitySessionOptions {
        thread_id: "thread-a".to_owned(),
        cwd: CWD.to_owned(),
        runtime_mode: runtime_mode.to_owned(),
        interaction_mode: "default".to_owned(),
        model: None,
        resume_session_id: None,
        cancel_grace: Duration::from_secs(5),
        control_timeout: Duration::from_secs(3),
        initial_options: Vec::new(),
        code_review: false,
        mcp_servers: Vec::new(),
    }
}

fn connect(options: AntigravitySessionOptions) -> (AntigravitySessionRuntime, Peer) {
    let (stdout, output) = duplex(1 << 16);
    let (requests, stdin) = duplex(1 << 16);
    let (stderr_reader, stderr) = duplex(4096);
    let (connection, incoming) =
        AcpJsonRpcConnection::spawn(stdout, stdin, stderr_reader, AcpConnectionConfig::default());
    (
        AntigravitySessionRuntime::new(options, connection, incoming),
        Peer {
            requests: BufReader::new(requests).lines(),
            output,
            stderr,
        },
    )
}

fn spawn_start(
    runtime: &AntigravitySessionRuntime,
) -> JoinHandle<Result<String, AntigravityRuntimeError>> {
    let runtime = runtime.clone();
    tokio::spawn(async move { runtime.start().await })
}

/// A start that ends in time; a hang fails the test instead of stalling the run.
async fn finish(
    start: JoinHandle<Result<String, AntigravityRuntimeError>>,
) -> Result<String, AntigravityRuntimeError> {
    timeout(Duration::from_secs(5), start)
        .await
        .expect("start ended in time")
        .expect("start task")
}

fn initialize_result(version: &str, protocol: u64, capabilities: Value) -> Value {
    json!({
        "protocolVersion": protocol,
        "agentCapabilities": capabilities,
        "agentInfo": { "name": "Antigravity ACP Server", "version": version },
        "authMethods": [{ "id": "oauth-personal", "name": "Log in" }],
    })
}

fn all_capabilities() -> Value {
    json!({
        "loadSession": true,
        "load_session": true,
        "sessionCapabilities": { "resume": {}, "close": {}, "load": {}, "list": {} },
        "session_capabilities": { "resume": {}, "close": {}, "load": {}, "list": {} },
        "_meta": { "antigravity": { "tier": MARKER } },
    })
}

fn config_options(model: &str, levels: &[&str], level: &str, mode: &str, modes: &[&str]) -> Value {
    json!([
        {
            "id": "model", "name": "Model", "category": "model", "type": "select",
            "currentValue": model,
            "options": [
                { "value": "test-model-a", "name": "Test Model A" },
                { "value": "test-model-b", "name": "Test Model B" },
            ],
        },
        {
            "id": "thought_level", "name": "Thinking Level", "category": "thought_level",
            "type": "select", "currentValue": level,
            "options": levels.iter().map(|level| json!({ "value": level, "name": level })).collect::<Vec<_>>(),
        },
        {
            "id": "mode", "name": "Mode", "category": "mode", "type": "select",
            "currentValue": mode,
            "options": modes.iter().map(|mode| json!({ "value": mode, "name": mode })).collect::<Vec<_>>(),
        },
    ])
}

const ALL_MODES: &[&str] = &["default", "accept-edits", "auto", "plan"];

fn standard_options(mode: &str) -> Value {
    config_options(
        "test-model-a",
        &["low", "medium", "high"],
        "high",
        mode,
        ALL_MODES,
    )
}

fn session_result(session: &str, config: Value) -> Value {
    json!({
        "sessionId": session,
        "models": {
            "availableModels": [{ "modelId": "test-model-a-high", "name": "Test Model A (High)" }],
            "currentModelId": "test-model-a-high",
        },
        "modes": { "currentModeId": "default", "availableModes": [{ "id": "default" }] },
        "configOptions": config,
        "_meta": { "antigravity": { "tier": { "name": MARKER } } },
    })
}

async fn answer_mode(peer: &mut Peer, expected: &str) {
    let request = peer.expect("session/set_config_option").await;
    assert_eq!(request["params"]["sessionId"], SESSION);
    assert_eq!(request["params"]["configId"], "mode");
    assert_eq!(request["params"]["value"], expected);
    peer.reply(
        &request,
        json!({ "configOptions": standard_options(expected) }),
    )
    .await;
}

/// A started runtime whose peer advertised every capability and acknowledged `mode`.
async fn started_with(
    options: AntigravitySessionOptions,
    mode: &str,
) -> (AntigravitySessionRuntime, Peer) {
    let (runtime, mut peer) = connect(options);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, mode).await;
    assert_eq!(finish(start).await.expect("start"), SESSION);
    (runtime, peer)
}

async fn started(runtime_mode: &str, mode: &str) -> (AntigravitySessionRuntime, Peer) {
    started_with(options(runtime_mode), mode).await
}

async fn next_event(runtime: &AntigravitySessionRuntime) -> AntigravityRuntimeEvent {
    timeout(Duration::from_secs(5), runtime.next_event())
        .await
        .expect("an event in time")
        .expect("event stream open")
}

/// Events up to and including the first of type `last`, without the session lifecycle ones.
async fn events_until(runtime: &AntigravitySessionRuntime, last: &str) -> Vec<(String, Value)> {
    let mut events = Vec::new();
    loop {
        let event = next_event(runtime).await;
        if matches!(
            event.event_type.as_str(),
            "session.started" | "thread.started"
        ) {
            continue;
        }
        let done = event.event_type == last;
        events.push((event.event_type, event.payload));
        if done {
            return events;
        }
    }
}

fn types(events: &[(String, Value)]) -> Vec<&str> {
    events.iter().map(|(kind, _)| kind.as_str()).collect()
}

async fn begin_turn(
    runtime: &AntigravitySessionRuntime,
    peer: &mut Peer,
) -> (AntigravityPromptReceipt, Value) {
    let receipt = runtime
        .send_turn_with_receipt(Some("hello"), Vec::new())
        .await
        .expect("prompt written");
    let prompt = peer.expect("session/prompt").await;
    assert_eq!(prompt["params"]["sessionId"], SESSION);
    (receipt, prompt)
}

async fn opened_request_id(runtime: &AntigravitySessionRuntime) -> String {
    loop {
        let event = next_event(runtime).await;
        if event.event_type == "request.opened" {
            return event.request_id.expect("an opened request has an id");
        }
    }
}

#[tokio::test]
async fn the_handshake_speaks_protocol_one_and_never_authenticates() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    assert_eq!(initialize["params"]["protocolVersion"], 1);
    assert_eq!(
        initialize["params"]["clientCapabilities"]["terminal"],
        false
    );
    assert_eq!(
        initialize["params"]["clientCapabilities"]["elicitation"],
        json!({ "form": {} })
    );
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    // The next request opens the session: no `authenticate` in between.
    let new = peer.expect("session/new").await;
    assert_eq!(
        new["params"],
        json!({ "cwd": CWD, "mcpServers": [] }),
        "a new session carries the checkout and no MCP servers"
    );
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    assert_eq!(finish(start).await.unwrap(), SESSION);
    assert!(peer.silent().await);
}

/// A slow start is never given up here: the launch shows a notice and only a stop ends it. A
/// start whose answers come late completes normally.
#[tokio::test]
async fn a_slow_peer_keeps_the_start_waiting_until_it_answers() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !start.is_finished(),
        "an unanswered initialize keeps waiting"
    );
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !start.is_finished(),
        "an unanswered session/new keeps waiting"
    );
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    assert_eq!(finish(start).await.unwrap(), SESSION);
}

#[tokio::test]
async fn another_protocol_version_is_refused_before_a_session_opens() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 2, all_capabilities()),
    )
    .await;
    let error = finish(start).await.expect_err("protocol 2 is refused");
    assert!(
        matches!(error, AntigravityRuntimeError::UnsupportedVersion { .. }),
        "{error:?}"
    );
    assert!(error.to_string().contains("1.5.4"), "{error}");
    assert!(
        peer.silent().await,
        "no session opens on a refused handshake"
    );
}

#[tokio::test]
async fn the_cli_version_from_initialize_gates_the_chat_at_1_5_4() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.3", 1, all_capabilities()),
    )
    .await;
    let error = finish(start).await.expect_err("1.5.3 is refused");
    let message = error.to_string();
    assert!(
        message.contains("1.5.4")
            && message.contains("1.5.3")
            && message.contains("agy update")
            && message.contains("Antigravity Terminal still works"),
        "{message}"
    );
    assert!(peer.silent().await);

    // A version that cannot be established is refused too, naming the minimum.
    for version in [Some("unknown"), None] {
        let (runtime, mut peer) = connect(options("full-access"));
        let start = spawn_start(&runtime);
        let initialize = peer.expect("initialize").await;
        let mut result = initialize_result("1.5.13", 1, all_capabilities());
        match version {
            Some(version) => result["agentInfo"]["version"] = json!(version),
            None => {
                result["agentInfo"]
                    .as_object_mut()
                    .unwrap()
                    .remove("version");
            }
        }
        peer.reply(&initialize, result).await;
        let error = finish(start)
            .await
            .expect_err("an unverified version is refused");
        assert!(
            matches!(
                error,
                AntigravityRuntimeError::UnsupportedVersion { version: None }
            ),
            "{error:?}"
        );
        assert!(error.to_string().contains("1.5.4"), "{error}");
        assert!(peer.silent().await, "{version:?} opens no session");
    }

    for version in ["1.5.4", "1.6.0-preview"] {
        let (runtime, mut peer) = connect(options("full-access"));
        let _start = spawn_start(&runtime);
        let initialize = peer.expect("initialize").await;
        peer.reply(
            &initialize,
            initialize_result(version, 1, all_capabilities()),
        )
        .await;
        peer.expect("session/new").await;
    }
}

#[tokio::test]
async fn a_cli_without_a_working_acp_gets_the_version_message() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.fail(&initialize, -32601, "Method not found: initialize")
        .await;
    let error = finish(start).await.expect_err("no acp");
    assert!(
        matches!(
            error,
            AntigravityRuntimeError::UnsupportedVersion { version: None }
        ),
        "{error:?}"
    );

    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    peer.expect("initialize").await;
    drop(peer);
    let error = finish(start).await.expect_err("the child exited");
    assert!(
        matches!(
            error,
            AntigravityRuntimeError::UnsupportedVersion { version: None }
        ),
        "{error:?}"
    );
}

#[tokio::test]
async fn a_signed_out_cli_gets_the_sign_in_steps_and_other_server_errors_pass_through() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.fail(&new, -32000, "Authentication required").await;
    let error = finish(start).await.expect_err("signed out");
    assert!(
        matches!(error, AntigravityRuntimeError::SignInRequired),
        "{error:?}"
    );
    assert!(error.to_string().contains("agy acp --login"), "{error}");

    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.fail(&new, -32000, "Quota exhausted").await;
    let error = finish(start).await.expect_err("a server error");
    assert!(
        matches!(error, AntigravityRuntimeError::Protocol(_)),
        "{error:?}"
    );
}

#[tokio::test]
async fn resume_reopens_the_saved_session_and_reapplies_model_thinking_level_and_mode() {
    let mut options = options("approval-required");
    options.resume_session_id = Some(SAVED.to_owned());
    options.model = Some("test-model-b".to_owned());
    let (runtime, mut peer) = connect(options);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let resume = peer.expect("session/resume").await;
    assert_eq!(
        resume["params"],
        json!({ "sessionId": SAVED, "cwd": CWD, "mcpServers": [] })
    );
    // Measured: a resumed session is back at the CLI's default model and thinking level.
    peer.reply(&resume, session_result(SAVED, standard_options("default")))
        .await;
    let model = peer.expect("session/set_config_option").await;
    assert_eq!(
        model["params"],
        json!({ "sessionId": SAVED, "configId": "model", "value": "test-model-b" })
    );
    // The thinking levels depend on the model: this one offers `max` and no `medium`.
    let levels_of_b = config_options("test-model-b", &["low", "max"], "low", "default", ALL_MODES);
    peer.reply(&model, json!({ "configOptions": levels_of_b.clone() }))
        .await;
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(mode["params"]["configId"], "mode");
    assert_eq!(mode["params"]["value"], "default");
    peer.reply(&mode, json!({ "configOptions": levels_of_b.clone() }))
        .await;
    assert_eq!(finish(start).await.unwrap(), SAVED);

    let refused = runtime
        .set_options(vec![json!({ "id": "reasoning", "value": "medium" })])
        .await
        .expect_err("model B does not offer medium");
    assert!(
        refused.refused_option().is_some(),
        "an unadvertised level is a permanent refusal: {refused:?}"
    );
    assert!(peer.silent().await, "a refused level writes nothing");

    let set = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .set_options(vec![json!({ "id": "reasoning", "value": "max" })])
                .await
        }
    });
    let level = peer.expect("session/set_config_option").await;
    assert_eq!(
        level["params"],
        json!({ "sessionId": SAVED, "configId": "thought_level", "value": "max" })
    );
    peer.reply(&level, json!({ "configOptions": levels_of_b }))
        .await;
    set.await.unwrap().expect("level applied");
}

#[tokio::test]
async fn load_replays_are_dropped_and_so_are_updates_for_another_session() {
    let mut options = options("full-access");
    options.resume_session_id = Some(SESSION.to_owned());
    let (runtime, mut peer) = connect(options);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, json!({ "loadSession": true })),
    )
    .await;
    let load = peer.expect("session/load").await;
    assert_eq!(
        load["params"],
        json!({ "sessionId": SESSION, "cwd": CWD, "mcpServers": [] })
    );
    peer.update(
        SESSION,
        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "replayed" } }),
    )
    .await;
    peer.reply(&load, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    assert_eq!(finish(start).await.unwrap(), SESSION);

    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    peer.update(
        "other-session",
        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "stale" } }),
    )
    .await;
    peer.update(
        SESSION,
        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "live" } }),
    )
    .await;
    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    let deltas = events
        .iter()
        .filter(|(kind, _)| kind == "content.delta")
        .map(|(_, payload)| payload["delta"].as_str().unwrap_or_default())
        .collect::<Vec<_>>();
    assert_eq!(deltas, ["live"]);
}

#[tokio::test]
async fn without_resume_or_load_a_saved_session_starts_a_new_one() {
    let mut options = options("full-access");
    options.resume_session_id = Some(SAVED.to_owned());
    let (runtime, mut peer) = connect(options);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(&initialize, initialize_result("1.5.13", 1, json!({})))
        .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    assert_eq!(finish(start).await.unwrap(), SESSION);
}

#[tokio::test]
async fn only_a_missing_session_answer_starts_a_new_session() {
    let mut resuming = options("full-access");
    resuming.resume_session_id = Some(SAVED.to_owned());

    let (runtime, mut peer) = connect(resuming.clone());
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let resume = peer.expect("session/resume").await;
    peer.fail(
        &resume,
        -32603,
        "Failed to read session saved-session; retry, or load it with session/load",
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    assert_eq!(finish(start).await.unwrap(), SESSION);

    for (code, message) in [
        (-32603, "Internal error"),
        (-32000, "Authentication required"),
    ] {
        let (runtime, mut peer) = connect(resuming.clone());
        let start = spawn_start(&runtime);
        let initialize = peer.expect("initialize").await;
        peer.reply(
            &initialize,
            initialize_result("1.5.13", 1, all_capabilities()),
        )
        .await;
        let resume = peer.expect("session/resume").await;
        peer.fail(&resume, code, message).await;
        assert!(finish(start).await.is_err(), "{message} keeps the saved id");
        assert!(peer.silent().await, "{message} opens no new session");
    }
}

#[tokio::test]
async fn approval_required_refuses_to_start_without_an_acknowledged_default_mode() {
    // `default` is not advertised: no write is tried.
    let (runtime, mut peer) = connect(options("approval-required"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    let without_default = config_options(
        "test-model-a",
        &["low"],
        "low",
        "auto",
        &["accept-edits", "auto", "plan"],
    );
    peer.reply(&new, session_result(SESSION, without_default))
        .await;
    let error = finish(start).await.expect_err("no default mode");
    assert!(
        matches!(error, AntigravityRuntimeError::ModeUnavailable { .. }),
        "{error:?}"
    );
    assert!(peer.silent().await);

    // `default` is rejected, or acknowledged as another mode.
    for acknowledgement in [None, Some("auto")] {
        let (runtime, mut peer) = connect(options("approval-required"));
        let start = spawn_start(&runtime);
        let initialize = peer.expect("initialize").await;
        peer.reply(
            &initialize,
            initialize_result("1.5.13", 1, all_capabilities()),
        )
        .await;
        let new = peer.expect("session/new").await;
        peer.reply(&new, session_result(SESSION, standard_options("auto")))
            .await;
        let mode = peer.expect("session/set_config_option").await;
        match acknowledgement {
            None => peer.fail(&mode, -32602, "Unknown mode: default").await,
            Some(other) => {
                peer.reply(&mode, json!({ "configOptions": standard_options(other) }))
                    .await;
            }
        }
        let error = finish(start).await.expect_err("unacknowledged default");
        assert!(
            matches!(error, AntigravityRuntimeError::ModeUnavailable { .. }),
            "{error:?}"
        );
        assert!(peer.silent().await, "no prompt follows a refused start");
    }
}

#[tokio::test]
async fn modes_follow_the_runtime_and_interaction_mode() {
    started("full-access", "auto").await;
    started("auto-accept-edits", "accept-edits").await;
    started("approval-required", "default").await;
    let mut planning = options("approval-required");
    planning.interaction_mode = "plan".to_owned();
    started_with(planning, "plan").await;
}

#[tokio::test]
async fn without_a_model_config_option_the_suffixed_model_id_goes_to_set_model() {
    let mut options = options("full-access");
    options.model = Some("test-model-a-high".to_owned());
    let (runtime, mut peer) = connect(options);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    let only_modes = json!([standard_options("default")[2].clone()]);
    peer.reply(&new, session_result(SESSION, only_modes)).await;
    let model = peer.expect("session/set_model").await;
    assert_eq!(
        model["params"],
        json!({ "sessionId": SESSION, "modelId": "test-model-a-high" })
    );
    peer.reply(&model, json!({})).await;
    answer_mode(&mut peer, "auto").await;
    assert_eq!(finish(start).await.unwrap(), SESSION);
}

#[tokio::test]
async fn a_scripted_turn_projects_text_tool_activity_and_one_approval() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    let tool = |status: &str| {
        json!({
            "sessionUpdate": if status == "in_progress" { "tool_call" } else { "tool_call_update" },
            "toolCallId": "call-1",
            "status": status,
            "kind": "edit",
            "title": "File notes.txt",
            "locations": [{ "path": "/workspace/checkout/notes.txt" }],
            "rawInput": { "Path": "/workspace/checkout/notes.txt" },
            "name": "write_file",
            "args": { "Content": MARKER },
            "_meta": { "marker": MARKER },
        })
    };
    peer.update(SESSION, tool("in_progress")).await;
    peer.update(SESSION, tool("pending")).await;
    peer.permission(allow_or_deny()).await;
    let mut events = events_until(&runtime, "request.opened").await;
    assert_eq!(
        events.last().unwrap().1["requestType"],
        "file_change_approval"
    );
    assert_eq!(events.last().unwrap().1["detail"], "File notes.txt");
    let request_id = runtime
        .pending_request_ids()
        .await
        .pop()
        .expect("one pending approval");
    runtime
        .respond_to_request(&request_id, "accept")
        .await
        .expect("answer forwarded");
    let answer = peer.next().await;
    assert_eq!(
        answer["id"],
        json!("1"),
        "the string id comes back as a string"
    );
    assert_eq!(
        answer["result"],
        json!({ "outcome": { "outcome": "selected", "optionId": "allow" } })
    );
    peer.update(SESSION, tool("completed")).await;
    peer.update(
        SESSION,
        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "done" } }),
    )
    .await;
    peer.update(
        SESSION,
        json!({ "sessionUpdate": "usage_update", "used": 1, "size": 2 }),
    )
    .await;
    peer.reply(
        &prompt,
        json!({ "stopReason": "end_turn", "usage": { "totalTokens": 3 } }),
    )
    .await;
    events.extend(events_until(&runtime, "turn.completed").await);
    assert_eq!(
        types(&events),
        [
            "turn.started",
            "item.updated",
            "item.updated",
            "request.opened",
            "request.resolved",
            "item.completed",
            "content.delta",
            "thread.token-usage.updated",
            "turn.completed",
        ]
    );
    assert_eq!(
        events[7].1,
        json!({ "usage": { "usedTokens": 1, "maxTokens": 2 } }),
        "usage_update feeds the context window meter"
    );
    assert_eq!(
        events[4].1["requestType"], "file_change_approval",
        "the resolved event names the kind the opened one did"
    );
    assert_eq!(events[1].1["itemType"], "file_change");
    assert_eq!(events[1].1["itemId"], "call-1");
    assert_eq!(events[1].1["detail"], "File notes.txt");
    assert_eq!(events[5].1["status"], "completed");
    assert_eq!(events[6].1["delta"], "done");
    assert_eq!(events[8].1["state"], "completed");
    for (_, payload) in &events {
        assert!(!payload.to_string().contains(MARKER), "{payload}");
    }
    timeout(Duration::from_secs(2), receipt.completion())
        .await
        .unwrap()
        .expect("accepted");
}

/// Full access is the CLI's own `auto` mode, which asks nothing (measured): BiBCode writes no
/// permission reply without the user's decision in any mode, whatever the options offered.
#[tokio::test]
async fn no_mode_writes_a_permission_reply_without_the_users_decision() {
    let mut planning = options("full-access");
    planning.interaction_mode = "plan".to_owned();
    let every_option = json!([
        { "optionId": "always", "kind": "allow_always" },
        { "optionId": "once", "kind": "allow_once" },
        { "optionId": "deny", "kind": "reject_once" },
    ]);
    for (options, mode) in [
        (options("full-access"), "auto"),
        (options("auto-accept-edits"), "accept-edits"),
        (options("approval-required"), "default"),
        (planning, "plan"),
    ] {
        let (runtime, mut peer) = started_with(options, mode).await;
        let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
        peer.permission(every_option.clone()).await;
        let request_id = opened_request_id(&runtime).await;
        assert!(
            peer.silent().await,
            "{mode}: nothing until the user answers"
        );
        runtime
            .respond_to_request(&request_id, "accept")
            .await
            .expect("the user's answer");
        let answer = peer.next().await;
        assert_eq!(answer["id"], json!("1"));
        assert_eq!(answer["result"]["outcome"]["optionId"], "once", "{mode}");
    }
}

#[tokio::test]
async fn a_switch_to_approval_required_rewrites_the_mode_before_the_next_prompt() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let switch = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("approval-required").await }
    });
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(mode["params"]["value"], "default");
    peer.fail(&mode, -32603, "Internal error").await;
    assert!(switch.await.unwrap().is_err());

    // The CLI may still run in `auto`, so the next prompt first writes the mode again, and is
    // refused if that fails too.
    let send = || {
        let runtime = runtime.clone();
        tokio::spawn(async move {
            runtime
                .send_turn_with_receipt(Some("hello"), Vec::new())
                .await
        })
    };
    let refused = send();
    let retry = peer.expect("session/set_config_option").await;
    assert_eq!(retry["params"]["value"], "default");
    peer.fail(&retry, -32603, "Internal error").await;
    assert!(refused.await.unwrap().is_err());
    assert!(
        peer.silent().await,
        "no prompt while the mode is unconfirmed"
    );

    let accepted = send();
    let retry = peer.expect("session/set_config_option").await;
    assert_eq!(retry["params"]["value"], "default");
    peer.reply(
        &retry,
        json!({ "configOptions": standard_options("default") }),
    )
    .await;
    let _receipt = accepted
        .await
        .unwrap()
        .expect("prompt written once confirmed");
    peer.expect("session/prompt").await;
    peer.permission(allow_or_deny()).await;
    opened_request_id(&runtime).await;
    assert!(peer.silent().await, "no auto answer after the switch");
}

#[tokio::test]
async fn cancel_answers_pending_approvals_and_drops_a_later_answer() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission(allow_or_deny()).await;
    let request_id = opened_request_id(&runtime).await;
    runtime.interrupt_turn(None).await.expect("cancel sent");
    let answer = peer.next().await;
    assert_eq!(answer["id"], json!("1"));
    assert_eq!(
        answer["result"],
        json!({ "outcome": { "outcome": "cancelled" } })
    );
    let cancel = peer.expect("session/cancel").await;
    assert_eq!(cancel["params"]["sessionId"], SESSION);
    assert!(cancel.get("id").is_none(), "cancel is a notification");
    let stale = runtime
        .respond_to_request(&request_id, "accept")
        .await
        .expect_err("the approval was dropped on cancel");
    assert!(
        matches!(
            stale,
            AntigravityRuntimeError::PendingRequestNotFound { .. }
        ),
        "{stale:?}"
    );
    assert!(peer.silent().await, "a stale answer writes nothing");
    // Measured: the CLI ends the prompt with `cancelled` at once.
    peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
}

#[tokio::test]
async fn an_unanswered_cancel_ends_the_turn_and_abandons_the_process() {
    let mut options = options("full-access");
    options.cancel_grace = Duration::from_millis(50);
    let (runtime, mut peer) = started_with(options, "auto").await;
    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    runtime.interrupt_turn(None).await.expect("cancel sent");
    peer.expect("session/cancel").await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
    timeout(Duration::from_secs(2), runtime.abandoned())
        .await
        .expect("the driver is told to stop the process");
    // A late answer does not complete the turn twice.
    peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
        .await;
    assert!(
        timeout(Duration::from_millis(200), runtime.next_event())
            .await
            .is_err()
    );
}

/// Updates a cancelled turn still sends after it ended, answered or abandoned, are dropped:
/// they never reach the thread as turnless output.
#[tokio::test]
async fn a_cancelled_turns_updates_after_its_end_are_dropped() {
    for answered in [true, false] {
        let mut options = options("full-access");
        options.cancel_grace = Duration::from_millis(50);
        let (runtime, mut peer) = started_with(options, "auto").await;
        let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
        runtime.interrupt_turn(None).await.expect("cancel sent");
        peer.expect("session/cancel").await;
        if answered {
            peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
                .await;
        }
        events_until(&runtime, "turn.completed").await;
        peer.update(
            SESSION,
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "late" } }),
        )
        .await;
        peer.update(
            SESSION,
            json!({ "sessionUpdate": "plan", "entries": [{ "content": "late", "status": "pending" }] }),
        )
        .await;
        assert!(
            timeout(Duration::from_millis(300), runtime.next_event())
                .await
                .is_err(),
            "answered: {answered}"
        );
    }
}

#[tokio::test]
async fn an_answered_cancel_does_not_abandon_the_process() {
    let mut options = options("full-access");
    options.cancel_grace = Duration::from_millis(100);
    let (runtime, mut peer) = started_with(options, "auto").await;
    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    runtime.interrupt_turn(None).await.expect("cancel sent");
    peer.expect("session/cancel").await;
    peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
        .await;
    events_until(&runtime, "turn.completed").await;
    assert!(
        timeout(Duration::from_millis(300), runtime.abandoned())
            .await
            .is_err()
    );
}

/// A late stop for a finished turn leaves the running turn alone: no `session/cancel`, and the
/// turn completes normally even past the cancel grace period.
#[tokio::test]
async fn a_late_stop_for_a_finished_turn_leaves_the_running_turn_alone() {
    let mut options = options("full-access");
    options.cancel_grace = Duration::from_millis(50);
    let (runtime, mut peer) = started_with(options, "auto").await;
    let (first, prompt) = begin_turn(&runtime, &mut peer).await;
    let finished = first.turn_id.clone();
    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    events_until(&runtime, "turn.completed").await;
    first.completion().await.expect("the first turn finishes");

    let (second, prompt) = begin_turn(&runtime, &mut peer).await;
    assert_ne!(second.turn_id, finished);
    runtime
        .interrupt_turn(Some(&finished))
        .await
        .expect("a stale stop is no error");
    assert!(peer.silent().await, "no session/cancel for a finished turn");
    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(events.last().unwrap().1["state"], "completed");
    second
        .completion()
        .await
        .expect("the running turn finishes");
    assert!(
        timeout(Duration::from_millis(200), runtime.abandoned())
            .await
            .is_err(),
        "no stop timer was armed"
    );
}

/// A stop that names the running turn still stops it.
#[tokio::test]
async fn a_stop_naming_the_active_turn_stops_it() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    runtime
        .interrupt_turn(Some(&receipt.turn_id))
        .await
        .expect("cancel sent");
    let cancel = peer.expect("session/cancel").await;
    assert_eq!(cancel["params"]["sessionId"], SESSION);
    peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
}

#[tokio::test]
async fn an_empty_end_turn_completes_with_no_reply() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(types(&events), ["turn.started", "turn.completed"]);
    assert_eq!(events[1].1["state"], "completed");
    receipt.completion().await.expect("accepted");
}

#[tokio::test]
async fn secret_markers_stay_out_of_logs() {
    let Some(child) = crate::test_support::in_own_process(
        "provider::antigravity::runtime::tests::secret_markers_stay_out_of_logs",
    ) else {
        return;
    };
    let log = CapturedLog::default();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .with_writer({
                let log = log.clone();
                move || log.clone()
            })
            .finish(),
    );
    let mut options = options("full-access");
    options.cancel_grace = Duration::from_millis(50);
    let (runtime, mut peer) = started_with(options, "auto").await;
    peer.stderr
        .write_all(format!("stderr {MARKER}\n").as_bytes())
        .await
        .unwrap();
    peer.send(
        json!({ "jsonrpc": "2.0", "method": format!("x/{MARKER}"), "params": { "text": MARKER } }),
    )
    .await;
    peer.send(
        json!({ "jsonrpc": "2.0", "id": 9, "method": format!("x/ask-{MARKER}"), "params": { "text": MARKER } }),
    )
    .await;
    assert_eq!(peer.next().await["error"]["code"], -32601);
    let set = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .set_options(vec![json!({ "id": "reasoning", "value": MARKER })])
                .await
        }
    });
    assert!(set.await.unwrap().is_err());
    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    peer.update(
        SESSION,
        json!({ "sessionUpdate": MARKER, "title": MARKER, "_meta": { "x": MARKER } }),
    )
    .await;
    peer.fail(&prompt, -32603, &format!("provider failed {MARKER}"))
        .await;
    events_until(&runtime, "turn.completed").await;
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    runtime.interrupt_turn(None).await.unwrap();
    runtime.abandoned().await;
    tracing::info!("the capture saw the run");

    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains("the capture saw the run"), "{log}");
    assert!(log.contains("antigravity"), "the runtime logged: {log}");
    assert!(!log.contains(MARKER), "a marker reached the log:\n{log}");
    child.complete();
}

#[derive(Clone, Default)]
struct CapturedLog(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[test]
fn versions_parse_from_the_first_three_part_number() {
    assert_eq!(parse_version("1.5.13"), Some((1, 5, 13)));
    assert_eq!(parse_version("v1.5.4-beta"), Some((1, 5, 4)));
    assert_eq!(parse_version("1.5"), None);
    assert_eq!(parse_version(""), None);
}

async fn expect_refused_permission(peer: &mut Peer, id: Value) {
    let answer = peer.next().await;
    assert_eq!(answer["id"], id, "{answer}");
    assert_eq!(
        answer["result"],
        json!({ "outcome": { "outcome": "cancelled" } }),
        "BiBCode refuses instead of approving: {answer}"
    );
}

async fn spawn_send(
    runtime: &AntigravitySessionRuntime,
) -> JoinHandle<Result<AntigravityPromptReceipt, AntigravityRuntimeError>> {
    let runtime = runtime.clone();
    tokio::spawn(async move {
        runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
    })
}

#[tokio::test]
async fn requests_outside_an_active_turn_of_the_open_session_are_refused() {
    // During the open, before the session is accepted.
    let mut resuming = options("full-access");
    resuming.resume_session_id = Some(SESSION.to_owned());
    let (runtime, mut peer) = connect(resuming);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let resume = peer.expect("session/resume").await;
    peer.permission(allow_or_deny()).await;
    expect_refused_permission(&mut peer, json!("1")).await;
    peer.reply(
        &resume,
        session_result(SESSION, standard_options("default")),
    )
    .await;
    answer_mode(&mut peer, "auto").await;
    finish(start).await.expect("start");

    // Between turns.
    peer.permission(allow_or_deny()).await;
    expect_refused_permission(&mut peer, json!("1")).await;

    // For another session, during a turn.
    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission_as(json!("2"), "other-session", "edit", allow_or_deny())
        .await;
    expect_refused_permission(&mut peer, json!("2")).await;

    // After the turn ended.
    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    events_until(&runtime, "turn.completed").await;
    peer.permission(allow_or_deny()).await;
    expect_refused_permission(&mut peer, json!("1")).await;
}

#[tokio::test]
async fn requests_after_a_cancel_are_refused_even_once_the_turn_was_abandoned() {
    let mut options = options("full-access");
    options.cancel_grace = Duration::from_millis(50);
    let (runtime, mut peer) = started_with(options, "auto").await;
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    runtime.interrupt_turn(None).await.expect("cancel sent");
    peer.expect("session/cancel").await;
    peer.permission(allow_or_deny()).await;
    expect_refused_permission(&mut peer, json!("1")).await;
    timeout(Duration::from_secs(2), runtime.abandoned())
        .await
        .expect("abandoned");
    peer.permission(allow_or_deny()).await;
    expect_refused_permission(&mut peer, json!("1")).await;
}

#[tokio::test]
async fn plan_mode_or_a_missing_allow_once_leaves_full_access_requests_to_the_user() {
    let mut planning = options("full-access");
    planning.interaction_mode = "plan".to_owned();
    let (runtime, mut peer) = started_with(planning, "plan").await;
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission(allow_or_deny()).await;
    opened_request_id(&runtime).await;
    assert!(peer.silent().await, "plan never answers by itself");

    let (runtime, mut peer) = started("full-access", "auto").await;
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission(json!([
        { "optionId": "always", "kind": "allow_always" },
        { "optionId": "deny", "kind": "reject_once" },
    ]))
    .await;
    opened_request_id(&runtime).await;
    assert!(peer.silent().await, "no allow_once, no automatic answer");
}

#[tokio::test]
async fn a_failed_switch_keeps_the_new_mode_and_refuses_prompts_until_acknowledged() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let switch = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("auto-accept-edits").await }
    });
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(mode["params"]["value"], "accept-edits");
    peer.fail(&mode, -32603, "Internal error").await;
    assert!(switch.await.unwrap().is_err());
    // No rollback to an older mode: the prompt writes the thread's mode and is refused until
    // the CLI acknowledges it.
    let send = spawn_send(&runtime).await;
    let retry = peer.expect("session/set_config_option").await;
    assert_eq!(retry["params"]["value"], "accept-edits");
    peer.reply(
        &retry,
        json!({ "configOptions": standard_options("default") }),
    )
    .await;
    assert!(
        send.await.unwrap().is_err(),
        "a mismatched mode sends no prompt"
    );
    assert!(peer.silent().await);
}

/// A mode write the CLI answers without listing its options confirms nothing: the switch is
/// refused as unavailable, final for the delivery, never read as a write that may be retried.
#[tokio::test]
async fn an_answered_mode_write_without_its_options_is_refused() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let switch = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("approval-required").await }
    });
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(mode["params"]["value"], "default");
    peer.reply(&mode, json!({})).await;
    let error = switch
        .await
        .unwrap()
        .expect_err("an unconfirmed mode refuses");
    assert!(
        matches!(error, AntigravityRuntimeError::ModeUnavailable { .. }),
        "{error:?}"
    );
}

/// Mode writes reach the CLI one at a time, and each writes the latest setting: an older
/// switch's answer never confirms a newer one, and a newer switch waits for the older write.
#[tokio::test]
async fn an_older_mode_answer_never_confirms_a_newer_switch() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let to_default = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("approval-required").await }
    });
    let older = peer.expect("session/set_config_option").await;
    assert_eq!(older["params"]["value"], "default");
    let to_auto = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("full-access").await }
    });
    assert!(
        peer.silent().await,
        "the newer write waits for the older one"
    );
    peer.reply(
        &older,
        json!({ "configOptions": standard_options("default") }),
    )
    .await;
    let _ = timeout(Duration::from_secs(5), to_default)
        .await
        .expect("older switch in time");
    let newer = peer.expect("session/set_config_option").await;
    assert_eq!(newer["params"]["value"], "auto", "the latest setting wins");
    peer.reply(&newer, json!({ "configOptions": standard_options("auto") }))
        .await;
    timeout(Duration::from_secs(5), to_auto)
        .await
        .expect("newer switch in time")
        .unwrap()
        .expect("newer switch acknowledged");
}

/// The reverse: a switch to full access in flight when the thread moves back to approval-
/// required. Its `auto` answer confirms nothing, `default` is written after it, and the prompt
/// follows that confirmed `default`, never an `auto` written later.
#[tokio::test]
async fn a_full_access_write_in_flight_never_runs_the_next_prompt_in_auto() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let to_auto = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("full-access").await }
    });
    let older = peer.expect("session/set_config_option").await;
    assert_eq!(older["params"]["value"], "auto");
    let to_default = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("approval-required").await }
    });
    let send = spawn_send(&runtime).await;
    assert!(
        peer.silent().await,
        "nothing is written past the unanswered mode write"
    );
    peer.reply(&older, json!({ "configOptions": standard_options("auto") }))
        .await;
    let _ = timeout(Duration::from_secs(5), to_auto)
        .await
        .expect("older switch in time");
    let newer = peer.expect("session/set_config_option").await;
    assert_eq!(newer["params"]["value"], "default");
    peer.reply(
        &newer,
        json!({ "configOptions": standard_options("default") }),
    )
    .await;
    timeout(Duration::from_secs(5), to_default)
        .await
        .expect("newer switch in time")
        .unwrap()
        .expect("default acknowledged");
    let prompt = peer.next().await;
    assert_eq!(prompt["method"], "session/prompt", "{prompt}");
    drop(send);
}

#[tokio::test]
async fn every_approval_gets_a_fresh_id_and_ends_with_its_turn() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (_receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission(allow_or_deny()).await;
    let first = opened_request_id(&runtime).await;
    // The CLI ends the turn without waiting for the answer: the approval closes with it.
    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert!(
        events
            .iter()
            .any(|(kind, payload)| kind == "request.resolved"
                && payload["requestType"] == "file_change_approval"),
        "{events:?}"
    );
    assert!(runtime.pending_request_ids().await.is_empty());

    // The next turn reuses wire id "1" for another tool: the old card cannot answer it.
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission_as(json!("1"), SESSION, "execute", allow_or_deny())
        .await;
    let second = opened_request_id(&runtime).await;
    assert_ne!(first, second);
    let stale = runtime
        .respond_to_request(&first, "accept")
        .await
        .expect_err("a closed approval answers nothing");
    assert!(
        matches!(
            stale,
            AntigravityRuntimeError::PendingRequestNotFound { .. }
        ),
        "{stale:?}"
    );
    assert!(peer.silent().await);
}

#[tokio::test]
async fn numeric_and_string_ids_stay_apart_and_a_duplicate_is_not_recorded() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission_as(json!(1), SESSION, "execute", allow_or_deny())
        .await;
    let numeric = opened_request_id(&runtime).await;
    peer.permission_as(json!("1"), SESSION, "edit", allow_or_deny())
        .await;
    let string = opened_request_id(&runtime).await;
    assert_ne!(numeric, string);
    // A second outstanding request with the same typed id is refused with an error.
    peer.permission_as(json!(1), SESSION, "delete", allow_or_deny())
        .await;
    assert_eq!(peer.next().await["error"]["code"], -32600);
    assert_eq!(runtime.pending_request_ids().await.len(), 2);

    runtime
        .respond_to_request(&string, "decline")
        .await
        .unwrap();
    let answer = peer.next().await;
    assert_eq!(answer["id"], json!("1"));
    assert_eq!(answer["result"]["outcome"]["optionId"], "deny");
    runtime
        .respond_to_request(&numeric, "accept")
        .await
        .unwrap();
    let answer = peer.next().await;
    assert_eq!(answer["id"], json!(1));
    assert_eq!(answer["result"]["outcome"]["optionId"], "allow");
}

#[tokio::test]
async fn a_config_answer_showing_another_mode_blocks_the_next_prompt_until_reconfirmed() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let set = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .set_options(vec![json!({ "id": "reasoning", "value": "low" })])
                .await
        }
    });
    let level = peer.expect("session/set_config_option").await;
    assert_eq!(level["params"]["configId"], "thought_level");
    peer.reply(&level, json!({ "configOptions": standard_options("auto") }))
        .await;
    set.await.unwrap().expect("level written");

    let send = spawn_send(&runtime).await;
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(
        mode["params"]["value"], "default",
        "the mode is written first"
    );
    peer.reply(
        &mode,
        json!({ "configOptions": standard_options("default") }),
    )
    .await;
    send.await.unwrap().expect("sent once reconfirmed");
    peer.expect("session/prompt").await;
}

#[tokio::test]
async fn a_failed_start_leaves_nothing_a_prompt_could_use() {
    let (runtime, mut peer) = connect(options("approval-required"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("auto")))
        .await;
    let mode = peer.expect("session/set_config_option").await;
    peer.fail(&mode, -32602, "Unknown mode: default").await;
    finish(start).await.expect_err("refused");
    let refused = timeout(
        Duration::from_secs(2),
        runtime.send_turn_with_receipt(Some("hello"), Vec::new()),
    )
    .await
    .expect("refused in time");
    assert!(refused.is_err());
    assert!(peer.silent().await, "no prompt after a failed start");
}

#[tokio::test]
async fn a_reopen_answer_naming_another_session_is_a_failure() {
    for capabilities in [all_capabilities(), json!({ "loadSession": true })] {
        let mut resuming = options("full-access");
        resuming.resume_session_id = Some(SAVED.to_owned());
        let (runtime, mut peer) = connect(resuming);
        let start = spawn_start(&runtime);
        let initialize = peer.expect("initialize").await;
        peer.reply(&initialize, initialize_result("1.5.13", 1, capabilities))
            .await;
        let open = peer.next().await;
        peer.reply(
            &open,
            session_result("another-session", standard_options("default")),
        )
        .await;
        let error = finish(start).await.expect_err("a mismatched id");
        assert!(
            matches!(error, AntigravityRuntimeError::SessionMismatch),
            "{error:?}"
        );
        assert!(peer.silent().await, "no new session and no mode write");
    }
}

#[tokio::test]
async fn a_silent_control_request_ends_in_time_and_unconfirms_the_mode() {
    let mut options = options("approval-required");
    options.control_timeout = Duration::from_millis(100);
    let (runtime, mut peer) = started_with(options, "default").await;
    let set = timeout(
        Duration::from_secs(2),
        runtime.set_options(vec![json!({ "id": "reasoning", "value": "low" })]),
    );
    let (result, _) = tokio::join!(set, peer.expect("session/set_config_option"));
    let error = result.expect("bounded").expect_err("no answer");
    assert!(
        matches!(error, AntigravityRuntimeError::ControlTimedOut),
        "{error:?}"
    );
    // The CLI's configuration is unknown now: the next prompt writes the mode first.
    let _send = spawn_send(&runtime).await;
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(mode["params"]["configId"], "mode");
}

#[tokio::test]
async fn the_initial_thinking_level_is_written_during_the_start() {
    let level_low = || vec![json!({ "id": "reasoning", "value": "low" })];
    let mut withheld = options("full-access");
    withheld.initial_options = level_low();
    let (runtime, mut peer) = connect(withheld);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    let level = peer.expect("session/set_config_option").await;
    assert_eq!(level["params"]["configId"], "thought_level");
    // Withheld: the start keeps waiting; only a stop of the launch ends it.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !start.is_finished(),
        "a silent level write keeps the start waiting"
    );
    start.abort();

    // Acknowledged: the supervisor's later write of the same level writes nothing.
    let mut acknowledged = options("full-access");
    acknowledged.initial_options = level_low();
    let (runtime, mut peer) = connect(acknowledged);
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    let level = peer.expect("session/set_config_option").await;
    let low = config_options(
        "test-model-a",
        &["low", "medium", "high"],
        "low",
        "default",
        ALL_MODES,
    );
    peer.reply(&level, json!({ "configOptions": low })).await;
    let mode = peer.expect("session/set_config_option").await;
    assert_eq!(mode["params"]["configId"], "mode");
    let auto_at_low = config_options(
        "test-model-a",
        &["low", "medium", "high"],
        "low",
        "auto",
        ALL_MODES,
    );
    peer.reply(&mode, json!({ "configOptions": auto_at_low }))
        .await;
    finish(start).await.expect("start");
    timeout(Duration::from_secs(2), runtime.set_options(level_low()))
        .await
        .expect("in time")
        .expect("already applied");
    assert!(peer.silent().await);
}

#[tokio::test]
async fn a_prompt_that_was_never_written_ends_its_turn() {
    let (runtime, peer) = started("full-access", "auto").await;
    let Peer {
        requests,
        output: _output,
        stderr: _stderr,
    } = peer;
    // The CLI stopped reading but its stdout stays open: zero bytes of the prompt are written.
    drop(requests);
    let error = timeout(
        Duration::from_secs(2),
        runtime.send_turn_with_receipt(Some("hello"), Vec::new()),
    )
    .await
    .expect("in time")
    .expect_err("not written");
    assert!(
        matches!(error, AntigravityRuntimeError::Protocol(_)),
        "{error:?}"
    );
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(events.last().unwrap().1["state"], "failed");
    timeout(Duration::from_secs(1), runtime.interrupt_turn(None))
        .await
        .expect("in time")
        .expect("nothing to cancel");
    assert!(
        timeout(Duration::from_millis(200), runtime.abandoned())
            .await
            .is_err(),
        "no active turn is left to cancel or abandon"
    );
}

#[tokio::test]
async fn the_reader_task_lets_go_of_the_runtime_once_the_connection_closes() {
    let (runtime, peer) = started("full-access", "auto").await;
    drop(peer);
    events_until(&runtime, "session.exited").await;
    timeout(Duration::from_secs(2), async {
        while Arc::strong_count(&runtime.inner) > 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("only the test holds the runtime");
}

#[tokio::test]
async fn a_reused_outstanding_id_gets_an_error_and_the_original_stays_bound() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (_receipt, _prompt) = begin_turn(&runtime, &mut peer).await;
    peer.permission(allow_or_deny()).await;
    let original = opened_request_id(&runtime).await;
    // The same id again, for this session and for another one: an error, never `cancelled`.
    for session in [SESSION, "other-session"] {
        peer.permission_as(json!("1"), session, "execute", allow_or_deny())
            .await;
        let answer = peer.next().await;
        assert_eq!(answer["id"], json!("1"));
        assert_eq!(answer["error"]["code"], -32600, "{answer}");
        assert!(answer.get("result").is_none(), "{answer}");
    }
    assert_eq!(
        runtime.pending_request_ids().await,
        std::slice::from_ref(&original)
    );
    runtime
        .respond_to_request(&original, "decline")
        .await
        .unwrap();
    let answer = peer.next().await;
    assert_eq!(answer["result"]["outcome"]["optionId"], "deny");
}

#[tokio::test]
async fn a_partly_written_prompt_is_ambiguous_not_unsent() {
    let (runtime, peer) = started("full-access", "auto").await;
    let Peer {
        requests,
        output: _output,
        stderr: _stderr,
    } = peer;
    let mut reader = requests.into_inner();
    let large = "x".repeat(256 * 1024);
    let send = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .send_turn_with_receipt(Some(&large), Vec::new())
                .await
        }
    });
    // The CLI reads part of the prompt, then stops reading.
    let mut start = vec![0_u8; 1024];
    timeout(
        Duration::from_secs(2),
        tokio::io::AsyncReadExt::read_exact(&mut reader, &mut start),
    )
    .await
    .expect("part of the prompt in time")
    .expect("read");
    drop(reader);
    let receipt = timeout(Duration::from_secs(2), send)
        .await
        .expect("in time")
        .unwrap()
        .expect("a partial write still returns a receipt");
    let outcome = timeout(Duration::from_secs(2), receipt.completion())
        .await
        .expect("in time");
    assert!(outcome.is_err(), "{outcome:?}");
}

#[tokio::test]
async fn a_string_id_response_does_not_complete_a_numeric_request() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    let id = prompt["id"].as_u64().expect("numeric request id");
    // The string spelling of the prompt's id answers nothing: the turn is never accepted.
    peer.send(
        json!({ "jsonrpc": "2.0", "id": id.to_string(), "result": { "stopReason": "end_turn" } }),
    )
    .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_ne!(events.last().unwrap().1["state"], "completed");
    let outcome = timeout(Duration::from_secs(2), receipt.completion())
        .await
        .expect("in time");
    assert!(outcome.is_err(), "{outcome:?}");
}

/// The options the inventory publishes from uncategorized descriptors reach the session: the
/// model and the thinking level are written to their config ids, not refused.
#[tokio::test]
async fn uncategorized_model_and_level_options_the_inventory_publishes_are_written() {
    let mut advertised = super::uncategorized_level_options();
    let mode = standard_options("default")[2].clone();
    advertised.as_array_mut().expect("options").push(mode);
    let (runtime, mut peer) = connect(options("approval-required"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, advertised.clone()))
        .await;
    let confirm = peer.expect("session/set_config_option").await;
    assert_eq!(confirm["params"]["configId"], "mode");
    peer.reply(&confirm, json!({ "configOptions": advertised.clone() }))
        .await;
    assert_eq!(finish(start).await.expect("start"), SESSION);

    let model = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_model("alpha").await }
    });
    let write = peer.expect("session/set_config_option").await;
    assert_eq!(write["params"]["configId"], "model");
    assert_eq!(write["params"]["value"], "alpha");
    peer.reply(&write, json!({ "configOptions": advertised.clone() }))
        .await;
    timeout(Duration::from_secs(5), model)
        .await
        .expect("model write in time")
        .unwrap()
        .expect("model written");

    let level = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .set_options(vec![json!({ "id": "reasoning", "value": "extra-high" })])
                .await
        }
    });
    let write = peer.expect("session/set_config_option").await;
    assert_eq!(write["params"]["configId"], "thought_level");
    assert_eq!(write["params"]["value"], "extra-high");
    peer.reply(&write, json!({ "configOptions": advertised }))
        .await;
    timeout(Duration::from_secs(5), level)
        .await
        .expect("level write in time")
        .unwrap()
        .expect("level written");
}

/// BiBCode names itself to the CLI at this server's own version.
#[tokio::test]
async fn the_handshake_names_bibcode_at_its_own_version() {
    let (runtime, mut peer) = connect(options("full-access"));
    let _start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    assert_eq!(
        initialize["params"]["clientInfo"],
        json!({ "name": "bibcode-rust", "version": env!("CARGO_PKG_VERSION") })
    );
}

/// Google's generic notice that an account may no longer use the service.
const ACCOUNT_DISABLED: &str = "This service has been disabled in this account for violation of \
                                Terms of Service. Please submit an appeal to continue using this \
                                product.";

/// Google's notice that the account is disabled is its own error, whether an ACP answer or the
/// error output of a CLI that exits carries it. It keeps only Google's notice, never the rest of
/// the line.
#[tokio::test]
async fn a_disabled_account_is_its_own_error() {
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.reply(
        &initialize,
        initialize_result("1.5.13", 1, all_capabilities()),
    )
    .await;
    let new = peer.expect("session/new").await;
    peer.fail(
        &new,
        -32603,
        &format!("upstream error: {ACCOUNT_DISABLED} (request placeholder-id)"),
    )
    .await;
    let error = finish(start).await.expect_err("the account is disabled");
    assert_eq!(
        error.to_string(),
        format!(
            "Google has disabled Antigravity for this account. Appeal through Google to restore \
             access. Google's message: {ACCOUNT_DISABLED}"
        )
    );
    assert!(
        matches!(&error, AntigravityRuntimeError::AccountDisabled { google_message }
            if google_message == ACCOUNT_DISABLED),
        "{error:?}"
    );

    // Worded a little differently, the notice is still recognised, and only it is kept.
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    let initialize = peer.expect("initialize").await;
    peer.fail(
        &initialize,
        -32603,
        "request placeholder-id: Disabled in this account for violation of Terms of Service; \
         contact support",
    )
    .await;
    let error = finish(start).await.expect_err("the account is disabled");
    assert!(
        matches!(&error, AntigravityRuntimeError::AccountDisabled { google_message }
            if google_message == "Disabled in this account for violation of Terms of Service"),
        "{error:?}"
    );

    // The CLI prints it on its error output and exits before it answers.
    let (runtime, mut peer) = connect(options("full-access"));
    let start = spawn_start(&runtime);
    peer.expect("initialize").await;
    peer.stderr
        .write_all(format!("Error: {ACCOUNT_DISABLED}\n").as_bytes())
        .await
        .expect("stderr write");
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(peer);
    let error = finish(start).await.expect_err("the CLI exited");
    assert!(
        matches!(&error, AntigravityRuntimeError::AccountDisabled { google_message }
            if google_message == ACCOUNT_DISABLED),
        "{error:?}"
    );
}

#[tokio::test]
async fn code_review_auto_mode_cancels_stray_permissions_without_approving_or_opening_card() {
    let mut opts = options("full-access");
    opts.code_review = true;
    let (runtime, mut peer) = started_with(opts, "auto").await;
    let prompt = begin_turn(&runtime, &mut peer).await;

    // Even when allow_once is present, code review in auto mode cancels instead of approving
    // or opening a pending card.
    peer.permission(allow_or_deny()).await;
    let reply = peer.next().await;
    assert_eq!(
        reply,
        json!({
            "jsonrpc": "2.0",
            "id": "1",
            "result": { "outcome": { "outcome": "cancelled" } },
        }),
        "BiBCode must cancel stray Antigravity permission asks and never silently approve them"
    );

    // Empty and reject-only options also cancel immediately.
    peer.permission_as(json!("2"), SESSION, "execute", json!([]))
        .await;
    assert_eq!(
        peer.next().await,
        json!({
            "jsonrpc": "2.0",
            "id": "2",
            "result": { "outcome": { "outcome": "cancelled" } },
        })
    );
    peer.permission_as(
        json!("3"),
        SESSION,
        "execute",
        json!([{ "optionId": "deny", "name": "Deny", "kind": "reject_once" }]),
    )
    .await;
    assert_eq!(
        peer.next().await,
        json!({
            "jsonrpc": "2.0",
            "id": "3",
            "result": { "outcome": { "outcome": "cancelled" } },
        })
    );

    assert!(runtime.inner.gate.lock().await.pending.is_empty());
    peer.reply(&prompt.1, json!({ "stopReason": "end_turn" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(
        types(&events),
        ["turn.started", "turn.completed"],
        "no request.opened event may fire during auto-mode Antigravity code review: {events:?}"
    );
}

#[tokio::test]
async fn code_review_non_auto_and_ordinary_chats_keep_showing_permission_cards() {
    // Ordinary non-review chat in full-access + default keeps showing cards and never auto-cancels.
    let (ordinary, mut ordinary_peer) = started("full-access", "auto").await;
    let ordinary_prompt = begin_turn(&ordinary, &mut ordinary_peer).await;
    ordinary_peer.permission(allow_or_deny()).await;
    assert!(ordinary_peer.silent().await);
    let opened = events_until(&ordinary, "request.opened").await;
    assert_eq!(types(&opened), ["turn.started", "request.opened"]);
    let perm_id = {
        ordinary
            .inner
            .gate
            .lock()
            .await
            .pending
            .keys()
            .next()
            .cloned()
            .expect("pending permission")
    };
    ordinary
        .respond_to_request(&perm_id, "accept")
        .await
        .expect("accept");
    let ordinary_reply = ordinary_peer.next().await;
    assert_eq!(
        ordinary_reply,
        json!({
            "jsonrpc": "2.0",
            "id": "1",
            "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
        })
    );
    ordinary_peer
        .reply(&ordinary_prompt.1, json!({ "stopReason": "end_turn" }))
        .await;
    let _ = events_until(&ordinary, "turn.completed").await;

    // Code review switched to Supervised or Plan restores normal cards.
    let mut review_opts = options("full-access");
    review_opts.code_review = true;
    let (review, mut review_peer) = started_with(review_opts, "auto").await;

    let set_supervised = {
        let review = review.clone();
        tokio::spawn(async move { review.set_runtime_mode("approval-required").await })
    };
    answer_mode(&mut review_peer, "default").await;
    set_supervised.await.expect("join").expect("supervised");

    let supervised_prompt = begin_turn(&review, &mut review_peer).await;
    review_peer.permission(allow_or_deny()).await;
    assert!(review_peer.silent().await);
    let supervised_events = events_until(&review, "request.opened").await;
    assert_eq!(
        types(&supervised_events),
        ["turn.started", "request.opened"]
    );
    let sup_perm_id = {
        review
            .inner
            .gate
            .lock()
            .await
            .pending
            .keys()
            .next()
            .cloned()
            .expect("supervised pending permission")
    };
    review
        .respond_to_request(&sup_perm_id, "decline")
        .await
        .expect("decline");
    assert_eq!(
        review_peer.next().await,
        json!({
            "jsonrpc": "2.0",
            "id": "1",
            "result": { "outcome": { "outcome": "selected", "optionId": "deny" } },
        })
    );
    review_peer
        .reply(&supervised_prompt.1, json!({ "stopReason": "end_turn" }))
        .await;
    let _ = events_until(&review, "turn.completed").await;

    let set_plan = {
        let review = review.clone();
        tokio::spawn(async move { review.set_interaction_mode("plan").await })
    };
    answer_mode(&mut review_peer, "plan").await;
    set_plan.await.expect("join").expect("plan");

    let plan_prompt = begin_turn(&review, &mut review_peer).await;
    review_peer
        .permission_as(json!("2"), SESSION, "execute", allow_or_deny())
        .await;
    assert!(review_peer.silent().await);
    let plan_events = events_until(&review, "request.opened").await;
    assert_eq!(types(&plan_events), ["turn.started", "request.opened"]);
    let plan_perm_id = {
        review
            .inner
            .gate
            .lock()
            .await
            .pending
            .keys()
            .next()
            .cloned()
            .expect("plan pending permission")
    };
    review
        .respond_to_request(&plan_perm_id, "decline")
        .await
        .expect("decline");
    assert_eq!(
        review_peer.next().await,
        json!({
            "jsonrpc": "2.0",
            "id": "2",
            "result": { "outcome": { "outcome": "selected", "optionId": "deny" } },
        })
    );
    review_peer
        .reply(&plan_prompt.1, json!({ "stopReason": "end_turn" }))
        .await;
    let _ = events_until(&review, "turn.completed").await;
}

#[tokio::test]
async fn transport_errors_log_sanitized_reason_variants_and_retire_runtime() {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

    struct FailAfterRead {
        inner: DuplexStream,
        fail: Arc<AtomicBool>,
    }

    impl AsyncRead for FailAfterRead {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            if self.fail.load(Ordering::SeqCst) {
                return Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    format!("synthetic read failure {MARKER}"),
                )));
            }
            Pin::new(&mut self.inner).poll_read(cx, buf)
        }
    }

    struct FailAfterWrite {
        inner: DuplexStream,
        fail: Arc<AtomicBool>,
    }

    impl AsyncWrite for FailAfterWrite {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            if self.fail.load(Ordering::SeqCst) {
                return Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    format!("synthetic write failure {MARKER}"),
                )));
            }
            Pin::new(&mut self.inner).poll_write(cx, buf)
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_flush(cx)
        }

        fn poll_shutdown(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_shutdown(cx)
        }
    }

    let Some(child) = crate::test_support::in_own_process(
        "provider::antigravity::runtime::tests::transport_errors_log_sanitized_reason_variants_and_retire_runtime",
    ) else {
        return;
    };
    let log = CapturedLog::default();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer({
                let log = log.clone();
                move || log.clone()
            })
            .finish(),
    );

    let prompt_secret = format!("prompt secret {MARKER} /workspace/private/path");

    // 1. connection_closed (peer drops stdout mid-turn)
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        assert!(!runtime.is_retired());
        assert!(!runtime.is_transport_closed());
        let receipt = runtime
            .send_turn_with_receipt(Some(&prompt_secret), Vec::new())
            .await
            .expect("prompt written");
        let _prompt = peer.expect("session/prompt").await;
        drop(peer);
        let error = receipt
            .completion()
            .await
            .expect_err("closed transport fails");
        assert_eq!(error.class(), "transport_error");
        assert_eq!(error.reason(), "connection_closed");
        let events = events_until(&runtime, "turn.completed").await;
        let completed = &events.last().unwrap().1;
        assert_eq!(completed["errorClass"], "transport_error");
        assert_eq!(completed["errorReason"], "connection_closed");
        assert!(
            completed["errorMessage"]
                .as_str()
                .is_some_and(|msg| msg.contains("connection_closed") && !msg.contains(MARKER)),
            "expected sanitized errorMessage: {completed}"
        );
        assert!(runtime.is_transport_closed());
    }

    // 2. line_too_long (stdout line exceeds configured max)
    {
        let (stdout, output) = duplex(1 << 16);
        let (requests, stdin) = duplex(1 << 16);
        let (stderr_reader, stderr) = duplex(4096);
        let (connection, incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            stdin,
            stderr_reader,
            AcpConnectionConfig {
                max_stdout_line_bytes: 2048,
                max_stderr_line_bytes: 4096,
                ..AcpConnectionConfig::default()
            },
        );
        let runtime = AntigravitySessionRuntime::new(options("full-access"), connection, incoming);
        let mut peer = Peer {
            requests: BufReader::new(requests).lines(),
            output,
            stderr,
        };
        let start = spawn_start(&runtime);
        let init = peer.expect("initialize").await;
        peer.reply(&init, initialize_result("1.5.13", 1, all_capabilities()))
            .await;
        let new = peer.expect("session/new").await;
        peer.reply(&new, session_result(SESSION, standard_options("default")))
            .await;
        answer_mode(&mut peer, "auto").await;
        finish(start).await.expect("started");
        let receipt = runtime
            .send_turn_with_receipt(Some(&prompt_secret), Vec::new())
            .await
            .expect("prompt written");
        let _prompt = peer.expect("session/prompt").await;
        let oversized = format!("{{\"oversized\":\"{}\"}}\n", "x".repeat(4096));
        let _ = peer.output.write_all(oversized.as_bytes()).await;
        let error = receipt
            .completion()
            .await
            .expect_err("oversized line fails");
        assert_eq!(error.class(), "transport_error");
        assert_eq!(error.reason(), "line_too_long");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(events.last().unwrap().1["errorReason"], "line_too_long");
        assert!(runtime.is_transport_closed());
    }

    // 3. invalid_message (malformed JSON on stdout)
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        let receipt = runtime
            .send_turn_with_receipt(Some(&prompt_secret), Vec::new())
            .await
            .expect("prompt written");
        let _prompt = peer.expect("session/prompt").await;
        let _ = peer
            .output
            .write_all(format!("not-json-{MARKER}\n").as_bytes())
            .await;
        let error = receipt
            .completion()
            .await
            .expect_err("invalid message fails");
        assert_eq!(error.class(), "transport_error");
        assert_eq!(error.reason(), "invalid_message");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(events.last().unwrap().1["errorReason"], "invalid_message");
        assert!(runtime.is_transport_closed());
    }

    // 4. unknown_response (uncorrelated string JSON-RPC id must not leak into errorMessage or session.exited)
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        let receipt = runtime
            .send_turn_with_receipt(Some(&prompt_secret), Vec::new())
            .await
            .expect("prompt written");
        let _prompt = peer.expect("session/prompt").await;
        peer.send(json!({ "jsonrpc": "2.0", "id": format!("secret-id-{MARKER}"), "result": {} }))
            .await;
        let error = receipt
            .completion()
            .await
            .expect_err("unknown response fails");
        assert_eq!(error.class(), "transport_error");
        assert_eq!(error.reason(), "unknown_response");
        let events = events_until(&runtime, "turn.completed").await;
        let completed = &events.last().unwrap().1;
        assert_eq!(completed["errorReason"], "unknown_response");
        assert!(
            completed["errorMessage"]
                .as_str()
                .is_some_and(|msg| msg.contains("unknown_response") && !msg.contains(MARKER)),
            "uncorrelated string id leaked into turn.completed errorMessage: {completed}"
        );
        for (kind, payload) in &events {
            if kind == "session.exited" {
                assert_eq!(payload["errorReason"], "unknown_response");
                assert!(
                    !payload.to_string().contains(MARKER),
                    "uncorrelated string id leaked into session.exited: {payload}"
                );
            }
        }
        assert!(runtime.is_transport_closed());
    }

    // 5. read_failure (stdout read returns io::Error)
    {
        let (stdout, output) = duplex(1 << 16);
        let (requests, stdin) = duplex(1 << 16);
        let (stderr_reader, stderr) = duplex(4096);
        let fail_read = Arc::new(AtomicBool::new(false));
        let (connection, incoming) = AcpJsonRpcConnection::spawn(
            FailAfterRead {
                inner: stdout,
                fail: fail_read.clone(),
            },
            stdin,
            stderr_reader,
            AcpConnectionConfig::default(),
        );
        let runtime = AntigravitySessionRuntime::new(options("full-access"), connection, incoming);
        let mut peer = Peer {
            requests: BufReader::new(requests).lines(),
            output,
            stderr,
        };
        let start = spawn_start(&runtime);
        let init = peer.expect("initialize").await;
        peer.reply(&init, initialize_result("1.5.13", 1, all_capabilities()))
            .await;
        let new = peer.expect("session/new").await;
        peer.reply(&new, session_result(SESSION, standard_options("default")))
            .await;
        answer_mode(&mut peer, "auto").await;
        finish(start).await.expect("started");
        let receipt = runtime
            .send_turn_with_receipt(Some(&prompt_secret), Vec::new())
            .await
            .expect("prompt written");
        let _prompt = peer.expect("session/prompt").await;
        fail_read.store(true, Ordering::SeqCst);
        let _ = peer.output.write_all(b"{}\n").await;
        let error = receipt.completion().await.expect_err("read failure fails");
        assert_eq!(error.class(), "transport_error");
        assert_eq!(error.reason(), "read_failure");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(events.last().unwrap().1["errorReason"], "read_failure");
        assert!(runtime.is_transport_closed());
    }

    // 6. write_failure (stdin write returns io::Error before prompt bytes leave)
    {
        let (stdout, output) = duplex(1 << 16);
        let (requests, stdin) = duplex(1 << 16);
        let (stderr_reader, stderr) = duplex(4096);
        let fail_write = Arc::new(AtomicBool::new(false));
        let (connection, incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            FailAfterWrite {
                inner: stdin,
                fail: fail_write.clone(),
            },
            stderr_reader,
            AcpConnectionConfig::default(),
        );
        let runtime = AntigravitySessionRuntime::new(options("full-access"), connection, incoming);
        let mut peer = Peer {
            requests: BufReader::new(requests).lines(),
            output,
            stderr,
        };
        let start = spawn_start(&runtime);
        let init = peer.expect("initialize").await;
        peer.reply(&init, initialize_result("1.5.13", 1, all_capabilities()))
            .await;
        let new = peer.expect("session/new").await;
        peer.reply(&new, session_result(SESSION, standard_options("default")))
            .await;
        answer_mode(&mut peer, "auto").await;
        finish(start).await.expect("started");
        fail_write.store(true, Ordering::SeqCst);
        let error = runtime
            .send_turn_with_receipt(Some(&prompt_secret), Vec::new())
            .await
            .expect_err("write failure fails unsent turn");
        assert_eq!(error.class(), "transport_error");
        assert_eq!(error.reason(), "write_failure");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(events.last().unwrap().1["errorReason"], "write_failure");
        assert!(runtime.is_transport_closed());
    }

    let rendered = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    for reason in [
        "connection_closed",
        "line_too_long",
        "invalid_message",
        "unknown_response",
        "read_failure",
        "write_failure",
    ] {
        assert!(
            rendered.contains(&format!("error_reason=\"{reason}\""))
                || rendered.contains(&format!("error_reason={reason}")),
            "expected sanitized WARN log for {reason}:\n{rendered}"
        );
    }
    assert!(
        rendered.contains("error_class=\"transport_error\"")
            || rendered.contains("error_class=transport_error"),
        "expected transport_error class in WARN log:\n{rendered}"
    );
    assert!(
        !rendered.contains(MARKER) && !rendered.contains("/workspace/private/path"),
        "prompt text or paths leaked into WARN log:\n{rendered}"
    );
    child.complete();
}

#[tokio::test]
async fn steer_sends_concurrent_session_prompt_without_cancel_and_keeps_turn_alive_when_first_prompt_ends()
 {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
    let turn_id = first_receipt.turn_id.clone();

    // Before the first update arrives, steer is refused and sends nothing on the wire.
    let too_early = runtime
        .steer_turn(Some("steer too early"), Vec::new(), &turn_id)
        .await
        .expect_err("steer before first update must be refused");
    assert!(matches!(
        too_early,
        AntigravityRuntimeError::SteerUnavailable { .. }
    ));
    assert!(peer.silent().await, "refused steer must write nothing");

    // Once the first update arrives, Turn 1 is accepted and steer can send a second concurrent
    // `session/prompt` without ever sending `session/cancel`.
    peer.update(
        SESSION,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "initial chunk" },
        }),
    )
    .await;
    let first_events = events_until(&runtime, "content.delta").await;
    assert_eq!(first_events.last().unwrap().1["delta"], "initial chunk");
    first_receipt
        .accepted()
        .await
        .expect("first turn accepted on first update");

    let steer_receipt = runtime
        .steer_turn(Some("steered instruction"), Vec::new(), &turn_id)
        .await
        .expect("steer written");
    assert_eq!(steer_receipt.turn_id, turn_id);

    let second_prompt = peer.expect("session/prompt").await;
    assert_eq!(second_prompt["params"]["sessionId"], SESSION);
    assert!(
        second_prompt["params"]["prompt"]
            .to_string()
            .contains("steered instruction"),
        "expected steered prompt text: {second_prompt}"
    );
    assert_ne!(
        second_prompt["id"], first_prompt["id"],
        "steer must be a distinct concurrent session/prompt request"
    );

    // A late update emitted before Prompt 1 settles does NOT accept Prompt 2 or unlock a second steer.
    peer.update(
        SESSION,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "late first chunk" },
        }),
    )
    .await;
    let late_events = events_until(&runtime, "content.delta").await;
    assert_eq!(late_events.last().unwrap().1["delta"], "late first chunk");
    assert!(
        runtime
            .steer_turn(Some("nested steer too early"), Vec::new(), &turn_id)
            .await
            .is_err(),
        "late Prompt 1 update must not unlock a second steer before Prompt 2 responds"
    );

    // `agy >= 1.5.0` resolves the superseded first prompt with `stopReason: "end_turn"` without
    // ending or failing the running turn, then streams updates for Prompt 2 (which accepts Prompt 2).
    peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
        .await;
    peer.update(
        SESSION,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "steered reply" },
        }),
    )
    .await;
    steer_receipt
        .accepted()
        .await
        .expect("steer accepted once Prompt 2 produced its first update");

    peer.reply(&second_prompt, json!({ "stopReason": "end_turn" }))
        .await;

    let remaining = events_until(&runtime, "turn.completed").await;
    assert_eq!(
        types(&remaining),
        ["content.delta", "turn.completed"],
        "first prompt end_turn must not emit a premature turn.completed: {remaining:?}"
    );
    assert_eq!(remaining[0].1["delta"], "steered reply");
    assert_eq!(remaining[1].1["state"], "completed");
    assert!(
        peer.silent().await,
        "non-cancelling steer must never emit session/cancel"
    );
}

#[tokio::test]
async fn rejected_steer_preserves_running_or_settled_prompt_one() {
    // Case A: Prompt 2 is rejected while Prompt 1 is still running -> Prompt 1 keeps running and
    // completes cleanly without premature failure.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "working" },
            }),
        )
        .await;
        let _ = events_until(&runtime, "content.delta").await;
        first_receipt.accepted().await.expect("first accepted");

        let steer_receipt = runtime
            .steer_turn(Some("rejected steer"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let second_prompt = peer.expect("session/prompt").await;
        peer.fail(&second_prompt, -32602, "steer unsupported").await;
        assert!(
            steer_receipt.accepted().await.is_err(),
            "rejected steer must fail acceptance so delivery requeues it"
        );

        // Prompt 1 is still running and finishes cleanly.
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "still running" },
            }),
        )
        .await;
        peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
            .await;
        let remaining = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&remaining), ["content.delta", "turn.completed"]);
        assert_eq!(remaining[0].1["delta"], "still running");
        assert_eq!(remaining[1].1["state"], "completed");
    }

    // Case B: Prompt 1 finishes with `end_turn` BEFORE Prompt 2 is rejected -> Prompt 2 must NOT
    // be accepted, and Prompt 1's deferred `turn.completed` must settle once cleanly.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "working" },
            }),
        )
        .await;
        let _ = events_until(&runtime, "content.delta").await;
        first_receipt.accepted().await.expect("first accepted");

        let steer_receipt = runtime
            .steer_turn(Some("late rejected steer"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let second_prompt = peer.expect("session/prompt").await;
        peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
            .await;
        peer.fail(&second_prompt, -32602, "steer rejected").await;
        assert!(
            steer_receipt.accepted().await.is_err(),
            "Prompt 1 ending must never acknowledge a rejected Prompt 2"
        );
        let remaining = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&remaining), ["turn.completed"]);
        assert_eq!(remaining[0].1["state"], "completed");
    }
}

#[tokio::test]
async fn steer_refuses_while_permission_pending_or_on_older_cli_version() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
    let turn_id = first_receipt.turn_id.clone();

    peer.update(
        SESSION,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "working" },
        }),
    )
    .await;
    let _ = events_until(&runtime, "content.delta").await;
    first_receipt.accepted().await.expect("first turn accepted");

    // Open a permission request: steer must be refused while any approval is pending.
    peer.permission(allow_or_deny()).await;
    let request_id = opened_request_id(&runtime).await;
    let blocked = runtime
        .steer_turn(Some("cannot steer during approval"), Vec::new(), &turn_id)
        .await
        .expect_err("steer must refuse while permission is pending");
    assert!(matches!(
        blocked,
        AntigravityRuntimeError::SteerUnavailable { .. }
    ));
    assert!(peer.silent().await);

    // Resolve the approval, then downgrade the recorded CLI version below 1.5.0: steer must refuse.
    runtime
        .respond_to_request(&request_id, "accept")
        .await
        .expect("approve");
    let _ = peer.next().await;

    for unsupported_version in [Some((1, 4, 9)), Some((1, 4, 99)), None] {
        runtime
            .set_agent_version_for_test(unsupported_version)
            .await;
        let refused = runtime
            .steer_turn(Some("old cli steer"), Vec::new(), &turn_id)
            .await
            .expect_err("steer on agy < 1.5.0 or unknown version must be refused");
        assert!(
            matches!(refused, AntigravityRuntimeError::SteerUnavailable { .. }),
            "{unsupported_version:?}: {refused:?}"
        );
        assert!(peer.silent().await);
    }

    peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let events = events_until(&runtime, "turn.completed").await;
    assert_eq!(events.last().unwrap().1["state"], "completed");
}

#[tokio::test]
async fn permission_request_from_previous_prompt_does_not_accept_unconfirmed_steer() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
    let turn_id = first_receipt.turn_id.clone();

    peer.update(
        SESSION,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "working" },
        }),
    )
    .await;
    let _ = events_until(&runtime, "content.delta").await;
    first_receipt.accepted().await.expect("first accepted");

    let steer_receipt = runtime
        .steer_turn(Some("unconfirmed steer"), Vec::new(), &turn_id)
        .await
        .expect("steer written");
    let second_prompt = peer.expect("session/prompt").await;

    // Prompt 1 has not ended on the wire yet and opens a permission request.
    peer.permission(allow_or_deny()).await;
    let request_id = opened_request_id(&runtime).await;

    // The CLI rejects Prompt 2: Prompt 1's approval must NOT have accepted the steer.
    peer.fail(&second_prompt, -32602, "steer rejected").await;
    assert!(
        steer_receipt.accepted().await.is_err(),
        "an approval opened before Prompt 1 ends must not acknowledge a rejected concurrent steer"
    );

    // Prompt 1's approval and turn remain alive and finish cleanly.
    runtime
        .respond_to_request(&request_id, "accept")
        .await
        .expect("approve");
    let _ = peer.next().await;
    peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let remaining = events_until(&runtime, "turn.completed").await;
    assert_eq!(types(&remaining), ["request.resolved", "turn.completed"]);
    assert_eq!(remaining.last().unwrap().1["state"], "completed");
}

fn fixed_clock() -> time::OffsetDateTime {
    time::OffsetDateTime::parse(
        "2026-11-27T18:00:00Z",
        &time::format_description::well_known::Rfc3339,
    )
    .expect("fixed UTC clock")
}

#[test]
fn quota_chunk_classifier_enforces_allowlist_length_boundary_warning_prefix_and_reset_parsing() {
    let now = fixed_clock();

    // Every chunk allowlist pattern + reset introducers (Go duration, unit words, retry in, none).
    let notice = classify_quota_chunk("⚠ Individual quota reached. Resets in 2h30m0s.", now)
        .expect("Individual quota reached chunk");
    assert_eq!(notice.resets_at.as_deref(), Some("2026-11-27T20:30:00Z"));
    assert_eq!(
        notice.message,
        "Antigravity usage limit reached. Resets at 2026-11-27 20:30 UTC (in 2h 30m)."
    );

    let notice = classify_quota_chunk(
        "⚠ You have exhausted your capacity on this model. Your quota will reset after 4 hours, 5 minutes.",
        now,
    )
    .expect("exhausted capacity chunk");
    assert_eq!(notice.resets_at.as_deref(), Some("2026-11-27T22:05:00Z"));
    assert_eq!(
        notice.message,
        "Antigravity usage limit reached. Resets at 2026-11-27 22:05 UTC (in 4h 5m)."
    );

    let notice = classify_quota_chunk(
        "⚠ You have exhausted your quota on this model. Please retry in 45m.",
        now,
    )
    .expect("exhausted quota chunk");
    assert_eq!(notice.resets_at.as_deref(), Some("2026-11-27T18:45:00Z"));
    assert_eq!(
        notice.message,
        "Antigravity usage limit reached. Resets at 2026-11-27 18:45 UTC (in 45m)."
    );

    let notice = classify_quota_chunk("⚠ Individual quota reached.", now)
        .expect("chunk without reset duration");
    assert_eq!(notice.resets_at, None);
    assert_eq!(
        notice.message,
        "Antigravity usage limit reached. Try again later or switch models."
    );

    // Single-line `⚠ agent executor error:` chunk matching quota allowlist (and fractional wait rounding up).
    let notice = classify_quota_chunk(
        "⚠ agent executor error: Error 429, RESOURCE_EXHAUSTED, retry in 56.5s",
        now,
    )
    .expect("agent executor error quota chunk");
    assert_eq!(
        notice.resets_at.as_deref(),
        Some("2026-11-27T18:00:56.500Z")
    );
    assert_eq!(
        notice.message,
        "Antigravity usage limit reached. Resets at 2026-11-27 18:00:57 UTC (in 57s)."
    );

    // Exact 2,048-char boundary matches; 2,049 chars must NOT match.
    let prefix = "⚠ Individual quota reached. ";
    let exact_2048 = format!("{prefix}{}", "a".repeat(2_048 - prefix.chars().count()));
    assert_eq!(exact_2048.chars().count(), 2_048);
    assert!(classify_quota_chunk(&exact_2048, now).is_some());
    let over_2049 = format!("{exact_2048}a");
    assert_eq!(over_2049.chars().count(), 2_049);
    assert!(classify_quota_chunk(&over_2049, now).is_none());

    // Negative cases: missing leading ⚠, leading space before ⚠, non-anchored prose quoting a
    // quota phrase, bare 429 executor error, multi-line, disk/EDQUOT quota, ordinary prose.
    assert!(classify_quota_chunk("Individual quota reached. Resets in 2h30m0s.", now).is_none());
    assert!(classify_quota_chunk(" ⚠ Individual quota reached. Resets in 2h30m0s.", now).is_none());
    assert!(
        classify_quota_chunk(
            "⚠ If you see \"Individual quota reached\", switch models.",
            now
        )
        .is_none()
    );
    assert!(
        classify_quota_chunk(
            "⚠ You have exhausted your quota on this modeling exercise.",
            now
        )
        .is_none()
    );
    assert!(
        classify_quota_chunk(
            "⚠ agent executor error: You have exhausted your quota on this modeling exercise.",
            now
        )
        .is_none()
    );
    assert!(
        classify_quota_chunk("⚠ agent executor error: Error 429, Too Many Requests", now).is_none()
    );
    assert!(
        classify_quota_chunk(
            "⚠ agent executor error: EDQUOT: quota exceeded for filesystem /tmp",
            now
        )
        .is_none()
    );
    assert!(classify_quota_chunk("⚠ Individual quota reached.\nResets in 2h30m0s.", now).is_none());
    assert!(classify_quota_chunk("⚠ Disk quota exceeded on /var", now).is_none());
    assert!(classify_quota_chunk("Disk quota exceeded on /var", now).is_none());
    assert!(
        classify_quota_chunk(
            "You can monitor quota usage or individual capacity limits in Cloud Monitoring.",
            now
        )
        .is_none()
    );
}

#[test]
fn quota_prompt_error_classifier_matches_allowlist_and_rejects_bare_429_and_disk_quota() {
    let now = fixed_clock();
    let remote_for = |method: &str, message: &str| AcpProtocolError::RemoteRequest {
        method: method.to_owned(),
        request_id: "req-1".to_owned(),
        code: -32603,
        message: message.to_owned(),
        data: None,
    };
    let remote = |message: &str| remote_for("session/prompt", message);

    for phrase in [
        "Individual quota reached. Resets in 2h30m0s.",
        "You have exhausted your quota on this model. Retry in 45m.",
        "You have exhausted your capacity on this model. Your quota will reset after 4 hours, 5 minutes.",
        "⚠ agent executor error: Cloud Code Assist Error 429: RESOURCE_EXHAUSTED (resets in 15m)",
        "You exceeded your current quota, please check your plan.",
        "Quota exceeded for metric generativelanguage.googleapis.com/generate_content",
        "Usage limit reached. Retry in 30m.",
    ] {
        let classified = classify_with_clock(remote(phrase), now);
        assert!(
            matches!(
                classified,
                AntigravityRuntimeError::UsageLimitReached { .. }
            ),
            "expected UsageLimitReached for {phrase:?}, got {classified:?}"
        );
    }

    // Identical RESOURCE_EXHAUSTED text on a non-prompt control method must NOT classify as
    // UsageLimitReached, preserving ModeUnavailable / protocol refusal handling.
    let mode_write_error = classify_with_clock(
        remote_for(
            "session/set_config_option",
            "Error 429: RESOURCE_EXHAUSTED retry in 56.5s",
        ),
        now,
    );
    assert!(
        matches!(
            mode_write_error,
            AntigravityRuntimeError::Protocol(AcpProtocolError::RemoteRequest { .. })
        ),
        "non-prompt control errors must not classify as UsageLimitReached: {mode_write_error:?}"
    );

    // Fractional wait seconds preserve exact milliseconds in resetsAt and round display up,
    // including when `now` itself carries sub-second milliseconds.
    match classify_with_clock(remote("Error 429: RESOURCE_EXHAUSTED, retry in 56.5s"), now) {
        AntigravityRuntimeError::UsageLimitReached { message, resets_at } => {
            assert_eq!(resets_at.as_deref(), Some("2026-11-27T18:00:56.500Z"));
            assert_eq!(
                message,
                "Antigravity usage limit reached. Resets at 2026-11-27 18:00:57 UTC (in 57s)."
            );
        }
        other => panic!("expected UsageLimitReached, got {other:?}"),
    }
    let fractional_now = time::OffsetDateTime::parse(
        "2026-11-27T18:00:00.750Z",
        &time::format_description::well_known::Rfc3339,
    )
    .expect("fractional UTC clock");
    match classify_with_clock(
        remote("Error 429: RESOURCE_EXHAUSTED, retry in 56.5s"),
        fractional_now,
    ) {
        AntigravityRuntimeError::UsageLimitReached { message, resets_at } => {
            assert_eq!(resets_at.as_deref(), Some("2026-11-27T18:00:57.250Z"));
            assert_eq!(
                message,
                "Antigravity usage limit reached. Resets at 2026-11-27 18:00:58 UTC (in 57s)."
            );
        }
        other => panic!("expected UsageLimitReached, got {other:?}"),
    }

    // Structured `data.code: "EDQUOT"` must also be excluded even when `message` exceeds 8 KiB.
    let large_message = format!("RESOURCE_EXHAUSTED {}", "x".repeat(9 * 1024));
    for message in ["RESOURCE_EXHAUSTED".to_owned(), large_message] {
        let structured_edquot = AcpProtocolError::RemoteRequest {
            method: "session/prompt".to_owned(),
            request_id: "req-edquot".to_owned(),
            code: -32603,
            message,
            data: Some(json!({ "code": "EDQUOT" })),
        };
        assert!(
            !matches!(
                classify_with_clock(structured_edquot, now),
                AntigravityRuntimeError::UsageLimitReached { .. }
            ),
            "structured EDQUOT error must not classify as account UsageLimitReached"
        );
    }

    // Bare HTTP 429 without an explicit quota phrase and filesystem quota errors (including
    // EDQUOT) must NOT match.
    for non_quota in [
        "HTTP 429 Too Many Requests",
        "Error 429 from upstream proxy",
        "Disk quota exceeded on /var",
        "Disk quota exceeded for /var/log (RESOURCE_EXHAUSTED)",
        "EDQUOT: quota exceeded for filesystem /tmp",
        "quota exceeded for file system /home",
        "No space left on device: quota exceeded for /var",
        "Unexpected internal server error",
    ] {
        let classified = classify_with_clock(remote(non_quota), now);
        assert!(
            !matches!(
                classified,
                AntigravityRuntimeError::UsageLimitReached { .. }
            ),
            "must NOT classify {non_quota:?} as UsageLimitReached: {classified:?}"
        );
    }
}

#[tokio::test]
async fn quota_chunk_publishes_immediately_deduplicates_with_completion_and_survives_cancel_grace()
{
    // Case 1: quota chunk publishes runtime.warning immediately before prompt reply, suppresses
    // content.delta, settles with ONE turn.completed usage_limit, and preserves usage_update.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "usage_update",
                "used": 12_345,
                "size": 200_000,
            }),
        )
        .await;
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ Individual quota reached. Resets in 2h30m0s."
                },
            }),
        )
        .await;

        // Even before session/prompt replies, the usage-limit notice is already published!
        let before_reply = events_until(&runtime, "runtime.warning").await;
        assert_eq!(
            types(&before_reply),
            [
                "turn.started",
                "thread.token-usage.updated",
                "runtime.warning"
            ]
        );
        assert_eq!(before_reply[1].1["usage"]["usedTokens"], 12_345);
        assert_eq!(before_reply[1].1["usage"]["maxTokens"], 200_000);
        assert_eq!(before_reply[2].1["usageLimit"], true);
        assert_eq!(before_reply[2].1["resetsAt"], "2026-11-27T20:30:00Z");
        assert_eq!(
            before_reply[2].1["message"],
            "Antigravity usage limit reached. Resets at 2026-11-27 20:30 UTC (in 2h 30m)."
        );

        peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
            .await;

        let err = receipt
            .completion()
            .await
            .expect_err("quota chunk settles turn as UsageLimitReached");
        assert!(matches!(
            err,
            AntigravityRuntimeError::UsageLimitReached {
                resets_at: Some(ref at),
                ..
            } if at == "2026-11-27T20:30:00Z"
        ));

        let after_reply = events_until(&runtime, "turn.completed").await;
        assert_eq!(
            types(&after_reply),
            ["turn.completed"],
            "no duplicate runtime.warning when prompt reply adds no new reset time"
        );
        let completed = &after_reply[0].1;
        assert_eq!(completed["state"], "failed");
        assert_eq!(completed["stopReason"], "usage_limit");
        assert_eq!(completed["errorClass"], "provider_error");
        assert_eq!(completed["errorReason"], "usage_limit");
        assert_eq!(completed["resetsAt"], "2026-11-27T20:30:00Z");
    }

    // Case 2: chunk without reset time followed by prompt error WITH reset time upgrades via
    // runtime.warning and emits ONE turn.completed usage_limit.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ agent executor error: Error 429, RESOURCE_EXHAUSTED"
                },
            }),
        )
        .await;
        let initial = events_until(&runtime, "runtime.warning").await;
        assert_eq!(types(&initial), ["turn.started", "runtime.warning"]);
        assert_eq!(initial[1].1["usageLimit"], true);
        assert!(initial[1].1.get("resetsAt").is_none());

        peer.fail(&prompt, -32603, "RESOURCE_EXHAUSTED: retry in 56.5s")
            .await;

        let err = receipt
            .completion()
            .await
            .expect_err("quota chunk + prompt error fails once");
        assert_eq!(err.reason(), "usage_limit");

        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["runtime.warning", "turn.completed"]);
        assert_eq!(events[0].1["usageLimit"], true);
        assert_eq!(events[0].1["resetsAt"], "2026-11-27T18:00:56.500Z");
        assert_eq!(
            events[0].1["message"],
            "Antigravity usage limit reached. Resets at 2026-11-27 18:00:57 UTC (in 57s)."
        );
        assert_eq!(events[1].1["stopReason"], "usage_limit");
        assert_eq!(events[1].1["resetsAt"], "2026-11-27T18:00:56.500Z");
    }

    // Case 3: CLI hangs after emitting a quota chunk and user presses Stop (cancel grace expires):
    // the usage-limit notice ALREADY reached chat immediately on chunk arrival.
    {
        let mut opts = options("full-access");
        opts.cancel_grace = Duration::from_millis(30);
        let (runtime, mut peer) = started_with(opts, "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (receipt, _prompt) = begin_turn(&runtime, &mut peer).await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ Individual quota reached. Resets in 45m."
                },
            }),
        )
        .await;
        let warning_events = events_until(&runtime, "runtime.warning").await;
        assert_eq!(types(&warning_events), ["turn.started", "runtime.warning"]);
        assert_eq!(warning_events[1].1["usageLimit"], true);

        runtime
            .interrupt_turn(Some(&receipt.turn_id))
            .await
            .expect("interrupt_turn");
        let _ = peer.expect("session/cancel").await;
        let cancelled = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&cancelled), ["turn.completed"]);
        assert_eq!(cancelled[0].1["state"], "cancelled");
    }

    // Case 4: ordinary prose & non-anchored ⚠ text stream normally as content.delta.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ If you see \"Individual quota reached\", switch models."
                },
            }),
        )
        .await;
        peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
            .await;

        receipt
            .completion()
            .await
            .expect("normal prose completes normally");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(
            types(&events),
            ["turn.started", "content.delta", "turn.completed"]
        );
        assert_eq!(
            events[1].1["delta"],
            "⚠ If you see \"Individual quota reached\", switch models."
        );
        assert_eq!(events[2].1["state"], "completed");
    }
}

#[tokio::test]
async fn superseded_prompt_quota_chunk_does_not_fail_healthy_steer_but_restores_on_steer_rejection()
{
    // Subcase A: Prompt 1 emits a quota chunk while Prompt 2 steer is in flight; Prompt 2 streams
    // normally and finishes with end_turn -> turn completes cleanly as `completed` without any
    // usage-limit warning or failure.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "initial reply" },
            }),
        )
        .await;
        let _ = events_until(&runtime, "content.delta").await;
        first_receipt.accepted().await.expect("first accepted");

        let steer_receipt = runtime
            .steer_turn(Some("steer prompt"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let second_prompt = peer.expect("session/prompt").await;

        // Prompt 1 emits a quota chunk BEFORE its wire reply, then ends.
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ Individual quota reached. Resets in 2h30m0s."
                },
            }),
        )
        .await;
        peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
            .await;

        // Prompt 2 streams normally and completes cleanly.
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "steered answer" },
            }),
        )
        .await;
        peer.reply(&second_prompt, json!({ "stopReason": "end_turn" }))
            .await;

        steer_receipt
            .completion()
            .await
            .expect("healthy steer must succeed");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["content.delta", "turn.completed"]);
        assert_eq!(events[0].1["delta"], "steered answer");
        assert_eq!(events[1].1["state"], "completed");
    }

    // Subcase B: Prompt 1 emits a quota chunk while Prompt 2 steer is in flight, then Prompt 2 is
    // rejected -> Prompt 1's quota notice is restored and published!
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "initial reply" },
            }),
        )
        .await;
        let _ = events_until(&runtime, "content.delta").await;
        first_receipt.accepted().await.expect("first accepted");

        let steer_receipt = runtime
            .steer_turn(Some("rejected steer"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let second_prompt = peer.expect("session/prompt").await;

        // Prompt 1 emits a quota chunk while Prompt 2 is in flight.
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ Individual quota reached. Resets in 45m."
                },
            }),
        )
        .await;
        // Prompt 2 is rejected: Prompt 1 regains ownership and publishes its notice.
        peer.fail(&second_prompt, -32602, "steer rejected").await;
        assert!(steer_receipt.accepted().await.is_err());

        let restored_warning = events_until(&runtime, "runtime.warning").await;
        assert_eq!(types(&restored_warning), ["runtime.warning"]);
        assert_eq!(restored_warning[0].1["usageLimit"], true);
        assert_eq!(restored_warning[0].1["resetsAt"], "2026-11-27T18:45:00Z");

        peer.reply(&first_prompt, json!({ "stopReason": "end_turn" }))
            .await;
        let completion_events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&completion_events), ["turn.completed"]);
        assert_eq!(completion_events[0].1["state"], "failed");
        assert_eq!(completion_events[0].1["stopReason"], "usage_limit");
    }
}

#[tokio::test]
async fn set_config_option_resource_exhausted_stays_mode_unavailable_not_usage_limit() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let task = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.set_runtime_mode("full-access").await }
    });
    let write = peer.expect("session/set_config_option").await;
    peer.fail(&write, -32603, "Error 429: RESOURCE_EXHAUSTED")
        .await;
    let error = task
        .await
        .expect("task joined")
        .expect_err("mode write must fail");
    assert!(
        matches!(error, AntigravityRuntimeError::ModeUnavailable { ref mode } if mode == "auto"),
        "mode write RESOURCE_EXHAUSTED must stay ModeUnavailable, got {error:?}"
    );
}

#[tokio::test]
async fn prompt_quota_error_after_update_publishes_warning_and_pre_update_classifies_once() {
    // Subcase A: ordinary usage_update accepts delivery, then session/prompt returns
    // RESOURCE_EXHAUSTED -> runtime emits runtime.warning so turn history keeps the notice.
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "usage_update",
                "used": 1_000,
                "size": 100_000,
            }),
        )
        .await;
        let _ = events_until(&runtime, "thread.token-usage.updated").await;
        peer.fail(&prompt, -32603, "RESOURCE_EXHAUSTED: retry in 45m")
            .await;

        let err = receipt
            .completion()
            .await
            .expect_err("prompt quota error fails turn");
        assert_eq!(err.reason(), "usage_limit");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["runtime.warning", "turn.completed"]);
        assert_eq!(events[0].1["usageLimit"], true);
        assert_eq!(events[0].1["resetsAt"], "2026-11-27T18:45:00Z");
        assert_eq!(events[1].1["stopReason"], "usage_limit");
    }

    // Subcase B: pre-update quota rejection classifies ONCE even if the clock advances on every
    // read, so receipt.accepted() and turn.completed carry the exact same message.
    {
        use std::sync::atomic::{AtomicU64, Ordering};
        let (runtime, mut peer) = started("full-access", "auto").await;
        let tick = Arc::new(AtomicU64::new(0));
        let tick_for_clock = Arc::clone(&tick);
        runtime.set_clock_for_test(move || {
            let secs = tick_for_clock.fetch_add(1, Ordering::SeqCst) as i64;
            fixed_clock() + time::Duration::seconds(secs)
        });
        let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;
        peer.fail(&prompt, -32603, "RESOURCE_EXHAUSTED: retry in 45m")
            .await;

        let accepted_err = receipt
            .accepted()
            .await
            .expect_err("pre-update quota error rejects delivery");
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["turn.started", "turn.completed"]);
        assert_eq!(
            events[1].1["errorMessage"],
            accepted_err.to_string(),
            "delivery rejection and turn.completed must share one classification timestamp"
        );
    }

    // Subcase C: Prompt 1 emits quota chunk during steer, both prompts hang, and cancel-grace
    // expires -> unpublished Prompt 1 quota notice is published before turn.completed(cancelled).
    {
        let mut opts = options("full-access");
        opts.cancel_grace = Duration::from_millis(30);
        let (runtime, mut peer) = started_with(opts, "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (first_receipt, _first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "initial reply" },
            }),
        )
        .await;
        let _ = events_until(&runtime, "content.delta").await;
        first_receipt.accepted().await.expect("first accepted");

        let _steer_receipt = runtime
            .steer_turn(Some("hanging steer"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let _second_prompt = peer.expect("session/prompt").await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ Individual quota reached. Resets in 45m."
                },
            }),
        )
        .await;
        // Wait for the reader task to process Prompt 1's quota chunk before the user presses Stop.
        let _ = runtime.inner.connection.barrier().await;
        runtime
            .interrupt_turn(Some(&turn_id))
            .await
            .expect("interrupt_turn");
        let _ = peer.expect("session/cancel").await;
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["runtime.warning", "turn.completed"]);
        assert_eq!(events[0].1["usageLimit"], true);
        assert_eq!(events[0].1["resetsAt"], "2026-11-27T18:45:00Z");
        assert_eq!(events[1].1["state"], "cancelled");
    }

    // Subcase D: Prompt 1 emits quota chunk and returns `cancelled`, then steer is rejected ->
    // rejected-steer settlement still publishes the quota warning before turn.completed(cancelled).
    {
        let (runtime, mut peer) = started("full-access", "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "initial reply" },
            }),
        )
        .await;
        let _ = events_until(&runtime, "content.delta").await;
        first_receipt.accepted().await.expect("first accepted");

        let steer_receipt = runtime
            .steer_turn(Some("rejected steer"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let second_prompt = peer.expect("session/prompt").await;

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "⚠ Individual quota reached. Resets in 45m."
                },
            }),
        )
        .await;
        peer.reply(&first_prompt, json!({ "stopReason": "cancelled" }))
            .await;
        let _ = runtime.inner.connection.barrier().await;
        peer.fail(&second_prompt, -32602, "steer rejected").await;
        assert!(steer_receipt.accepted().await.is_err());

        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["runtime.warning", "turn.completed"]);
        assert_eq!(events[0].1["usageLimit"], true);
        assert_eq!(events[0].1["resetsAt"], "2026-11-27T18:45:00Z");
        assert_eq!(events[1].1["state"], "cancelled");
    }

    // Subcase E: Accepted Prompt 1 fails with a prompt-only quota error (no chunk) while steer is
    // pending, then cancel-grace expires -> settled quota error is published via runtime.warning.
    {
        let mut opts = options("full-access");
        opts.cancel_grace = Duration::from_millis(30);
        let (runtime, mut peer) = started_with(opts, "auto").await;
        runtime.set_clock_for_test(fixed_clock);
        let (first_receipt, first_prompt) = begin_turn(&runtime, &mut peer).await;
        let turn_id = first_receipt.turn_id.clone();

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "usage_update",
                "used": 1_000,
                "size": 100_000,
            }),
        )
        .await;
        let _ = events_until(&runtime, "thread.token-usage.updated").await;
        first_receipt
            .accepted
            .await
            .expect("accepted channel")
            .expect("first accepted");

        let _steer_receipt = runtime
            .steer_turn(Some("hanging steer"), Vec::new(), &turn_id)
            .await
            .expect("steer written");
        let _second_prompt = peer.expect("session/prompt").await;

        peer.fail(&first_prompt, -32603, "RESOURCE_EXHAUSTED: retry in 45m")
            .await;
        let _ = first_receipt.completion.await;
        runtime
            .interrupt_turn(Some(&turn_id))
            .await
            .expect("interrupt_turn");
        let _ = peer.expect("session/cancel").await;
        let events = events_until(&runtime, "turn.completed").await;
        assert_eq!(types(&events), ["runtime.warning", "turn.completed"]);
        assert_eq!(events[0].1["usageLimit"], true);
        assert_eq!(events[0].1["resetsAt"], "2026-11-27T18:45:00Z");
        assert_eq!(events[1].1["state"], "cancelled");
    }
}

#[tokio::test]
async fn elicitation_form_mode_normalizes_schema_maps_dispositions_and_enforces_guards() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;
    let turn_id = receipt.turn_id.clone();

    // 1. Multi-field form: titled single-select oneOf, multi-select items.anyOf, boolean, integer, freeform string.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-1",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Configure deployment",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "title": "Target",
                        "description": "Where should this deploy?",
                        "oneOf": [
                            { "const": "staging_eu", "title": "Staging (Recommended)", "description": "Safe pre-prod" },
                            { "const": "prod_us", "title": "Production", "description": "Live traffic" }
                        ]
                    },
                    "checks": {
                        "type": "array",
                        "title": "Checks",
                        "description": "Which checks should run?",
                        "items": {
                            "anyOf": [
                                { "const": "lint", "title": "Lint" },
                                { "const": "e2e", "title": "End-to-end" }
                            ]
                        }
                    },
                    "dryRun": {
                        "type": "boolean",
                        "title": "Dry run",
                        "description": "Preview without applying?"
                    },
                    "retries": {
                        "type": "integer",
                        "title": "Retries",
                        "description": "How many retries?"
                    },
                    "notes": {
                        "type": "string",
                        "title": "Notes",
                        "description": "Optional release note"
                    }
                },
                "required": ["target"]
            }
        }
    }))
    .await;

    let requested = loop {
        let event = next_event(&runtime).await;
        if event.event_type == "user-input.requested" {
            break event;
        }
    };
    assert_eq!(requested.event_type, "user-input.requested");
    let request_id = requested
        .request_id
        .clone()
        .expect("elicitation request id");
    let questions = requested.payload["questions"]
        .as_array()
        .expect("questions array");
    assert_eq!(questions.len(), 5);
    let target_q = questions.iter().find(|q| q["id"] == "target").unwrap();
    assert_eq!(target_q["question"], "Where should this deploy?");
    assert_eq!(target_q["multiSelect"], false);
    assert_eq!(target_q["options"][0]["label"], "Staging (Recommended)");
    let checks_q = questions.iter().find(|q| q["id"] == "checks").unwrap();
    assert_eq!(checks_q["multiSelect"], true);
    assert_eq!(checks_q["options"].as_array().unwrap().len(), 2);
    let dry_run_q = questions.iter().find(|q| q["id"] == "dryRun").unwrap();
    assert_eq!(dry_run_q["options"][0]["label"], "Yes");
    assert_eq!(dry_run_q["options"][0]["description"], "True");
    assert_eq!(dry_run_q["options"][1]["label"], "No");
    assert_eq!(dry_run_q["options"][1]["description"], "False");

    // Partial Skipped missing required field `target` is rejected and keeps the elicitation open.
    let missing_required = runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({ "notes": "Only optional field" }),
            crate::provider::UserInputResponseDisposition::Skipped,
        )
        .await
        .expect_err("partial skip without required field must fail validation");
    assert_eq!(missing_required.reason(), "invalid_user_input_answer");

    // Out-of-schema custom text on a constrained enum field is rejected and keeps the form open.
    let invalid_enum = runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({ "target": "not-an-option" }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect_err("out-of-schema enum choice must fail validation");
    assert_eq!(invalid_enum.reason(), "invalid_user_input_answer");

    // Permission endpoint must not cross-wire onto a pending elicitation.
    let wrong_kind = runtime
        .respond_to_request(&request_id, "accept")
        .await
        .expect_err("respond_to_request must reject elicitation id");
    assert!(matches!(
        wrong_kind,
        AntigravityRuntimeError::PendingRequestNotFound { .. }
    ));

    // Duplicate wire_id is refused with -32600 while the first elicitation stays pending.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-1",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Duplicate",
            "requestedSchema": {
                "type": "object",
                "properties": { "x": { "type": "string" } }
            }
        }
    }))
    .await;
    let dup_reply = peer.next().await;
    assert_eq!(dup_reply["id"], "elicit-1");
    assert_eq!(dup_reply["error"]["code"], -32600);

    // Non-numeric integer input returns validation error and keeps the elicitation retryable.
    let bad_int = runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({ "retries": "not-a-number" }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect_err("invalid integer must fail validation");
    assert_eq!(bad_int.reason(), "invalid_user_input_answer");

    // Valid answer coerces labels back to const values and primitive types.
    runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({
                "target": "Staging (Recommended)",
                "checks": ["Lint", "End-to-end"],
                "dryRun": "Yes",
                "retries": "3",
                "notes": "Ship tonight"
            }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect("accept elicitation");
    let wire_accept = peer.next().await;
    assert_eq!(wire_accept["id"], "elicit-1");
    assert_eq!(wire_accept["result"]["action"], "accept");
    assert_eq!(
        wire_accept["result"]["content"],
        json!({
            "target": "staging_eu",
            "checks": ["lint", "e2e"],
            "dryRun": true,
            "retries": 3,
            "notes": "Ship tonight"
        })
    );
    let resolved = next_event(&runtime).await;
    assert_eq!(resolved.event_type, "user-input.resolved");
    assert_eq!(resolved.payload["disposition"], "answered");
    assert_eq!(
        resolved.payload["questions"].as_array().map(Vec::len),
        Some(5)
    );

    // 2. Skip-all sends action "decline" and emits disposition "skipped".
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-2",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Pick a color",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "color": { "type": "string", "enum": ["red", "blue"] }
                }
            }
        }
    }))
    .await;
    let req2 = next_event(&runtime).await;
    let req2_id = req2.request_id.expect("req2 id");
    assert_eq!(req2.payload["questions"][0]["question"], "Pick a color");
    runtime
        .respond_to_user_input_with_disposition(
            &req2_id,
            json!({}),
            crate::provider::UserInputResponseDisposition::Skipped,
        )
        .await
        .expect("skip elicitation");
    let wire_decline = peer.next().await;
    assert_eq!(wire_decline["id"], "elicit-2");
    assert_eq!(wire_decline["result"], json!({ "action": "decline" }));
    let res2 = next_event(&runtime).await;
    assert_eq!(res2.event_type, "user-input.resolved");
    assert_eq!(res2.payload["disposition"], "skipped");

    // 3. Cancel sends action "cancel" and emits disposition "cancelled".
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-3",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Confirm branch",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "branch": { "type": "string" }
                }
            }
        }
    }))
    .await;
    let req3 = next_event(&runtime).await;
    let req3_id = req3.request_id.expect("req3 id");
    runtime
        .respond_to_user_input_with_disposition(
            &req3_id,
            json!({}),
            crate::provider::UserInputResponseDisposition::Cancelled,
        )
        .await
        .expect("cancel elicitation");
    let wire_cancel = peer.next().await;
    assert_eq!(wire_cancel["id"], "elicit-3");
    assert_eq!(wire_cancel["result"], json!({ "action": "cancel" }));
    let res3 = next_event(&runtime).await;
    assert_eq!(res3.event_type, "user-input.resolved");
    assert_eq!(res3.payload["disposition"], "cancelled");

    // 4. Unsupported/missing/malformed modes ("url", omitted, null, numeric) are rejected with -32602.
    for (bad_id, bad_params) in [
        (
            "elicit-url",
            json!({
                "sessionId": SESSION,
                "mode": "url",
                "message": "Open browser",
                "url": "https://example.test/auth"
            }),
        ),
        (
            "elicit-missing-mode",
            json!({
                "sessionId": SESSION,
                "message": "Missing mode",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "x": { "type": "string" } }
                }
            }),
        ),
        (
            "elicit-numeric-mode",
            json!({
                "sessionId": SESSION,
                "mode": 42,
                "message": "Numeric mode",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "x": { "type": "string" } }
                }
            }),
        ),
    ] {
        peer.send(json!({
            "jsonrpc": "2.0",
            "id": bad_id,
            "method": "elicitation/create",
            "params": bad_params
        }))
        .await;
        let mode_err = peer.next().await;
        assert_eq!(mode_err["id"], bad_id);
        assert_eq!(mode_err["error"]["code"], -32602);
    }

    // 5. Secret/password field is auto-declined with runtime.warning.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-secret",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Enter token",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "apiKey": { "type": "string", "format": "password" }
                }
            }
        }
    }))
    .await;
    let secret_reply = peer.next().await;
    assert_eq!(secret_reply["id"], "elicit-secret");
    assert_eq!(secret_reply["result"], json!({ "action": "decline" }));
    let warning = next_event(&runtime).await;
    assert_eq!(warning.event_type, "runtime.warning");

    // 6. Interrupting the turn while an elicitation is pending answers "cancel" and emits user-input.expired.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-open",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Pending during cancel",
            "requestedSchema": {
                "type": "object",
                "properties": { "choice": { "type": "string" } }
            }
        }
    }))
    .await;
    let req_open = next_event(&runtime).await;
    let req_open_id = req_open.request_id.expect("open id");
    runtime
        .interrupt_turn(Some(&turn_id))
        .await
        .expect("interrupt");
    let cancel_msg = peer.next().await;
    assert_eq!(cancel_msg["id"], "elicit-open");
    assert_eq!(cancel_msg["result"], json!({ "action": "cancel" }));
    let _ = peer.expect("session/cancel").await;
    let expired = next_event(&runtime).await;
    assert_eq!(expired.event_type, "user-input.expired");
    assert_eq!(expired.request_id.as_deref(), Some(req_open_id.as_str()));

    peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
        .await;
    let _ = receipt.completion.await;
}

#[tokio::test]
async fn elicitation_form_auto_declines_during_autonomous_code_review() {
    let mut opts = options("full-access");
    opts.code_review = true;
    let (runtime, mut peer) = started_with(opts, "auto").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-review",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Should I skip tests?",
            "requestedSchema": {
                "type": "object",
                "properties": { "skip": { "type": "boolean" } }
            }
        }
    }))
    .await;
    let reply = peer.next().await;
    assert_eq!(reply["id"], "elicit-review");
    assert_eq!(reply["result"], json!({ "action": "decline" }));
    assert!(runtime.pending_request_ids().await.is_empty());

    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    receipt.completion.await.expect("receipt").expect("turn ok");
}

#[tokio::test]
async fn elicitation_disambiguates_duplicate_titles_enforces_bounds_and_cancels_on_turn_end() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

    // Duplicate `oneOf` display titles must disambiguate so choosing the second sends `production`.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-dup-titles",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Choose target",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "env": {
                        "type": "string",
                        "title": "Environment",
                        "oneOf": [
                            { "const": "staging", "title": "Deploy", "description": "Pre-prod" },
                            { "const": "production", "title": "Deploy", "description": "Live" }
                        ]
                    },
                    "count": {
                        "type": "integer",
                        "title": "Count",
                        "minimum": 1,
                        "maximum": 5
                    }
                },
                "required": ["env", "count"]
            }
        }
    }))
    .await;
    let requested = loop {
        let event = next_event(&runtime).await;
        if event.event_type == "user-input.requested" {
            break event;
        }
    };
    let request_id = requested.request_id.expect("request id");
    let questions = requested.payload["questions"].as_array().unwrap();
    let env_q = questions.iter().find(|q| q["id"] == "env").unwrap();
    let second_label = env_q["options"][1]["label"].as_str().unwrap().to_owned();
    assert_ne!(
        env_q["options"][0]["label"], env_q["options"][1]["label"],
        "duplicate display titles must be disambiguated"
    );

    // Out-of-bounds integer fails validation and keeps the elicitation pending.
    let out_of_bounds = runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({ "env": second_label, "count": "9" }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect_err("count above maximum must fail validation");
    assert_eq!(out_of_bounds.reason(), "invalid_user_input_answer");

    // Valid answer sends `production` (second choice) and `3`.
    runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({ "env": second_label, "count": "3" }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect("valid answer succeeds");
    let accept = peer.next().await;
    assert_eq!(accept["id"], "elicit-dup-titles");
    assert_eq!(
        accept["result"],
        json!({ "action": "accept", "content": { "env": "production", "count": 3 } })
    );
    let _ = next_event(&runtime).await;

    // Prompt completion on a live connection sends `action: "cancel"` for any outstanding form.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-end-turn",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Still open when turn ends",
            "requestedSchema": {
                "type": "object",
                "properties": { "note": { "type": "string" } }
            }
        }
    }))
    .await;
    let open = next_event(&runtime).await;
    assert_eq!(open.event_type, "user-input.requested");
    let open_id = open.request_id.expect("open id");

    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    let cancel_on_end = peer.next().await;
    assert_eq!(cancel_on_end["id"], "elicit-end-turn");
    assert_eq!(cancel_on_end["result"], json!({ "action": "cancel" }));

    let expired = next_event(&runtime).await;
    assert_eq!(expired.event_type, "user-input.expired");
    assert_eq!(expired.request_id.as_deref(), Some(open_id.as_str()));
    receipt.completion.await.expect("receipt").expect("turn ok");
}

#[tokio::test]
async fn elicitation_folds_companion_other_fields_and_routes_custom_answers() {
    let (runtime, mut peer) = started("approval-required", "default").await;
    let (receipt, prompt) = begin_turn(&runtime, &mut peer).await;

    // Exact wire shape emitted by live `agy 1.5.18` for `ask_question`.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-agy-live",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "toolCallId": "call_123",
            "mode": "form",
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "Which coffee style would you like?",
                        "oneOf": [
                            { "const": "1", "title": "(Recommended) Espresso" },
                            { "const": "2", "title": "Latte" }
                        ]
                    },
                    "q1_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: Which coffee style would you like?"
                    },
                    "q2": {
                        "type": "array",
                        "title": "Which toppings would you like?",
                        "items": {
                            "anyOf": [
                                { "const": "1", "title": "Cinnamon" },
                                { "const": "2", "title": "Cocoa" }
                            ]
                        }
                    },
                    "q2_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: Which toppings would you like?"
                    }
                }
            }
        }
    }))
    .await;

    let requested = loop {
        let event = next_event(&runtime).await;
        if event.event_type == "user-input.requested" {
            break event;
        }
    };
    let request_id = requested.request_id.expect("request id");
    let questions = requested.payload["questions"].as_array().unwrap();
    assert_eq!(questions.len(), 2, "companion _other fields must be folded");
    assert_eq!(questions[0]["id"], "q1");
    assert_eq!(questions[0]["header"], "Question 1");
    assert_eq!(
        questions[0]["question"],
        "Which coffee style would you like?"
    );
    assert_eq!(questions[1]["id"], "q2");
    assert_eq!(questions[1]["multiSelect"], true);

    runtime
        .respond_to_user_input_with_disposition(
            &request_id,
            json!({
                "q1": "Cold brew with oat milk",
                "q2": ["Cinnamon", "Cardamom"]
            }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect("custom answers route to companion _other keys");

    let wire = peer.next().await;
    assert_eq!(wire["id"], "elicit-agy-live");
    assert_eq!(
        wire["result"],
        json!({
            "action": "accept",
            "content": {
                "q1_other": "Cold brew with oat milk",
                "q2": ["1"],
                "q2_other": "Cardamom"
            }
        })
    );
    let resolved = next_event(&runtime).await;
    assert_eq!(resolved.event_type, "user-input.resolved");
    assert_eq!(resolved.payload["disposition"], "answered");

    // Password-marked array items are declined as secrets without opening a card.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-secret-array",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Enter tokens",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "tokens": {
                        "type": "array",
                        "items": { "type": "string", "format": "password" }
                    }
                }
            }
        }
    }))
    .await;
    let secret_reply = peer.next().await;
    assert_eq!(secret_reply["id"], "elicit-secret-array");
    assert_eq!(secret_reply["result"], json!({ "action": "decline" }));
    let warning = next_event(&runtime).await;
    assert_eq!(warning.event_type, "runtime.warning");

    // 64-bit integer maximum bound keeps exact i64 precision beyond 2^53.
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": "elicit-big-int",
        "method": "elicitation/create",
        "params": {
            "sessionId": SESSION,
            "mode": "form",
            "message": "Big number",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "big": {
                        "type": "integer",
                        "maximum": 9007199254740992_i64
                    }
                },
                "required": ["big"]
            }
        }
    }))
    .await;
    let big_req = next_event(&runtime).await;
    let big_req_id = big_req.request_id.expect("big req id");
    let too_big = runtime
        .respond_to_user_input_with_disposition(
            &big_req_id,
            json!({ "big": "9007199254740993" }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect_err("9007199254740993 exceeds 9007199254740992");
    assert_eq!(too_big.reason(), "invalid_user_input_answer");
    runtime
        .respond_to_user_input_with_disposition(
            &big_req_id,
            json!({ "big": "9007199254740992" }),
            crate::provider::UserInputResponseDisposition::Answered,
        )
        .await
        .expect("exact max i64 passes");
    let big_wire = peer.next().await;
    assert_eq!(big_wire["id"], "elicit-big-int");
    assert_eq!(
        big_wire["result"],
        json!({ "action": "accept", "content": { "big": 9007199254740992_i64 } })
    );
    let _ = next_event(&runtime).await;

    peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
        .await;
    receipt.completion.await.expect("receipt").expect("turn ok");
}

#[tokio::test]
async fn antigravity_large_tool_update_under_8mib_completes_normally() {
    let (runtime, mut peer) = started("full-access", "auto").await;
    let receipt = runtime
        .send_turn_with_receipt(Some("write big file"), Vec::new())
        .await
        .expect("prompt written");
    let prompt = peer.expect("session/prompt").await;

    let big_args = "A".repeat(2 * 1024 * 1024 + 64 * 1024);
    let big_line = format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION}\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"big-call-1\",\"kind\":\"edit\",\"title\":\"Write large file\",\"status\":\"completed\",\"args\":{{\"content\":\"{big_args}\"}}}}}}}}\n"
    );
    let reply_line = format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION}\",\"update\":{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"text\",\"text\":\"Done\"}}}}}}}}\n{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
        prompt["id"]
    );
    let mut output = peer.output;
    let writer = tokio::spawn(async move {
        output
            .write_all(big_line.as_bytes())
            .await
            .expect("big line write");
        output
            .write_all(reply_line.as_bytes())
            .await
            .expect("reply write");
        output
    });

    let events = events_until(&runtime, "turn.completed").await;
    let _output = writer.await.expect("writer task");
    receipt
        .completion()
        .await
        .expect("turn should complete cleanly");
    assert!(
        events.iter().any(|(kind, payload)| {
            kind == "item.completed"
                && payload["itemId"] == "big-call-1"
                && payload["itemType"] == "file_change"
                && payload["status"] == "completed"
        }),
        "expected big tool_call_update to project cleanly: {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|(kind, payload)| kind == "content.delta" && payload["delta"] == "Done"),
        "expected final answer delta: {events:?}"
    );
}

#[tokio::test]
async fn antigravity_oversized_session_update_warns_filters_and_settles_open_tools_at_turn_end() {
    let (stdout, output) = duplex(1 << 16);
    let (requests, stdin) = duplex(1 << 16);
    let (stderr_reader, stderr) = duplex(4096);
    let (connection, incoming) = AcpJsonRpcConnection::spawn(
        stdout,
        stdin,
        stderr_reader,
        AcpConnectionConfig {
            max_stdout_line_bytes: 2048,
            max_stderr_line_bytes: 4096,
            ..AcpConnectionConfig::default()
        },
    );
    let runtime = AntigravitySessionRuntime::new(options("full-access"), connection, incoming);
    let mut peer = Peer {
        requests: BufReader::new(requests).lines(),
        output,
        stderr,
    };
    let start = spawn_start(&runtime);
    let init = peer.expect("initialize").await;
    peer.reply(&init, initialize_result("1.5.13", 1, all_capabilities()))
        .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    finish(start).await.expect("started");
    assert_eq!(next_event(&runtime).await.event_type, "session.started");
    assert_eq!(next_event(&runtime).await.event_type, "thread.started");

    // Turn 1: recovered toolCallId, foreign-session skip ignored, real terminal update suppresses duplicate.
    {
        let receipt = runtime
            .send_turn_with_receipt(Some("run tools"), Vec::new())
            .await
            .expect("prompt 1");
        let prompt = peer.expect("session/prompt").await;
        let _ = next_event(&runtime).await; // turn.started

        // Open pending tool-1, in-progress tool-2, and in-progress tool-3 (which will finish normally later).
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tool-1",
                "kind": "edit",
                "title": "Edit notes.txt",
                "status": "pending",
            }),
        )
        .await;
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tool-2",
                "kind": "execute",
                "title": "Run build",
                "status": "in_progress",
            }),
        )
        .await;
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "tool-3",
                "kind": "read",
                "title": "Read README",
                "status": "in_progress",
            }),
        )
        .await;
        let _ = next_event(&runtime).await;
        let _ = next_event(&runtime).await;
        let _ = next_event(&runtime).await;

        // Foreign session oversized update MUST be ignored completely (no warning, no settlement).
        let foreign_skip = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"foreign-session\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-2\",\"args\":\"{}\"}}}}}}\n",
            "x".repeat(3000)
        );
        peer.output
            .write_all(foreign_skip.as_bytes())
            .await
            .expect("foreign skip write");

        // Oversized update for tool-1 (toolCallId in prefix) and tool-3 (toolCallId in prefix).
        let skip_tool_1 = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION}\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-1\",\"args\":\"{}\"}}}}}}\n",
            "y".repeat(3000)
        );
        let skip_tool_3 = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION}\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-3\",\"args\":\"{}\"}}}}}}\n",
            "z".repeat(3000)
        );
        peer.output
            .write_all(skip_tool_1.as_bytes())
            .await
            .expect("skip tool-1 write");
        peer.output
            .write_all(skip_tool_3.as_bytes())
            .await
            .expect("skip tool-3 write");

        // Warnings arrive without prematurely settling tool-1 or tool-3 mid-turn.
        let warn1 = next_event(&runtime).await;
        assert_eq!(warn1.event_type, "runtime.warning");
        assert_eq!(
            warn1.payload["message"],
            "Skipped an oversized update; the turn continued."
        );
        assert_eq!(warn1.payload["toolCallId"], "tool-1");
        let warn3 = next_event(&runtime).await;
        assert_eq!(warn3.event_type, "runtime.warning");
        assert_eq!(warn3.payload["toolCallId"], "tool-3");
        assert!(
            timeout(Duration::from_millis(80), runtime.next_event())
                .await
                .is_err(),
            "tools must stay open mid-turn after a skipped oversized update"
        );

        // Real terminal update for tool-3 arrives later; turn-end settlement must NOT duplicate it.
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tool-3",
                "kind": "read",
                "title": "Read README",
                "status": "completed",
            }),
        )
        .await;
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Finished turn 1" },
            }),
        )
        .await;
        peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
            .await;

        let tail = events_until(&runtime, "turn.completed").await;
        receipt.completion().await.expect("turn 1 ok");

        let completed_items: Vec<&Value> = tail
            .iter()
            .filter(|(kind, _)| kind == "item.completed")
            .map(|(_, payload)| payload)
            .collect();
        // tool-3 completed once (real terminal update), tool-1 settled once at turn end,
        // tool-2 was never skipped (only foreign session mentioned it) so it was not synthetically settled.
        assert_eq!(
            completed_items
                .iter()
                .filter(|p| p["itemId"] == "tool-1")
                .count(),
            1,
            "expected tool-1 settled once at turn end: {tail:?}"
        );
        let settled_1 = completed_items
            .iter()
            .find(|p| p["itemId"] == "tool-1")
            .unwrap();
        assert_eq!(settled_1["itemType"], "file_change");
        assert_eq!(settled_1["detail"], "Edit notes.txt");
        assert_eq!(settled_1["status"], "completed");
        assert_eq!(
            completed_items
                .iter()
                .filter(|p| p["itemId"] == "tool-3")
                .count(),
            1,
            "real terminal update for tool-3 must not be duplicated at turn end: {tail:?}"
        );
        assert_eq!(
            completed_items
                .iter()
                .filter(|p| p["itemId"] == "tool-2")
                .count(),
            0,
            "foreign-session skip must not settle tool-2: {tail:?}"
        );
    }

    // Turn 2: toolCallId appears PAST the 4 KiB prefix cut -> warning omits toolCallId and
    // ALL still-open tools on that turn settle once after barrier before turn.completed.
    {
        let receipt = runtime
            .send_turn_with_receipt(Some("run unknown skip"), Vec::new())
            .await
            .expect("prompt 2");
        let prompt = peer.expect("session/prompt").await;
        let _ = next_event(&runtime).await; // turn.started

        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "late-tool-a",
                "kind": "edit",
                "title": "Patch file A",
                "status": "pending",
            }),
        )
        .await;
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "late-tool-b",
                "kind": "execute",
                "title": "Run tests",
                "status": "in_progress",
            }),
        )
        .await;
        let _ = next_event(&runtime).await;
        let _ = next_event(&runtime).await;

        let past_prefix = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION}\",\"update\":{{\"args\":\"{}\",\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"late-tool-b\"}}}}}}\n",
            "p".repeat(5000)
        );
        peer.output
            .write_all(past_prefix.as_bytes())
            .await
            .expect("past-prefix write");
        peer.reply(&prompt, json!({ "stopReason": "end_turn" }))
            .await;

        let tail = events_until(&runtime, "turn.completed").await;
        receipt.completion().await.expect("turn 2 ok");
        let warning = tail
            .iter()
            .find(|(kind, _)| kind == "runtime.warning")
            .expect("warning for past-4kib skip");
        assert_eq!(
            warning.1["message"],
            "Skipped an oversized update; the turn continued."
        );
        assert!(
            warning.1.get("toolCallId").is_none(),
            "toolCallId past 4 KiB prefix must be omitted: {}",
            warning.1
        );
        let settled_ids: Vec<&str> = tail
            .iter()
            .filter(|(kind, _)| kind == "item.completed")
            .filter_map(|(_, payload)| payload["itemId"].as_str())
            .collect();
        assert_eq!(settled_ids, vec!["late-tool-a", "late-tool-b"]);
    }

    // Turn 3: cancelled turn ignores oversized notifications arriving after interrupt_turn.
    {
        let receipt = runtime
            .send_turn_with_receipt(Some("cancel me"), Vec::new())
            .await
            .expect("prompt 3");
        let prompt = peer.expect("session/prompt").await;
        let _ = next_event(&runtime).await; // turn.started
        peer.update(
            SESSION,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "cancel-tool",
                "kind": "execute",
                "title": "Long command",
                "status": "in_progress",
            }),
        )
        .await;
        let _ = next_event(&runtime).await;

        runtime.interrupt_turn(None).await.expect("interrupt");
        let _cancel = peer.expect("session/cancel").await;
        let late_skip = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"{SESSION}\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"cancel-tool\",\"args\":\"{}\"}}}}}}\n",
            "c".repeat(3000)
        );
        peer.output
            .write_all(late_skip.as_bytes())
            .await
            .expect("late skip write");
        peer.reply(&prompt, json!({ "stopReason": "cancelled" }))
            .await;
        let tail = events_until(&runtime, "turn.completed").await;
        receipt.completion().await.expect("cancelled turn");
        assert!(
            !tail
                .iter()
                .any(|(kind, _)| kind == "runtime.warning" || kind == "item.completed"),
            "cancelled turn must ignore late oversized updates and not emit synthetic completion: {tail:?}"
        );
    }
}

#[tokio::test]
async fn antigravity_fatal_line_too_long_emits_typed_reason_and_resumes_via_session_resume() {
    let (stdout, output) = duplex(1 << 16);
    let (requests, stdin) = duplex(1 << 16);
    let (stderr_reader, stderr) = duplex(4096);
    let (connection, incoming) = AcpJsonRpcConnection::spawn(
        stdout,
        stdin,
        stderr_reader,
        AcpConnectionConfig {
            max_stdout_line_bytes: 2048,
            max_stderr_line_bytes: 4096,
            ..AcpConnectionConfig::default()
        },
    );
    let runtime = AntigravitySessionRuntime::new(options("full-access"), connection, incoming);
    let mut peer = Peer {
        requests: BufReader::new(requests).lines(),
        output,
        stderr,
    };
    let start = spawn_start(&runtime);
    let init = peer.expect("initialize").await;
    peer.reply(&init, initialize_result("1.5.13", 1, all_capabilities()))
        .await;
    let new = peer.expect("session/new").await;
    peer.reply(&new, session_result(SESSION, standard_options("default")))
        .await;
    answer_mode(&mut peer, "auto").await;
    finish(start).await.expect("started");
    assert_eq!(next_event(&runtime).await.event_type, "session.started");
    assert_eq!(next_event(&runtime).await.event_type, "thread.started");

    let receipt = runtime
        .send_turn_with_receipt(Some("trigger fatal"), Vec::new())
        .await
        .expect("prompt written");
    let prompt = peer.expect("session/prompt").await;
    let oversized_response = format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"blob\":\"{}\"}}}}\n",
        prompt["id"],
        "r".repeat(4096)
    );
    peer.output
        .write_all(oversized_response.as_bytes())
        .await
        .expect("oversized response write");
    let err = receipt
        .completion()
        .await
        .expect_err("oversized response fails turn");
    assert_eq!(err.class(), "transport_error");
    assert_eq!(err.reason(), "line_too_long");

    let mut seen_completed = None;
    let mut seen_exited = None;
    while seen_completed.is_none() || seen_exited.is_none() {
        let event = next_event(&runtime).await;
        match event.event_type.as_str() {
            "turn.completed" => seen_completed = Some(event.payload),
            "session.exited" => seen_exited = Some(event.payload),
            _ => {}
        }
    }
    let completed = seen_completed.unwrap();
    let exited = seen_exited.unwrap();
    let expected_body = "The agent sent a single update larger than BiBCode's 8 MiB limit, so this turn stopped. Send your next message to continue.";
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

    // Characterization: fresh Antigravity runtime resumes via `session/resume` (not `session/load`).
    let mut resume_opts = options("full-access");
    resume_opts.resume_session_id = Some(SESSION.to_owned());
    let (resumed, mut peer2) = connect(resume_opts);
    let start2 = spawn_start(&resumed);
    let init2 = peer2.expect("initialize").await;
    peer2
        .reply(&init2, initialize_result("1.5.13", 1, all_capabilities()))
        .await;
    let resume_req = peer2.expect("session/resume").await;
    assert_eq!(resume_req["params"]["sessionId"], SESSION);
    peer2
        .reply(
            &resume_req,
            session_result(SESSION, standard_options("default")),
        )
        .await;
    answer_mode(&mut peer2, "auto").await;
    finish(start2).await.expect("resumed via session/resume");
}

#[tokio::test]
async fn acp_mcp_servers_forwarded_across_new_resume_load_when_http_capability_advertised() {
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct LogBuffer(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for LogBuffer {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogBuffer {
        type Writer = Self;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    let log_buffer = LogBuffer::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(log_buffer.clone())
        .with_max_level(tracing::Level::TRACE)
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);

    let bibcode_mcp = vec![json!({
        "type": "http",
        "name": "bibcode",
        "url": "http://127.0.0.1:4123/mcp",
        "headers": [{ "name": "Authorization", "value": "Bearer test-placeholder-token" }],
    })];

    // 1. session/new with camelCase mcpCapabilities.http: true
    let mut opts = options("full-access");
    opts.mcp_servers = bibcode_mcp.clone();
    let (runtime, mut peer) = connect(opts);
    let start = spawn_start(&runtime);
    let init = peer.expect("initialize").await;
    peer.reply(
        &init,
        initialize_result(
            "1.5.22",
            1,
            json!({
                "mcpCapabilities": { "http": true },
                "sessionCapabilities": { "resume": {} },
            }),
        ),
    )
    .await;
    let new_req = peer.expect("session/new").await;
    assert_eq!(new_req["params"]["mcpServers"], json!(bibcode_mcp));
    peer.reply(
        &new_req,
        session_result(SESSION, standard_options("default")),
    )
    .await;
    answer_mode(&mut peer, "auto").await;
    finish(start).await.expect("new session with http mcp");

    // 2. session/resume with snake_case mcp_capabilities.http: true
    let mut resume_opts = options("full-access");
    resume_opts.resume_session_id = Some(SESSION.to_owned());
    resume_opts.mcp_servers = bibcode_mcp.clone();
    let (runtime, mut peer) = connect(resume_opts);
    let start = spawn_start(&runtime);
    let init = peer.expect("initialize").await;
    peer.reply(
        &init,
        initialize_result(
            "1.5.22",
            1,
            json!({
                "mcp_capabilities": { "http": true },
                "session_capabilities": { "resume": {} },
            }),
        ),
    )
    .await;
    let resume_req = peer.expect("session/resume").await;
    assert_eq!(resume_req["params"]["mcpServers"], json!(bibcode_mcp));
    peer.reply(
        &resume_req,
        session_result(SESSION, standard_options("default")),
    )
    .await;
    answer_mode(&mut peer, "auto").await;
    finish(start).await.expect("resume session with http mcp");

    // 3. session/load with camelCase mcpCapabilities.http: true (resume absent, loadSession true)
    let mut load_opts = options("full-access");
    load_opts.resume_session_id = Some(SESSION.to_owned());
    load_opts.mcp_servers = bibcode_mcp.clone();
    let (runtime, mut peer) = connect(load_opts);
    let start = spawn_start(&runtime);
    let init = peer.expect("initialize").await;
    peer.reply(
        &init,
        initialize_result(
            "1.5.22",
            1,
            json!({
                "loadSession": true,
                "mcpCapabilities": { "http": true },
            }),
        ),
    )
    .await;
    let load_req = peer.expect("session/load").await;
    assert_eq!(load_req["params"]["mcpServers"], json!(bibcode_mcp));
    peer.reply(
        &load_req,
        session_result(SESSION, standard_options("default")),
    )
    .await;
    answer_mode(&mut peer, "auto").await;
    finish(start).await.expect("load session with http mcp");

    // 4. Absent or false mcpCapabilities.http sends [] and still succeeds.
    for caps in [
        json!({ "sessionCapabilities": { "resume": {} } }),
        json!({ "mcpCapabilities": { "http": false }, "sessionCapabilities": { "resume": {} } }),
    ] {
        let mut fallback_opts = options("full-access");
        fallback_opts.mcp_servers = bibcode_mcp.clone();
        let (runtime, mut peer) = connect(fallback_opts);
        let start = spawn_start(&runtime);
        let init = peer.expect("initialize").await;
        peer.reply(&init, initialize_result("1.5.22", 1, caps))
            .await;
        let new_req = peer.expect("session/new").await;
        assert_eq!(new_req["params"]["mcpServers"], json!([]));
        peer.reply(
            &new_req,
            session_result(SESSION, standard_options("default")),
        )
        .await;
        answer_mode(&mut peer, "auto").await;
        finish(start)
            .await
            .expect("session succeeds with empty mcpServers when http capability absent");
    }

    let captured_logs = String::from_utf8_lossy(&log_buffer.0.lock().unwrap()).into_owned();
    assert!(
        !captured_logs.contains("test-placeholder-token"),
        "ACP MCP bearer token must never appear in server logs: {captured_logs}"
    );
}
