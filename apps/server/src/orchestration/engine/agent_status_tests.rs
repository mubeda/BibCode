//! The thread fields the left panel's agent status reads (#187): the pending-question count,
//! request expiry when a session leaves `running`, and the provider-progress timestamp.

use serde_json::{Value, json};

use super::{EngineOptions, OrchestrationCommand, OrchestrationEngine};
use crate::orchestration::StartupProcessOwnership;
use crate::persistence::{Database, ProjectionThread, run_migrations};
use crate::provider::RequestScope;

const AT: &str = "2026-10-27T10:00:00.000Z";

async fn engine() -> (OrchestrationEngine, String) {
    let database = Database::open_in_memory().await.expect("database");
    database
        .call(|connection| {
            run_migrations(connection, None)?;
            Ok(())
        })
        .await
        .expect("migrations");
    let engine = OrchestrationEngine::start(database, EngineOptions::default())
        .await
        .expect("engine");
    engine
        .dispatch(command(json!({
            "type":"project.create", "commandId":"project", "projectId":"status-project",
            "title":"Project", "workspaceRoot":"C:/repo", "defaultModelSelection":null,
            "createdAt":AT
        })))
        .await
        .expect("project");
    let thread_id = engine
        .repositories()
        .list_threads_by_project("status-project".to_owned())
        .await
        .expect("threads")
        .into_iter()
        .find(|thread| thread.kind == "default")
        .expect("default thread")
        .thread_id;
    (engine, thread_id)
}

fn command(value: Value) -> OrchestrationCommand {
    serde_json::from_value(value).expect("command")
}

/// Dispatches a provider-attributed activity, as `project_provider_event` does.
async fn activity(engine: &OrchestrationEngine, thread_id: &str, kind: &str, payload: Value) {
    let id = uuid::Uuid::new_v4().to_string();
    engine
        .dispatch(command(json!({
            "type":"thread.activity.append", "commandId":format!("provider:{id}"),
            "threadId":thread_id, "createdAt":AT,
            "activity":{
                "id":id, "tone":"approval", "kind":kind, "summary":kind,
                "payload":payload, "turnId":"turn-1", "createdAt":AT
            }
        })))
        .await
        .expect("activity");
}

async fn session(engine: &OrchestrationEngine, thread_id: &str, status: &str, at: &str) {
    session_as(engine, thread_id, status, at, "codex").await;
}

async fn session_as(
    engine: &OrchestrationEngine,
    thread_id: &str,
    status: &str,
    at: &str,
    provider: &str,
) {
    engine
        .dispatch(command(json!({
            "type":"thread.session.set",
            "commandId":format!("provider-session:{}", uuid::Uuid::new_v4()),
            "threadId":thread_id, "createdAt":at,
            "session":{
                "threadId":thread_id, "status":status, "providerName":provider,
                "runtimeMode":"approval-required",
                "activeTurnId": if status == "running" { json!("turn-1") } else { Value::Null },
                "lastError":null, "updatedAt":at
            }
        })))
        .await
        .expect("session");
}

async fn thread(engine: &OrchestrationEngine, thread_id: &str) -> ProjectionThread {
    engine
        .repositories()
        .get_thread(thread_id.to_owned())
        .await
        .expect("thread")
        .expect("thread exists")
}

async fn activity_kinds(engine: &OrchestrationEngine, thread_id: &str) -> Vec<String> {
    let thread_id = thread_id.to_owned();
    engine
        .repositories()
        .database()
        .call(move |connection| {
            let mut statement = connection.prepare(
                "SELECT kind FROM projection_thread_activities WHERE thread_id = ? ORDER BY sequence",
            )?;
            let kinds = statement
                .query_map([thread_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(kinds)
        })
        .await
        .expect("activities")
}

#[tokio::test]
async fn pending_question_count_follows_each_request_state() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    activity(
        &engine,
        &thread_id,
        "user-input.requested",
        json!({"requestId":"q1","questions":[]}),
    )
    .await;
    assert_eq!(
        thread(&engine, &thread_id).await.pending_user_input_count,
        1
    );

    // A refused answer the provider does not call stale keeps the question open.
    activity(
        &engine,
        &thread_id,
        "provider.user-input.respond.failed",
        json!({"requestId":"q1","detail":"transport closed"}),
    )
    .await;
    assert_eq!(
        thread(&engine, &thread_id).await.pending_user_input_count,
        1
    );
    activity(
        &engine,
        &thread_id,
        "provider.user-input.respond.failed",
        json!({"requestId":"q1","detail":"Unknown pending user-input request q1"}),
    )
    .await;
    assert_eq!(
        thread(&engine, &thread_id).await.pending_user_input_count,
        0
    );

    activity(
        &engine,
        &thread_id,
        "user-input.requested",
        json!({"requestId":"q2","questions":[]}),
    )
    .await;
    activity(
        &engine,
        &thread_id,
        "user-input.resolved",
        json!({"requestId":"q2"}),
    )
    .await;
    assert_eq!(
        thread(&engine, &thread_id).await.pending_user_input_count,
        0
    );
}

#[tokio::test]
async fn non_blocking_user_input_keeps_pending_count_zero_and_expires_on_session_end() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    activity(
        &engine,
        &thread_id,
        "user-input.requested",
        json!({
            "requestId": "q-async-1",
            "isBlocking": false,
            "questions": []
        }),
    )
    .await;
    assert_eq!(
        thread(&engine, &thread_id).await.pending_user_input_count,
        0,
        "non-blocking questions must not mark a running thread as awaiting input"
    );
    assert!(
        !engine
            .repositories()
            .thread_blocks_new_turn(thread_id.clone())
            .await
            .expect("thread_blocks_new_turn"),
        "non-blocking questions must not block new turns or queue promotion"
    );

    // Stopping the session still expires the non-blocking request so no stale card survives.
    session(&engine, &thread_id, "ready", AT).await;
    assert!(
        engine
            .repositories()
            .user_input_request_is_open(thread_id.clone(), "q-async-1".to_owned())
            .await
            .expect("open before expiry")
    );
    let expired = engine
        .expire_requests_of_settled_sessions(&crate::orchestration::StartupProcessOwnership::new(
            [],
            [],
        ))
        .await
        .expect("startup expiry");
    assert_eq!(expired, 1);
    assert!(
        !engine
            .repositories()
            .user_input_request_is_open(thread_id.clone(), "q-async-1".to_owned())
            .await
            .expect("closed after expiry")
    );
}

#[tokio::test]
async fn pending_question_count_is_not_recounted_on_streamed_text() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    let id = thread_id.clone();
    // A count only a recount would change: streamed text must leave it as it is.
    engine
        .repositories()
        .database()
        .call(move |connection| {
            connection.execute(
                "UPDATE projection_threads SET pending_user_input_count = 7 WHERE thread_id = ?",
                [id],
            )?;
            Ok(())
        })
        .await
        .expect("seed count");
    engine
        .dispatch(command(json!({
            "type":"thread.message.assistant.delta", "commandId":"provider:delta",
            "threadId":thread_id, "messageId":"m1", "delta":"Hello", "turnId":"turn-1",
            "createdAt":AT
        })))
        .await
        .expect("delta");
    assert_eq!(
        thread(&engine, &thread_id).await.pending_user_input_count,
        7
    );
}

#[tokio::test]
async fn a_stale_refused_approval_settles_while_the_session_runs() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"a1","requestKind":"command"}),
    )
    .await;
    assert_eq!(thread(&engine, &thread_id).await.pending_approval_count, 1);
    activity(
        &engine,
        &thread_id,
        "provider.approval.respond.failed",
        json!({"requestId":"a1","detail":"Stale pending approval request a1"}),
    )
    .await;
    let settled = thread(&engine, &thread_id).await;
    assert_eq!(settled.pending_approval_count, 0);
    assert_eq!(
        engine
            .repositories()
            .get_pending_approval(thread_id.clone(), "a1".to_owned())
            .await
            .expect("approval")
            .expect("row")
            .status,
        "resolved"
    );
}

#[tokio::test]
async fn leaving_running_expires_open_requests_once_and_a_new_ask_reopens_them() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"a1","requestKind":"command"}),
    )
    .await;
    activity(
        &engine,
        &thread_id,
        "user-input.requested",
        json!({"requestId":"q1","questions":[]}),
    )
    .await;

    // `starting` keeps the turn's requests.
    session(&engine, &thread_id, "starting", AT).await;
    let open = thread(&engine, &thread_id).await;
    assert_eq!(
        (open.pending_approval_count, open.pending_user_input_count),
        (1, 1)
    );

    for status in ["interrupted", "ready"] {
        session(&engine, &thread_id, status, "2026-10-27T10:05:00.000Z").await;
        let settled = thread(&engine, &thread_id).await;
        assert_eq!(
            (
                settled.pending_approval_count,
                settled.pending_user_input_count
            ),
            (0, 0),
            "{status} ends the turn's requests"
        );
    }
    let kinds = activity_kinds(&engine, &thread_id).await;
    assert_eq!(
        kinds
            .iter()
            .filter(|kind| kind.ends_with(".expired"))
            .collect::<Vec<_>>(),
        ["approval.expired", "user-input.expired"],
        "each open request expires once, not again on a repeated status"
    );
    assert_eq!(
        engine
            .repositories()
            .get_pending_approval(thread_id.clone(), "a1".to_owned())
            .await
            .expect("approval")
            .expect("row")
            .status,
        "expired"
    );
    // OpenCode lists an expired ask again on resume; it is shown again.
    assert!(
        !engine
            .repositories()
            .request_is_recorded(thread_id.clone(), "a1".to_owned())
            .await
            .expect("recorded")
    );

    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"a1","requestKind":"command"}),
    )
    .await;
    activity(
        &engine,
        &thread_id,
        "user-input.requested",
        json!({"requestId":"q1","questions":[]}),
    )
    .await;
    let reopened = thread(&engine, &thread_id).await;
    assert_eq!(
        (
            reopened.pending_approval_count,
            reopened.pending_user_input_count
        ),
        (1, 1)
    );
    assert!(
        engine
            .repositories()
            .request_is_recorded(thread_id.clone(), "a1".to_owned())
            .await
            .expect("recorded")
    );
}

#[tokio::test]
async fn an_error_session_expires_requests_and_holds_the_queue_as_before() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"a1","requestKind":"command"}),
    )
    .await;
    session(&engine, &thread_id, "error", "2026-10-27T10:05:00.000Z").await;
    assert_eq!(thread(&engine, &thread_id).await.pending_approval_count, 0);
    assert!(
        activity_kinds(&engine, &thread_id)
            .await
            .contains(&"approval.expired".to_owned())
    );
}

#[tokio::test]
async fn last_activity_moves_only_on_provider_progress() {
    let (engine, thread_id) = engine().await;
    assert_eq!(thread(&engine, &thread_id).await.last_activity_at, None);

    session(&engine, &thread_id, "running", "2026-10-27T10:01:00.000Z").await;
    assert_eq!(
        thread(&engine, &thread_id)
            .await
            .last_activity_at
            .as_deref(),
        Some("2026-10-27T10:01:00.000Z")
    );

    engine
        .dispatch(command(json!({
            "type":"thread.message.assistant.delta", "commandId":"provider:delta",
            "threadId":thread_id, "messageId":"m1", "delta":"Hello", "turnId":"turn-1",
            "createdAt":"2026-10-27T10:02:00.000Z"
        })))
        .await
        .expect("delta");
    let after_delta = thread(&engine, &thread_id).await.last_activity_at;
    assert!(after_delta.is_some());
    assert_ne!(after_delta.as_deref(), Some("2026-10-27T10:01:00.000Z"));

    // A title edit and the session settling are not provider progress.
    engine
        .dispatch(command(json!({
            "type":"thread.meta.update", "commandId":"client-rename",
            "threadId":thread_id, "title":"Renamed"
        })))
        .await
        .expect("rename");
    session(&engine, &thread_id, "ready", "2026-10-27T11:00:00.000Z").await;
    assert_eq!(
        thread(&engine, &thread_id).await.last_activity_at,
        after_delta
    );
}

async fn open_requests(engine: &OrchestrationEngine, thread_id: &str) -> (i64, i64) {
    let row = thread(engine, thread_id).await;
    (row.pending_approval_count, row.pending_user_input_count)
}

async fn ask_both(engine: &OrchestrationEngine, thread_id: &str) {
    activity(
        engine,
        thread_id,
        "approval.requested",
        json!({"requestId":"a1","requestKind":"command"}),
    )
    .await;
    activity(
        engine,
        thread_id,
        "user-input.requested",
        json!({"requestId":"q1","questions":[]}),
    )
    .await;
}

#[tokio::test]
async fn startup_expires_the_requests_no_live_session_holds_once() {
    let (engine, settled) = engine().await;
    session(&engine, &settled, "ready", AT).await;
    ask_both(&engine, &settled).await;
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"live-thread", "threadId":"live",
            "projectId":"status-project", "title":"Live",
            "modelSelection":{"instanceId":"codex","model":"gpt-5"},
            "runtimeMode":"full-access", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("live thread");
    session(&engine, "live", "running", AT).await;
    activity(
        &engine,
        "live",
        "user-input.requested",
        json!({"requestId":"live-q","questions":[]}),
    )
    .await;

    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .unwrap(),
        2
    );
    assert_eq!(open_requests(&engine, &settled).await, (0, 0));
    assert_eq!(
        open_requests(&engine, "live").await,
        (0, 1),
        "a running session's question is left to its provider"
    );
    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .unwrap(),
        0,
        "a second startup expires nothing again"
    );
}

#[tokio::test]
async fn startup_expires_the_same_provider_question_id_on_two_settled_threads() {
    let (engine, first) = engine().await;
    let second = "second-thread";
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"second-thread", "threadId":second,
            "projectId":"status-project", "title":"Second",
            "modelSelection":{"instanceId":"codex","model":"gpt-5"},
            "runtimeMode":"full-access", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("second thread");

    for thread_id in [&first[..], second] {
        session(&engine, thread_id, "ready", AT).await;
        activity(
            &engine,
            thread_id,
            "user-input.requested",
            json!({"requestId":"user-input:1","questions":[]}),
        )
        .await;
        assert_eq!(open_requests(&engine, thread_id).await, (0, 1));
    }
    engine
        .repositories()
        .database()
        .call(|connection| {
            connection.execute(
                "INSERT INTO orchestration_command_receipts
                 (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
                 VALUES ('queued-command', 'thread', 'second-thread', ?, 9999, 'accepted')",
                [AT],
            )?;
            connection.execute(
                "INSERT INTO provider_turn_outbox
                 (command_id, thread_id, message_id, provider_instance_id, provider_kind,
                  delivery_key, payload_json, state, created_at, updated_at)
                 VALUES ('queued-command', 'second-thread', 'queued-message', 'codex', 'codex',
                  'queued-key', '{}', 'queued', ?, ?)",
                [AT, AT],
            )?;
            Ok(())
        })
        .await
        .expect("queued follow-up");
    assert!(
        !engine
            .repositories()
            .can_promote_queued_provider_turn(second.to_owned(), "queued-message".to_owned(), true)
            .await
            .expect("question holds queue")
    );

    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .expect("startup expiry"),
        2
    );
    for thread_id in [&first[..], second] {
        assert_eq!(open_requests(&engine, thread_id).await, (0, 0));
        assert_eq!(
            activity_kinds(&engine, thread_id)
                .await
                .iter()
                .filter(|kind| kind.as_str() == "user-input.expired")
                .count(),
            1
        );
    }
    assert!(
        engine
            .repositories()
            .can_promote_queued_provider_turn(second.to_owned(), "queued-message".to_owned(), true)
            .await
            .expect("expired question releases queue")
    );
    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .expect("repeated startup"),
        0
    );
}

#[tokio::test]
async fn startup_expires_a_new_question_that_reuses_the_same_provider_id() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "ready", AT).await;
    for occurrence in 1..=2 {
        activity(
            &engine,
            &thread_id,
            "user-input.requested",
            json!({"requestId":"user-input:1","questions":[]}),
        )
        .await;
        assert_eq!(open_requests(&engine, &thread_id).await, (0, 1));
        assert_eq!(
            engine
                .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
                .await
                .expect("startup expiry"),
            1
        );
        assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
        assert_eq!(
            activity_kinds(&engine, &thread_id)
                .await
                .iter()
                .filter(|kind| kind.as_str() == "user-input.expired")
                .count(),
            occurrence
        );
    }
    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .expect("repeated startup"),
        0
    );
}

#[tokio::test]
async fn startup_repairs_an_open_question_after_a_legacy_expiry_receipt() {
    let (engine, first) = engine().await;
    session(&engine, &first, "ready", AT).await;
    activity(
        &engine,
        &first,
        "user-input.requested",
        json!({"requestId":"user-input:1","questions":[]}),
    )
    .await;
    engine
        .dispatch(command(json!({
            "type":"thread.activity.append",
            "commandId":"server:startup-expiry:user-input.expired:user-input:1",
            "threadId":first, "createdAt":AT,
            "activity":{
                "id":"user-input.expired:user-input:1:startup",
                "tone":"approval", "kind":"user-input.expired",
                "summary":"Question expired",
                "payload":{"requestId":"user-input:1","reason":"session-ended"},
                "turnId":null, "createdAt":AT
            }
        })))
        .await
        .expect("legacy accepted expiry");
    assert_eq!(open_requests(&engine, &first).await, (0, 0));

    let second = "legacy-second";
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"legacy-second", "threadId":second,
            "projectId":"status-project", "title":"Second",
            "modelSelection":{"instanceId":"codex","model":"gpt-5"},
            "runtimeMode":"full-access", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("second thread");
    session(&engine, second, "ready", AT).await;
    activity(
        &engine,
        second,
        "user-input.requested",
        json!({"requestId":"user-input:1","questions":[]}),
    )
    .await;
    assert_eq!(open_requests(&engine, second).await, (0, 1));
    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .expect("new startup expiry"),
        1
    );
    assert_eq!(open_requests(&engine, second).await, (0, 0));
    assert_eq!(
        activity_kinds(&engine, second)
            .await
            .iter()
            .filter(|kind| kind.as_str() == "user-input.expired")
            .count(),
        1
    );
}

#[tokio::test]
async fn startup_expires_a_legacy_pending_approval_without_an_ask_activity() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "ready", AT).await;
    let row_thread = thread_id.clone();
    engine
        .repositories()
        .database()
        .call(move |connection| {
            connection.execute(
                "INSERT INTO projection_pending_approvals
                 (request_id, thread_id, turn_id, status, decision, created_at, resolved_at)
                 VALUES ('approval:legacy', ?, NULL, 'pending', NULL, ?, NULL)",
                rusqlite::params![&row_thread, AT],
            )?;
            connection.execute(
                "UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = ?",
                [&row_thread],
            )?;
            Ok(())
        })
        .await
        .expect("legacy pending approval");
    assert_eq!(open_requests(&engine, &thread_id).await, (1, 0));
    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&StartupProcessOwnership::default())
            .await
            .expect("startup expiry"),
        1
    );
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
    assert_eq!(
        engine
            .repositories()
            .get_pending_approval(thread_id.clone(), "approval:legacy".to_owned())
            .await
            .expect("approval")
            .expect("row")
            .status,
        "expired"
    );
}

#[tokio::test]
async fn two_scoped_approval_requests_keep_independent_pending_rows() {
    let (engine, first) = engine().await;
    let second = "approval-second";
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"approval-second", "threadId":second,
            "projectId":"status-project", "title":"Second",
            "modelSelection":{"instanceId":"codex","model":"gpt-5"},
            "runtimeMode":"approval-required", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("second thread");
    let first_id = RequestScope::new().approval_id("1");
    let second_id = RequestScope::new().approval_id("1");
    assert_ne!(first_id, second_id);
    for (thread_id, request_id) in [(&first[..], &first_id), (second, &second_id)] {
        session(&engine, thread_id, "running", AT).await;
        activity(
            &engine,
            thread_id,
            "approval.requested",
            json!({"requestId":request_id,"requestKind":"command"}),
        )
        .await;
        assert_eq!(open_requests(&engine, thread_id).await, (1, 0));
        let row = engine
            .repositories()
            .get_pending_approval(thread_id.to_owned(), request_id.clone())
            .await
            .expect("approval")
            .expect("row");
        assert_eq!(row.thread_id, thread_id);
    }

    activity(
        &engine,
        &first,
        "approval.resolved",
        json!({"requestId":first_id,"decision":"accept"}),
    )
    .await;
    assert_eq!(open_requests(&engine, &first).await, (0, 0));
    assert_eq!(open_requests(&engine, second).await, (1, 0));
    assert_eq!(
        engine
            .repositories()
            .get_pending_approval(second.to_owned(), second_id)
            .await
            .expect("second approval")
            .expect("row")
            .status,
        "pending"
    );
}

#[tokio::test]
async fn a_turn_the_provider_completed_keeps_the_requests_it_left_open() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    ask_both(&engine, &thread_id).await;
    session(&engine, &thread_id, "ready", AT).await;
    assert_eq!(open_requests(&engine, &thread_id).await, (1, 1));
}

#[tokio::test]
async fn stopping_a_turn_expires_its_requests() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    ask_both(&engine, &thread_id).await;
    engine
        .dispatch(command(json!({
            "type":"thread.turn.interrupt", "commandId":"stop",
            "threadId":thread_id, "createdAt":AT
        })))
        .await
        .expect("interrupt");
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
}

/// Runs turn A to `ready`, then turn B to an open approval, a question, a request with no turn
/// of its own and one recorded under a child agent's turn, as a provider reports them.
async fn finished_turn_then_open_requests(engine: &OrchestrationEngine, thread_id: &str) {
    let set = |status: &str, turn: Value| {
        command(json!({
            "type":"thread.session.set",
            "commandId":format!("provider-session:{}", uuid::Uuid::new_v4()),
            "threadId":thread_id, "createdAt":AT,
            "session":{
                "threadId":thread_id, "status":status, "providerName":"codex",
                "runtimeMode":"approval-required", "activeTurnId":turn,
                "lastError":null, "updatedAt":AT
            }
        }))
    };
    for (status, turn) in [
        ("running", json!("turn-a")),
        ("ready", Value::Null),
        ("running", json!("turn-b")),
    ] {
        engine.dispatch(set(status, turn)).await.expect("session");
    }
    for (kind, payload, turn) in [
        (
            "approval.requested",
            json!({"requestId":"b-approval","requestKind":"command"}),
            json!("turn-b"),
        ),
        (
            "user-input.requested",
            json!({"requestId":"b-question","questions":[]}),
            json!("turn-b"),
        ),
        (
            "approval.requested",
            json!({"requestId":"turnless","requestKind":"command"}),
            Value::Null,
        ),
        // A Codex child agent asks under its own turn while the parent's turn B runs.
        (
            "approval.requested",
            json!({"requestId":"child-approval","requestKind":"command"}),
            json!("child-turn"),
        ),
    ] {
        let id = uuid::Uuid::new_v4().to_string();
        engine
            .dispatch(command(json!({
                "type":"thread.activity.append", "commandId":format!("provider:{id}"),
                "threadId":thread_id, "createdAt":AT,
                "activity":{
                    "id":id, "tone":"approval", "kind":kind, "summary":kind,
                    "payload":payload, "turnId":turn, "createdAt":AT
                }
            })))
            .await
            .expect("activity");
    }
    assert_eq!(open_requests(engine, thread_id).await, (3, 1));
}

async fn interrupt(engine: &OrchestrationEngine, thread_id: &str, turn: Option<&str>) {
    let mut value = json!({
        "type":"thread.turn.interrupt", "commandId":"stop", "threadId":thread_id, "createdAt":AT
    });
    if let Some(turn) = turn {
        value["turnId"] = json!(turn);
    }
    engine.dispatch(command(value)).await.expect("interrupt");
}

async fn expiry_payloads(engine: &OrchestrationEngine, thread_id: &str) -> Vec<Value> {
    let thread_id = thread_id.to_owned();
    engine
        .repositories()
        .database()
        .call(move |connection| {
            let mut statement = connection.prepare(
                "SELECT payload_json FROM projection_thread_activities WHERE thread_id = ? AND kind LIKE '%.expired' ORDER BY sequence",
            )?;
            let payloads = statement
                .query_map([thread_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(payloads)
        })
        .await
        .expect("expiries")
        .iter()
        .map(|payload| serde_json::from_str(payload).expect("payload"))
        .collect()
}

#[tokio::test]
async fn a_late_interrupt_for_a_finished_turn_keeps_the_running_turns_requests() {
    // Mutation caught: a delayed Stop naming finished turn A expiring turn B's approvals, its
    // child agent's included, which B's provider still waits on: the Stop is stale.
    let (engine, thread_id) = engine().await;
    finished_turn_then_open_requests(&engine, &thread_id).await;
    interrupt(&engine, &thread_id, Some("turn-a")).await;
    assert_eq!(open_requests(&engine, &thread_id).await, (3, 1));
    assert!(expiry_payloads(&engine, &thread_id).await.is_empty());
}

#[tokio::test]
async fn an_interrupt_naming_the_running_turn_expires_every_open_request() {
    // Mutation caught: the Stop of the running turn keeping the approval its child agent asked
    // under the child's own turn id, which nobody can answer once the turn ends.
    let (engine, thread_id) = engine().await;
    finished_turn_then_open_requests(&engine, &thread_id).await;
    interrupt(&engine, &thread_id, Some("turn-b")).await;
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
    let payloads = expiry_payloads(&engine, &thread_id).await;
    assert_eq!(payloads.len(), 4);
    for payload in payloads {
        assert_eq!(
            (&payload["reason"], &payload["sessionStatus"]),
            (&json!("stopped"), &json!("interrupted"))
        );
    }
}

#[tokio::test]
async fn an_interrupt_naming_no_turn_expires_every_open_request() {
    let (engine, thread_id) = engine().await;
    finished_turn_then_open_requests(&engine, &thread_id).await;
    // A request left open by finished turn A as well.
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"a-approval","requestKind":"command"}),
    )
    .await;
    assert_eq!(open_requests(&engine, &thread_id).await, (4, 1));
    interrupt(&engine, &thread_id, None).await;
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
    assert_eq!(expiry_payloads(&engine, &thread_id).await.len(), 5);
}

#[tokio::test]
async fn a_named_interrupt_with_no_active_turn_expires_every_open_request() {
    // Mutation caught: a Stop naming a turn other than the one a request was recorded under (an
    // OpenCode request kept from before a resume) leaving it open when no turn is active.
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    session(&engine, &thread_id, "ready", AT).await;
    // Recorded under turn-1, shown again after the resume while no turn runs.
    ask_both(&engine, &thread_id).await;
    assert_eq!(open_requests(&engine, &thread_id).await, (1, 1));
    interrupt(&engine, &thread_id, Some("resumed-turn")).await;
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
    assert_eq!(expiry_payloads(&engine, &thread_id).await.len(), 2);
}

#[tokio::test]
async fn a_settled_session_settling_again_or_relaunching_expires_nothing() {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;
    session(&engine, &thread_id, "ready", AT).await;
    // An ask OpenCode shows again on resume, while the session is not running.
    ask_both(&engine, &thread_id).await;
    for status in ["ready", "error", "stopped", "starting", "ready"] {
        session(&engine, &thread_id, status, AT).await;
        assert_eq!(
            open_requests(&engine, &thread_id).await,
            (1, 1),
            "{status} after a settled session ends no turn"
        );
    }
    assert!(
        !activity_kinds(&engine, &thread_id)
            .await
            .iter()
            .any(|kind| kind.ends_with(".expired"))
    );
}

#[tokio::test]
async fn an_opencode_session_ending_keeps_its_asks_until_the_user_stops_it() {
    // Mutation caught: expiring an OpenCode ask because its BiBCode session ended, while the
    // OpenCode server that holds it can still take its answer after a resume (#187).
    let (engine, thread_id) = engine().await;
    session_as(&engine, &thread_id, "running", AT, "opencode").await;
    ask_both(&engine, &thread_id).await;
    for status in ["error", "interrupted", "idle", "stopped"] {
        session_as(&engine, &thread_id, "running", AT, "opencode").await;
        session_as(&engine, &thread_id, status, AT, "opencode").await;
        assert_eq!(
            open_requests(&engine, &thread_id).await,
            (1, 1),
            "an OpenCode session ending {status} keeps its asks"
        );
    }
    engine
        .dispatch(command(json!({
            "type":"thread.session.stop", "commandId":"user-stop",
            "threadId":thread_id, "createdAt":AT
        })))
        .await
        .expect("stop");
    assert_eq!(
        open_requests(&engine, &thread_id).await,
        (0, 0),
        "the user stopping the session ends its asks"
    );
}

#[tokio::test]
async fn a_restart_keeps_opencode_asks_until_a_completed_read_drops_them() {
    // Mutation caught: the startup pass, or a failed resume read, hiding an ask the OpenCode
    // server that survived BiBCode's restart still holds (#187).
    let (engine, thread_id) = engine().await;
    session_as(&engine, &thread_id, "running", AT, "opencode").await;
    ask_both(&engine, &thread_id).await;
    // BiBCode restarts: reconciliation settles the abandoned session, then startup expiry runs.
    // Settings point OpenCode at a server the user runs, which survived the restart.
    session_as(&engine, &thread_id, "error", AT, "opencode").await;
    let user_server = StartupProcessOwnership::new([], ["opencode".to_owned()]);
    assert_eq!(
        engine
            .expire_requests_of_settled_sessions(&user_server)
            .await
            .unwrap(),
        0
    );
    assert_eq!(open_requests(&engine, &thread_id).await, (1, 1));

    // The resume's completed read still lists the question, not the approval.
    let listed = std::collections::HashSet::from(["q1".to_owned()]);
    assert_eq!(
        engine
            .expire_requests_unlisted_by_provider(&thread_id, &listed, "read-1")
            .await
            .unwrap(),
        1
    );
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 1));
    assert!(
        activity_kinds(&engine, &thread_id)
            .await
            .contains(&"approval.expired".to_owned())
    );

    // An ask OpenCode shows again reopens.
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"a1","requestKind":"command","recovered":true}),
    )
    .await;
    assert_eq!(open_requests(&engine, &thread_id).await, (1, 1));
}

/// One ownership rule decides what a restart closes and what it expires (#206, #187): an OpenCode
/// thread whose server BiBCode ran (a row from before the owner was recorded, with no server URL
/// configured) has both its open subagent and its open requests settled; one on a server the
/// user runs keeps both.
#[tokio::test]
async fn a_restart_settles_or_keeps_an_opencode_threads_requests_and_subagents_together() {
    use crate::activity::{
        ActivityCapabilities, ActivityLifecycle, ActivityProjection, ActivityRepository,
        ActivityScopeRef, ActivityScopeSeed, ProviderActivityMutation,
    };
    for user_server_configured in [false, true] {
        let (engine, thread_id) = engine().await;
        session_as(&engine, &thread_id, "running", AT, "opencode").await;
        ask_both(&engine, &thread_id).await;
        let activity = ActivityProjection::new(ActivityRepository::new(
            engine.repositories().database().clone(),
        ));
        let scope_id = format!("thread:{thread_id}");
        activity
            .ensure_scope(
                ActivityScopeSeed::thread(
                    &scope_id,
                    &thread_id,
                    "opencode",
                    Some("opencode"),
                    ActivityCapabilities::structured_full(false),
                )
                .expect("scope"),
            )
            .await
            .expect("scope");
        activity
            .apply(
                &scope_id,
                "open-subagent".to_owned(),
                vec![
                    ProviderActivityMutation::upsert_actor("actor:sub", None, "Sub", "running")
                        .expect("actor"),
                ],
                AT.to_owned(),
            )
            .await
            .expect("open subagent");
        // A runtime row a build before #206 wrote: no recorded owner.
        let legacy_payload = json!({ "transport": "http" });
        let ownership = StartupProcessOwnership::new(
            [(thread_id.as_str(), Some("opencode"), Some(&legacy_payload))],
            user_server_configured.then(|| "opencode".to_owned()),
        );

        // The restart: close what ended, settle the session, expire what nobody holds.
        crate::production::provider_runtime::interrupt_activity_of_ended_sessions(
            &ownership, &activity,
        )
        .await;
        session_as(&engine, &thread_id, "error", AT, "opencode").await;
        engine
            .expire_requests_of_settled_sessions(&ownership)
            .await
            .expect("startup expiry");

        let subagent = activity
            .snapshot(&ScopeRef::thread(&thread_id))
            .await
            .expect("snapshot")
            .actors[0]
            .status;
        if user_server_configured {
            assert_eq!(subagent, ActivityLifecycle::Running);
            assert_eq!(open_requests(&engine, &thread_id).await, (1, 1));
        } else {
            assert_eq!(subagent, ActivityLifecycle::Interrupted);
            assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
        }
    }

    struct ScopeRef;
    impl ScopeRef {
        fn thread(thread_id: &str) -> ActivityScopeRef {
            ActivityScopeRef::Thread {
                thread_id: thread_id.to_owned(),
            }
        }
    }
}

#[tokio::test]
async fn colliding_metadata_only_approvals_survive_full_projection_rebuild_and_settle_independently()
 {
    let (engine, first) = engine().await;
    let second = "approval-collision-second";
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"approval-collision-second", "threadId":second,
            "projectId":"status-project", "title":"Second",
            "modelSelection":{"instanceId":"codex","model":"gpt-5"},
            "runtimeMode":"approval-required", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("second thread");
    for (idx, thread_id) in [first.as_str(), second].into_iter().enumerate() {
        session(&engine, thread_id, "running", AT).await;
        // Inject a metadata-only approval.requested event (empty activity payload) just like legacy events.
        let activity_id = format!("meta-act-{idx}");
        let event = crate::persistence::NewOrchestrationEvent {
            event_id: format!("meta-evt-{idx}"),
            aggregate_kind: "thread".to_owned(),
            aggregate_id: thread_id.to_owned(),
            event_type: "thread.activity-appended".to_owned(),
            occurred_at: AT.to_owned(),
            command_id: Some(format!("meta-cmd-{idx}")),
            causation_event_id: None,
            correlation_id: None,
            payload: json!({
                "threadId": thread_id,
                "activity": {
                    "id": activity_id,
                    "tone": "approval",
                    "kind": "approval.requested",
                    "summary": "Approval needed",
                    // Thread 0 tests missing requestId; thread 1 tests empty-string "" requestId.
                    "payload": if idx == 0 { json!({}) } else { json!({ "requestId": "" }) },
                    "turnId": "turn-1",
                    "createdAt": AT
                }
            }),
            metadata: json!({ "requestId": "req-1" }),
        };
        engine
            .repositories()
            .append_event(event)
            .await
            .expect("append metadata-only approval");
    }

    // Full projection rebuild: reset activities, pending approvals, pending_approval_count, and all owning cursors.
    engine
        .repositories()
        .database()
        .call(|connection| {
            connection.execute_batch(
                "DELETE FROM projection_thread_activities;
                 DELETE FROM projection_pending_approvals;
                 UPDATE projection_threads SET pending_approval_count = 0, pending_user_input_count = 0;
                 DELETE FROM projection_state WHERE projector IN (
                   'projection.thread-activities',
                   'projection.pending-approvals',
                   'projection.threads'
                 );",
            )?;
            Ok(())
        })
        .await
        .expect("reset projections");

    super::bootstrap_projectors(&engine.repositories(), &super::TestHooks::default())
        .await
        .expect("full projection rebuild");

    for thread_id in [first.as_str(), second] {
        assert_eq!(open_requests(&engine, thread_id).await, (1, 0));
        let activities = engine
            .repositories()
            .list_activities_by_thread(thread_id.to_owned())
            .await
            .expect("activities");
        let requested = activities
            .iter()
            .find(|item| item.kind == "approval.requested")
            .expect("rebuilt approval activity");
        assert_eq!(
            requested.payload.get("requestId").and_then(Value::as_str),
            Some("req-1"),
            "projection replay must preserve metadata-only requestId for {thread_id}"
        );
    }

    // Settling first thread leaves second thread open and untouched.
    activity(
        &engine,
        &first,
        "approval.resolved",
        json!({"requestId":"req-1","decision":"accept"}),
    )
    .await;
    assert_eq!(open_requests(&engine, &first).await, (0, 0));
    assert_eq!(open_requests(&engine, second).await, (1, 0));
}

#[tokio::test]
async fn approval_response_requested_keeps_pending_and_admission_rejects_wrong_thread_or_settled() {
    let (engine, first) = engine().await;
    let second = "ownership-second";
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"ownership-second", "threadId":second,
            "projectId":"status-project", "title":"Second",
            "modelSelection":{"instanceId":"codex","model":"gpt-5"},
            "runtimeMode":"approval-required", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("second thread");
    session(&engine, &first, "running", AT).await;
    session(&engine, second, "running", AT).await;
    ask_both(&engine, &first).await;

    // Wrong-thread approval and user-input responses must be rejected before persisting anything.
    let wrong_approval = engine
        .dispatch(command(json!({
            "type":"thread.approval.respond", "commandId":"wrong-apr",
            "threadId":second, "requestId":"a1", "decision":"accept", "createdAt":AT
        })))
        .await;
    assert!(wrong_approval.is_err(), "wrong-thread approval must fail");
    let wrong_input = engine
        .dispatch(command(json!({
            "type":"thread.user-input.respond", "commandId":"wrong-q",
            "threadId":second, "requestId":"q1", "answers":{"q":"a"}, "createdAt":AT
        })))
        .await;
    assert!(wrong_input.is_err(), "wrong-thread user-input must fail");
    assert_eq!(open_requests(&engine, &first).await, (1, 1));

    // Valid thread.approval.respond must NOT prematurely mark projection_pending_approvals resolved.
    engine
        .dispatch(command(json!({
            "type":"thread.approval.respond", "commandId":"ok-apr",
            "threadId":first, "requestId":"a1", "decision":"accept", "createdAt":AT
        })))
        .await
        .expect("valid approval respond");
    assert_eq!(
        open_requests(&engine, &first).await,
        (1, 1),
        "approval must stay pending until authoritative resolution/expiry/stale failure"
    );

    // Once resolved, another response to the already-settled request must be rejected.
    activity(
        &engine,
        &first,
        "approval.resolved",
        json!({"requestId":"a1","decision":"accept"}),
    )
    .await;
    let settled_approval = engine
        .dispatch(command(json!({
            "type":"thread.approval.respond", "commandId":"late-apr",
            "threadId":first, "requestId":"a1", "decision":"accept", "createdAt":AT
        })))
        .await;
    assert!(
        settled_approval.is_err(),
        "already-settled approval response must be rejected"
    );
}

#[tokio::test]
async fn upgraded_prematurely_resolved_approval_expires_in_process_and_restores_external_opencode()
{
    let (engine, in_process_thread) = engine().await;
    let opencode_thread = "upgraded-opencode";
    engine
        .dispatch(command(json!({
            "type":"thread.create", "commandId":"upgraded-opencode", "threadId":opencode_thread,
            "projectId":"status-project", "title":"OpenCode",
            "modelSelection":{"instanceId":"opencode","model":"model"},
            "runtimeMode":"approval-required", "interactionMode":"default",
            "branch":null, "worktreePath":null, "createdAt":AT
        })))
        .await
        .expect("opencode thread");
    session_as(&engine, &in_process_thread, "ready", AT, "claudeAgent").await;
    session_as(&engine, opencode_thread, "error", AT, "opencode").await;

    for (thread_id, req_id) in [
        (&in_process_thread[..], "upg-inproc"),
        (opencode_thread, "upg-oc"),
    ] {
        activity(
            &engine,
            thread_id,
            "approval.requested",
            json!({"requestId":req_id,"requestKind":"command"}),
        )
        .await;
        // Simulate v0.19.0 premature resolution in projection_pending_approvals.
        let tid = thread_id.to_owned();
        let rid = req_id.to_owned();
        engine
            .repositories()
            .database()
            .call(move |connection| {
                connection.execute(
                    "UPDATE projection_pending_approvals SET status = 'resolved', decision = 'accept', resolved_at = ?1 WHERE thread_id = ?2 AND request_id = ?3",
                    rusqlite::params![AT, tid, rid],
                )?;
                connection.execute(
                    "UPDATE projection_threads SET pending_approval_count = 0 WHERE thread_id = ?1",
                    [&tid],
                )?;
                Ok(())
            })
            .await
            .expect("simulate v0.19.0 premature resolution");
    }

    let external_payload = json!({ "transport": "http" });
    let ownership = StartupProcessOwnership::new(
        [(opencode_thread, Some("opencode"), Some(&external_payload))],
        Some("opencode".to_owned()),
    );
    engine
        .expire_requests_of_settled_sessions(&ownership)
        .await
        .expect("startup recovery");

    // Non-resumable in-process provider must have its approval expired durably.
    assert_eq!(open_requests(&engine, &in_process_thread).await, (0, 0));
    let inproc_activities = engine
        .repositories()
        .list_activities_by_thread(in_process_thread.clone())
        .await
        .expect("inproc activities");
    assert!(
        inproc_activities
            .iter()
            .any(|a| a.kind == "approval.expired"),
        "expected approval.expired for upgraded in-process thread"
    );

    // Externally owned OpenCode server must have its pending row and queue hold restored (NOT expired).
    assert_eq!(open_requests(&engine, opencode_thread).await, (1, 0));
    let oc_activities = engine
        .repositories()
        .list_activities_by_thread(opencode_thread.to_owned())
        .await
        .expect("oc activities");
    assert!(
        !oc_activities.iter().any(|a| a.kind == "approval.expired"),
        "external OpenCode approval must NOT expire on startup without reconciliation"
    );
}

#[tokio::test]
async fn reused_approval_id_reopens_stale_transitions_appear_in_feed_and_rebuild_repairs_empty_kind()
 {
    let (engine, thread_id) = engine().await;
    session(&engine, &thread_id, "running", AT).await;

    // 1. Finding #6: requested -> resolved -> requested reusing the same ID must reopen pending
    // so admission accepts answering the second ask, both live and after a full rebuild.
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"reuse-1","requestKind":"command"}),
    )
    .await;
    activity(
        &engine,
        &thread_id,
        "approval.resolved",
        json!({"requestId":"reuse-1","decision":"accept"}),
    )
    .await;
    assert_eq!(open_requests(&engine, &thread_id).await, (0, 0));
    activity(
        &engine,
        &thread_id,
        "approval.requested",
        json!({"requestId":"reuse-1","requestType":"file_change_approval"}),
    )
    .await;
    assert_eq!(open_requests(&engine, &thread_id).await, (1, 0));
    let listed =
        crate::mcp::tools::threads::read_pending_requests(&engine.repositories(), &thread_id)
            .await
            .expect("read_pending_requests");
    let listed_reused = listed
        .approvals
        .iter()
        .find(|item| item["requestId"] == "reuse-1")
        .expect("reused approval listed");
    assert_eq!(
        listed_reused["kind"], "file-change",
        "MCP list_pending_requests must read the latest reopened approval's kind, not the previous opening's: {listed_reused}"
    );
    let admitted = engine
        .dispatch(command(json!({
            "type":"thread.approval.respond", "commandId":"answer-reused-live",
            "threadId":thread_id, "requestId":"reuse-1", "decision":"accept", "createdAt":AT
        })))
        .await;
    assert!(
        admitted.is_ok(),
        "reused approval ID must be answerable live: {admitted:?}"
    );

    // 2. Finding #9: metadata-only / empty requestKind & non-object payload repair survives full rebuild.
    engine
        .repositories()
        .append_event(crate::persistence::NewOrchestrationEvent {
            event_id: "evt-empty-kind".to_owned(),
            event_type: "thread.activity-appended".to_owned(),
            aggregate_kind: "thread".to_owned(),
            aggregate_id: thread_id.clone(),
            occurred_at: AT.to_owned(),
            command_id: Some("cmd-empty-kind".to_owned()),
            causation_event_id: None,
            correlation_id: Some("cmd-empty-kind".to_owned()),
            metadata: json!({"requestId":"kind-1","requestKind":"command"}),
            payload: json!({
                "threadId": thread_id,
                "activity": {
                    "id": "act-empty-kind",
                    "tone": "approval",
                    "kind": "approval.requested",
                    "summary": "Run build",
                    "payload": { "requestId": "kind-1", "requestKind": "" },
                    "turnId": "turn-1",
                    "createdAt": AT
                }
            }),
        })
        .await
        .expect("append empty-kind event");
    engine
        .repositories()
        .append_event(crate::persistence::NewOrchestrationEvent {
            event_id: "evt-non-obj".to_owned(),
            event_type: "thread.activity-appended".to_owned(),
            aggregate_kind: "thread".to_owned(),
            aggregate_id: thread_id.clone(),
            occurred_at: AT.to_owned(),
            command_id: Some("cmd-non-obj".to_owned()),
            causation_event_id: None,
            correlation_id: Some("cmd-non-obj".to_owned()),
            metadata: json!({"requestId":"nonobj-1","requestKind":"file-change"}),
            payload: json!({
                "threadId": thread_id,
                "activity": {
                    "id": "act-non-obj",
                    "tone": "approval",
                    "kind": "approval.requested",
                    "summary": "Edit file",
                    "payload": "legacy-string",
                    "turnId": "turn-1",
                    "createdAt": AT
                }
            }),
        })
        .await
        .expect("append non-object event");
    engine
        .repositories()
        .database()
        .call(|connection| {
            connection.execute_batch(
                "DELETE FROM projection_thread_activities;
                 DELETE FROM projection_pending_approvals;
                 UPDATE projection_threads SET pending_approval_count = 0, pending_user_input_count = 0;
                 DELETE FROM projection_state WHERE projector IN (
                   'projection.thread-activities',
                   'projection.pending-approvals',
                   'projection.threads'
                 );",
            )?;
            Ok(())
        })
        .await
        .expect("reset projections");
    super::bootstrap_projectors(&engine.repositories(), &super::TestHooks::default())
        .await
        .expect("full projection rebuild");
    // Reused approval ID is STILL pending after rebuild.
    let reused_row = engine
        .repositories()
        .get_pending_approval(thread_id.clone(), "reuse-1".to_owned())
        .await
        .expect("get reused")
        .expect("reused row exists");
    assert_eq!(reused_row.status, "pending");
    // A delayed reply carrying a superseded openingActivityId MUST be rejected at admission
    // with STALE_PENDING_REQUEST_OPENING without touching the replacement opening.
    let stale_opening_err = engine
        .dispatch(OrchestrationCommand::ThreadApprovalRespond {
            command_id: "cmd-stale-opening-reuse".to_owned(),
            thread_id: thread_id.clone(),
            request_id: "reuse-1".to_owned(),
            opening_activity_id: Some("act-superseded-opening".to_owned()),
            decision: "accept".to_owned(),
            created_at: AT.to_owned(),
        })
        .await
        .expect_err("mismatched openingActivityId must be rejected at admission");
    assert!(
        matches!(
            stale_opening_err,
            super::OrchestrationError::Invariant { ref detail, .. }
                if detail == super::STALE_PENDING_REQUEST_OPENING
        ),
        "expected STALE_PENDING_REQUEST_OPENING, got {stale_opening_err:?}"
    );
    let reused_row_after = engine
        .repositories()
        .get_pending_approval(thread_id.clone(), "reuse-1".to_owned())
        .await
        .expect("get reused after")
        .expect("reused row still exists");
    assert_eq!(reused_row_after.status, "pending");
    let rebuilt_activities = engine
        .repositories()
        .list_activities_by_thread(thread_id.clone())
        .await
        .expect("rebuilt activities");
    let empty_kind_act = rebuilt_activities
        .iter()
        .find(|item| item.activity_id == "act-empty-kind")
        .expect("empty-kind activity");
    assert_eq!(
        empty_kind_act
            .payload
            .get("requestKind")
            .and_then(Value::as_str),
        Some("command"),
        "rebuild must replace empty requestKind with metadata.requestKind"
    );
    let non_obj_act = rebuilt_activities
        .iter()
        .find(|item| item.activity_id == "act-non-obj")
        .expect("non-obj activity");
    assert_eq!(
        non_obj_act.payload.get("requestId").and_then(Value::as_str),
        Some("nonobj-1")
    );
    assert_eq!(
        non_obj_act
            .payload
            .get("requestKind")
            .and_then(Value::as_str),
        Some("file-change")
    );

    // 3. Finding #8: change-feed transition filter selects confirmed stale failures while
    // excluding retryable failures.
    activity(
        &engine,
        &thread_id,
        "provider.approval.respond.failed",
        json!({"requestId":"reuse-1","detail":"Temporary HTTP 503 while contacting provider"}),
    )
    .await;
    activity(
        &engine,
        &thread_id,
        "provider.approval.respond.failed",
        json!({"requestId":"reuse-1","detail":"Unknown pending approval request reuse-1"}),
    )
    .await;
    activity(
        &engine,
        &thread_id,
        "provider.user-input.respond.failed",
        json!({"requestId":"q-feed-1","detail":"Stale pending user-input request q-feed-1: no active session"}),
    )
    .await;
    let feed = engine
        .repositories()
        .read_change_feed(crate::persistence::ChangeFeedQuery {
            after_sequence: 0,
            scan_limit: 500,
            parse_budget: 1_000_000,
            thread_id: Some(thread_id.clone()),
            after_activity: 0,
            activity_limit: 50,
        })
        .await
        .expect("read change feed");
    let failed_transitions: Vec<(&str, Option<&str>)> = feed
        .transitions
        .iter()
        .filter_map(|row| {
            let kind = row.activity_kind.as_deref()?;
            kind.ends_with(".respond.failed")
                .then_some((kind, row.request_id.as_deref()))
        })
        .collect();
    assert_eq!(
        failed_transitions,
        vec![
            ("provider.approval.respond.failed", Some("reuse-1")),
            ("provider.user-input.respond.failed", Some("q-feed-1")),
        ],
        "change feed must include only confirmed stale failures and exclude retryable HTTP 503"
    );
}

#[tokio::test]
async fn startup_reconciliation_and_expiry_preserve_custom_external_opencode_with_null_provider_name()
 {
    let (engine, thread_id) = engine().await;
    // Explicitly seed a legacy thread `model_selection_json` naming `codex` alongside the
    // session's `provider_name: None, provider_instance_id: Some("team-opencode")` so both
    // startup reconciliation and expiry must agree on the external OpenCode instance.
    let tid = thread_id.clone();
    engine
        .repositories()
        .database()
        .call(move |connection| {
            connection.execute(
                "UPDATE projection_threads
                 SET model_selection_json = '{\"provider\":\"codex\",\"instanceId\":\"codex\",\"model\":\"gpt-5\"}'
                 WHERE thread_id = ?1",
                [&tid],
            )?;
            Ok(())
        })
        .await
        .expect("seed legacy codex model_selection");
    // Persisted running session with `provider_name: None` and a custom external OpenCode instance.
    engine
        .dispatch(OrchestrationCommand::ThreadSessionSet {
            command_id: "custom-oc-run".to_owned(),
            thread_id: thread_id.clone(),
            session: super::SessionInput {
                thread_id: thread_id.clone(),
                status: "running".to_owned(),
                provider_name: None,
                provider_instance_id: Some("team-opencode".to_owned()),
                runtime_mode: "approval-required".to_owned(),
                active_turn_id: Some("turn-oc-1".to_owned()),
                last_error: None,
                last_error_class: None,
                last_error_reason: None,
                updated_at: AT.to_owned(),
            },
            compaction_id: None,
            context_limit: None,
            created_at: AT.to_owned(),
        })
        .await
        .expect("running custom opencode session");
    ask_both(&engine, &thread_id).await;

    // Production startup order: compute StartupProcessOwnership -> reconcile abandoned sessions ->
    // expire requests of settled sessions. Live asks on the external OpenCode server must survive!
    let ownership = StartupProcessOwnership::new([], ["team-opencode".to_owned()]);
    crate::production::provider_runtime::reconcile_abandoned_provider_sessions_with_ownership(
        &engine,
        Some(&ownership),
    )
    .await
    .expect("reconcile abandoned");
    let expired = engine
        .expire_requests_of_settled_sessions(&ownership)
        .await
        .expect("expire settled");
    assert_eq!(expired, 0, "external custom OpenCode asks must not expire");
    assert_eq!(
        open_requests(&engine, &thread_id).await,
        (1, 1),
        "both approval and question must remain open after startup reconciliation + expiry"
    );

    // Also verify the case where BOTH session.provider_name AND session.provider_instance_id are
    // None while provider_session_runtime carries the external OpenCode instance and
    // model_selection_json still names `codex`: startup must NOT fall back to `codex` and expire.
    let (engine2, thread_id2) = self::engine().await;
    let tid2 = thread_id2.clone();
    engine2
        .repositories()
        .database()
        .call(move |connection| {
            connection.execute(
                "UPDATE projection_threads
                 SET model_selection_json = '{\"provider\":\"codex\",\"instanceId\":\"codex\",\"model\":\"gpt-5\"}'
                 WHERE thread_id = ?1",
                [&tid2],
            )?;
            Ok(())
        })
        .await
        .expect("seed legacy codex model_selection 2");
    engine2
        .repositories()
        .upsert_provider_session_runtime(crate::persistence::ProviderSessionRuntime {
            thread_id: thread_id2.clone(),
            provider_name: "opencode".to_owned(),
            provider_instance_id: Some("team-opencode".to_owned()),
            adapter_key: "opencode".to_owned(),
            runtime_mode: "approval-required".to_owned(),
            status: "running".to_owned(),
            last_seen_at: AT.to_owned(),
            resume_cursor: None,
            runtime_payload: Some(json!({ "processOwner": "external" })),
        })
        .await
        .expect("seed external runtime row");
    engine2
        .dispatch(OrchestrationCommand::ThreadSessionSet {
            command_id: "runtime-only-oc-run".to_owned(),
            thread_id: thread_id2.clone(),
            session: super::SessionInput {
                thread_id: thread_id2.clone(),
                status: "running".to_owned(),
                provider_name: None,
                provider_instance_id: None,
                runtime_mode: "approval-required".to_owned(),
                active_turn_id: Some("turn-oc-2".to_owned()),
                last_error: None,
                last_error_class: None,
                last_error_reason: None,
                updated_at: AT.to_owned(),
            },
            compaction_id: None,
            context_limit: None,
            created_at: AT.to_owned(),
        })
        .await
        .expect("running session with null provider + null instance");
    ask_both(&engine2, &thread_id2).await;
    let payload2 = json!({ "processOwner": "external" });
    let ownership2 = StartupProcessOwnership::new(
        [(thread_id2.as_str(), Some("team-opencode"), Some(&payload2))],
        ["team-opencode".to_owned()],
    );
    crate::production::provider_runtime::reconcile_abandoned_provider_sessions_with_ownership(
        &engine2,
        Some(&ownership2),
    )
    .await
    .expect("reconcile abandoned 2");
    let expired2 = engine2
        .expire_requests_of_settled_sessions(&ownership2)
        .await
        .expect("expire settled 2");
    assert_eq!(
        expired2, 0,
        "runtime-identified external OpenCode asks must not expire"
    );
    assert_eq!(
        open_requests(&engine2, &thread_id2).await,
        (1, 1),
        "runtime-identified external OpenCode asks must remain open"
    );

    // Also verify when session.provider_name, session.provider_instance_id, AND
    // runtime.provider_instance_id are ALL None, while runtime.provider_name = "opencode" and
    // runtime_payload has processOwner: "external" alongside conflicting codex modelSelection.
    let (engine3, thread_id3) = self::engine().await;
    let tid3 = thread_id3.clone();
    engine3
        .repositories()
        .database()
        .call(move |connection| {
            connection.execute(
                "UPDATE projection_threads
                 SET model_selection_json = '{\"provider\":\"codex\",\"instanceId\":\"codex\",\"model\":\"gpt-5\"}'
                 WHERE thread_id = ?1",
                [&tid3],
            )?;
            Ok(())
        })
        .await
        .expect("seed legacy codex model_selection 3");
    engine3
        .repositories()
        .upsert_provider_session_runtime(crate::persistence::ProviderSessionRuntime {
            thread_id: thread_id3.clone(),
            provider_name: "opencode".to_owned(),
            provider_instance_id: None,
            adapter_key: "opencode".to_owned(),
            runtime_mode: "approval-required".to_owned(),
            status: "running".to_owned(),
            last_seen_at: AT.to_owned(),
            resume_cursor: None,
            runtime_payload: Some(json!({ "processOwner": "external" })),
        })
        .await
        .expect("seed runtime-provider-only external row");
    engine3
        .dispatch(OrchestrationCommand::ThreadSessionSet {
            command_id: "runtime-provider-only-oc-run".to_owned(),
            thread_id: thread_id3.clone(),
            session: super::SessionInput {
                thread_id: thread_id3.clone(),
                status: "running".to_owned(),
                provider_name: None,
                provider_instance_id: None,
                runtime_mode: "approval-required".to_owned(),
                active_turn_id: Some("turn-oc-3".to_owned()),
                last_error: None,
                last_error_class: None,
                last_error_reason: None,
                updated_at: AT.to_owned(),
            },
            compaction_id: None,
            context_limit: None,
            created_at: AT.to_owned(),
        })
        .await
        .expect("running session 3");
    ask_both(&engine3, &thread_id3).await;
    let payload3 = json!({ "processOwner": "external" });
    let ownership3 = StartupProcessOwnership::new(
        [(thread_id3.as_str(), None, Some(&payload3))],
        Vec::<String>::new(),
    );
    crate::production::provider_runtime::reconcile_abandoned_provider_sessions_with_ownership(
        &engine3,
        Some(&ownership3),
    )
    .await
    .expect("reconcile abandoned 3");
    let expired3 = engine3
        .expire_requests_of_settled_sessions(&ownership3)
        .await
        .expect("expire settled 3");
    assert_eq!(
        expired3, 0,
        "runtime.provider_name=opencode external owner must not expire despite codex modelSelection"
    );
    assert_eq!(
        open_requests(&engine3, &thread_id3).await,
        (1, 1),
        "asks on runtime.provider_name=opencode external server must remain open"
    );

    // Also verify a legacy row WITHOUT `processOwner` (runtime_payload: None) when
    // runtime.provider_name = "opencode", session/runtime instance IDs are NULL, and
    // model_selection_json carries a conflicting `codex` instanceId: startup must NOT pair
    // provider `opencode` with instanceId `codex` and falsely expire the asks.
    let (engine4, thread_id4) = self::engine().await;
    let tid4 = thread_id4.clone();
    engine4
        .repositories()
        .database()
        .call(move |connection| {
            connection.execute(
                "UPDATE projection_threads
                 SET model_selection_json = '{\"provider\":\"codex\",\"instanceId\":\"codex\",\"model\":\"gpt-5\"}'
                 WHERE thread_id = ?1",
                [&tid4],
            )?;
            Ok(())
        })
        .await
        .expect("seed legacy codex model_selection 4");
    engine4
        .repositories()
        .upsert_provider_session_runtime(crate::persistence::ProviderSessionRuntime {
            thread_id: thread_id4.clone(),
            provider_name: "opencode".to_owned(),
            provider_instance_id: Some(String::new()),
            adapter_key: "opencode".to_owned(),
            runtime_mode: "approval-required".to_owned(),
            status: "running".to_owned(),
            last_seen_at: AT.to_owned(),
            resume_cursor: None,
            runtime_payload: None,
        })
        .await
        .expect("seed legacy runtime row without processOwner");
    engine4
        .dispatch(OrchestrationCommand::ThreadSessionSet {
            command_id: "legacy-runtime-provider-oc-run".to_owned(),
            thread_id: thread_id4.clone(),
            session: super::SessionInput {
                thread_id: thread_id4.clone(),
                status: "running".to_owned(),
                provider_name: Some(String::new()),
                provider_instance_id: Some(String::new()),
                runtime_mode: "approval-required".to_owned(),
                active_turn_id: Some("turn-oc-4".to_owned()),
                last_error: None,
                last_error_class: None,
                last_error_reason: None,
                updated_at: AT.to_owned(),
            },
            compaction_id: None,
            context_limit: None,
            created_at: AT.to_owned(),
        })
        .await
        .expect("running session 4");
    ask_both(&engine4, &thread_id4).await;
    let ownership4 = StartupProcessOwnership::new(
        [(thread_id4.as_str(), Some(""), None)],
        ["team-opencode".to_owned()],
    );
    crate::production::provider_runtime::reconcile_abandoned_provider_sessions_with_ownership(
        &engine4,
        Some(&ownership4),
    )
    .await
    .expect("reconcile abandoned 4");
    let expired4 = engine4
        .expire_requests_of_settled_sessions(&ownership4)
        .await
        .expect("expire settled 4");
    assert_eq!(
        expired4, 0,
        "legacy opencode runtime row must not pair with conflicting codex modelSelection.instanceId"
    );
    assert_eq!(
        open_requests(&engine4, &thread_id4).await,
        (1, 1),
        "legacy opencode asks must remain open when an external server is configured"
    );
}
