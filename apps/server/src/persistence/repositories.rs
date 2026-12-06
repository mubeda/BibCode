//! SQLite repositories for the application tables created by `migrations`.
//!
//! Timestamps and identifiers deliberately remain strings: SQLite stores the
//! TypeScript implementation's ISO timestamps as `TEXT`, and these APIs must
//! not normalize or regenerate them while reading an existing database.

use std::cmp::min;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
#[cfg(test)]
use std::sync::{
    Mutex as StdMutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    auth::limits::{MAX_ACTIVE_PAIRING_OFFERS, MAX_ACTIVE_PAIRING_OFFERS_PER_PRINCIPAL},
    orchestration::{ProviderTurnDelivery, TurnDeliveryMode, TurnDeliveryState},
};

use super::{Database, PersistenceError, Result};

pub type Timestamp = String;

/// How many events one page holds when a caller walks the event log.
pub const EVENT_PAGE_SIZE: usize = 128;

/// Walks the event log after an exclusive sequence cursor, one bounded read at a time, so a
/// caller never holds more than [`EVENT_PAGE_SIZE`] events.
pub struct EventPages<'a> {
    repositories: &'a Repositories,
    cursor: i64,
}

impl EventPages<'_> {
    /// Returns the next page after the cursor, or `None` once a read finds no newer event.
    pub async fn next_page(&mut self) -> Result<Option<Vec<OrchestrationEvent>>> {
        let page = self
            .repositories
            .read_events_from_sequence(self.cursor, EVENT_PAGE_SIZE)
            .await?;
        let Some(last) = page.last() else {
            return Ok(None);
        };
        self.cursor = last.sequence;
        Ok(Some(page))
    }
}

#[derive(Clone, Debug)]
pub struct Repositories {
    database: Database,
    agent_claims: Arc<AgentClaimHook>,
    #[cfg(test)]
    delivery_test_hooks: Arc<DeliveryRepositoryTestHooks>,
}

/// The agent message claim gate, shared by every clone, and the signal a hold it decides sends.
#[derive(Default)]
struct AgentClaimHook {
    gate: std::sync::OnceLock<crate::agent_messaging::policy::AgentClaimGate>,
    holds: tokio::sync::Notify,
}

impl std::fmt::Debug for AgentClaimHook {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AgentClaimHook")
            .field("installed", &self.gate.get().is_some())
            .finish()
    }
}

#[cfg(test)]
#[derive(Debug, Default)]
struct DeliveryRepositoryTestHooks {
    fail_reads: AtomicBool,
    claim_calls: AtomicUsize,
    auth_session_reads: AtomicUsize,
    fail_auth_session_reads: AtomicBool,
    fail_after_confirm_renewal_promote: AtomicBool,
    pause_after_next_read: StdMutex<Option<ProviderTurnReadPause>>,
    pause_after_next_claim: StdMutex<Option<ProviderTurnReadPause>>,
}

#[cfg(test)]
#[derive(Clone, Debug)]
pub(crate) struct ProviderTurnReadPause {
    entered: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
}

#[cfg(test)]
impl ProviderTurnReadPause {
    pub(crate) async fn wait_until_entered(&self) {
        self.entered.notified().await;
    }

    pub(crate) fn release(&self) {
        self.release.notify_one();
    }
}

impl Repositories {
    pub fn new(database: Database) -> Self {
        Self {
            database,
            agent_claims: Arc::default(),
            #[cfg(test)]
            delivery_test_hooks: Arc::new(DeliveryRepositoryTestHooks::default()),
        }
    }

    /// Installs the agent message claim gate that `claim_provider_turn` asks first. The first
    /// install wins.
    pub(crate) fn set_agent_claim_gate(
        &self,
        gate: crate::agent_messaging::policy::AgentClaimGate,
    ) {
        let _ = self.agent_claims.gate.set(gate);
    }

    /// Whether the claim gate would make entry `command_id` wait (an open ask on its recipient,
    /// or a row it cannot read), so the delivery worker skips it instead of claiming it again.
    /// Reads only; a hold is still decided and written by the claim.
    pub(crate) async fn agent_claim_waits(&self, command_id: String) -> Result<bool> {
        let Some(gate) = self.agent_claims.gate.get().cloned() else {
            return Ok(false);
        };
        self.database
            .call(move |connection| {
                Ok(gate(connection, &command_id)
                    == crate::agent_messaging::policy::ClaimDecision::Wait)
            })
            .await
    }

    /// Wakes once after each hold the claim gate decided, so the entry can be withdrawn.
    pub(crate) async fn agent_claim_held(&self) {
        self.agent_claims.holds.notified().await;
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub async fn append_event(&self, event: NewOrchestrationEvent) -> Result<OrchestrationEvent> {
        self.database
            .call(move |connection| {
                connection.query_row(
                    "INSERT INTO orchestration_events ( \
                       event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, \
                       command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json \
                     ) VALUES (?, ?, ?, COALESCE(( \
                       SELECT stream_version + 1 FROM orchestration_events \
                       WHERE aggregate_kind = ? AND stream_id = ? \
                       ORDER BY stream_version DESC LIMIT 1 \
                     ), 0), ?, ?, ?, ?, ?, ?, ?, ?) \
                     RETURNING sequence, event_id, event_type, aggregate_kind, stream_id, occurred_at, \
                       command_id, causation_event_id, correlation_id, payload_json, metadata_json",
                    params![
                        event.event_id,
                        event.aggregate_kind,
                        event.aggregate_id,
                        event.aggregate_kind,
                        event.aggregate_id,
                        event.event_type,
                        event.occurred_at,
                        event.command_id,
                        event.causation_event_id,
                        event.correlation_id,
                        infer_actor_kind(&event),
                        encode_json(&event.payload)?,
                        encode_json(&event.metadata)?,
                    ],
                    decode_event,
                ).map_err(Into::into)
            })
            .await
    }

    /// Reads at most `limit` events after an exclusive sequence cursor.  Callers
    /// stream large replays by advancing the cursor to the last returned event.
    /// [`Repositories::event_pages`] walks the log that way in [`EVENT_PAGE_SIZE`] pages.
    pub async fn read_events_from_sequence(
        &self,
        sequence_exclusive: i64,
        limit: usize,
    ) -> Result<Vec<OrchestrationEvent>> {
        let limit = min(limit, i64::MAX as usize) as i64;
        self.database
            .call(move |connection| {
                let mut statement = connection.prepare(
                    "SELECT sequence, event_id, event_type, aggregate_kind, stream_id, occurred_at, \
                       command_id, causation_event_id, correlation_id, payload_json, metadata_json \
                     FROM orchestration_events \
                     WHERE sequence > ? \
                     ORDER BY sequence ASC LIMIT ?",
                )?;
                statement
                    .query_map(params![sequence_exclusive.max(0), limit], decode_event)?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(Into::into)
            })
            .await
    }

    /// Starts walking the event log after `sequence_exclusive`; see [`EventPages`].
    pub fn event_pages(&self, sequence_exclusive: i64) -> EventPages<'_> {
        EventPages {
            repositories: self,
            cursor: sequence_exclusive,
        }
    }

    /// The newest event sequence, and the newest agent activity id ever assigned (pruned rows
    /// included): the position `changes_since` starts from without a cursor.
    pub async fn change_feed_heads(&self) -> Result<(i64, i64)> {
        self.database
            .call(|connection| change_feed_heads(connection))
            .await
    }

    /// The content-free read behind `changes_since` (#139 slice X3), in one snapshot: at most
    /// `scan_limit` events after `after_sequence` (only `thread_id`'s when set), of which those
    /// that are transitions come back with ids, enums and timestamps extracted in SQL, and up
    /// to `activity_limit` agent activity rows after `after_activity`. No payload text is read
    /// into memory.
    pub async fn read_change_feed(&self, query: ChangeFeedQuery) -> Result<ChangeFeedRead> {
        self.database
            .call(move |connection| {
                let transaction = connection.transaction()?;
                let read = read_change_feed(&transaction, &query)?;
                transaction.commit()?;
                Ok(read)
            })
            .await
    }

    pub async fn max_event_sequence(&self) -> Result<i64> {
        self.database
            .call(|connection| {
                connection
                    .query_row(
                        "SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn upsert_command_receipt(&self, row: CommandReceipt) -> Result<()> {
        self.database.call(move |connection| {
            connection.execute(
                "INSERT INTO orchestration_command_receipts ( \
                   command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest \
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (command_id) DO UPDATE SET \
                   aggregate_kind = excluded.aggregate_kind, aggregate_id = excluded.aggregate_id, \
                   accepted_at = excluded.accepted_at, result_sequence = excluded.result_sequence, \
                   status = excluded.status, error = excluded.error, payload_digest = excluded.payload_digest",
                params![row.command_id, row.aggregate_kind, row.aggregate_id, row.accepted_at, row.result_sequence, row.status, row.error, row.payload_digest],
            )?;
            Ok(())
        }).await
    }

    /// Finalizes a command only when its identity is still absent or held by the exact matching
    /// reservation. An accepted/rejected or differently owned receipt is never overwritten.
    pub async fn finalize_command_receipt(&self, row: CommandReceipt) -> Result<()> {
        self.database
            .call(move |connection| finalize_command_receipt_on(connection, row))
            .await
    }

    pub async fn get_command_receipt(&self, command_id: String) -> Result<Option<CommandReceipt>> {
        self.database.call(move |connection| connection.query_row(
            "SELECT command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest \
             FROM orchestration_command_receipts WHERE command_id = ?",
            [command_id], decode_command_receipt).optional().map_err(Into::into)).await
    }

    pub async fn prepare_worktree_removal_receipt(
        &self,
        row: WorktreeRemovalReceipt,
    ) -> Result<WorktreeRemovalReceipt> {
        self.database
            .call(move |connection| {
                connection.execute(
                    "INSERT OR IGNORE INTO worktree_removal_receipts (\
                       owner_thread_id, project_cwd, worktree_path, identity_nonce, state, created_at, updated_at\
                     ) VALUES (?, ?, ?, ?, 'prepared', \
                       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
                    params![
                        &row.owner_thread_id,
                        &row.project_cwd,
                        &row.worktree_path,
                        &row.identity_nonce,
                    ],
                )?;
                connection
                    .query_row(
                        "SELECT owner_thread_id, project_cwd, worktree_path, identity_nonce, state, created_at, updated_at \
                         FROM worktree_removal_receipts WHERE owner_thread_id = ?",
                        [row.owner_thread_id],
                        decode_worktree_removal_receipt,
                    )
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn get_worktree_removal_receipt(
        &self,
        owner_thread_id: String,
    ) -> Result<Option<WorktreeRemovalReceipt>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "SELECT owner_thread_id, project_cwd, worktree_path, identity_nonce, state, created_at, updated_at \
                         FROM worktree_removal_receipts WHERE owner_thread_id = ?",
                        [owner_thread_id],
                        decode_worktree_removal_receipt,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn complete_worktree_removal_receipt(
        &self,
        owner_thread_id: String,
        identity_nonce: String,
    ) -> Result<()> {
        self.database
            .call(move |connection| {
                let updated = connection.execute(
                    "UPDATE worktree_removal_receipts SET state = 'removed', \
                       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
                     WHERE owner_thread_id = ? AND identity_nonce = ? AND state = 'prepared'",
                    params![owner_thread_id, identity_nonce],
                )?;
                if updated != 1 {
                    return Err(PersistenceError::Corrupt(
                        "worktree removal receipt changed before completion".to_owned(),
                    ));
                }
                Ok(())
            })
            .await
    }

    /// Records that BiBCode created a worktree at `worktree_path`. A creation at a path that
    /// still has a record replaces it with a new `record_id`, which is returned.
    pub async fn record_worktree_creation(
        &self,
        project_cwd: &str,
        worktree_path: &str,
    ) -> Result<i64> {
        let (project_cwd, worktree_path) = (project_cwd.to_owned(), worktree_path.to_owned());
        self.database
            .call(move |connection| {
                connection.execute(
                    "INSERT OR REPLACE INTO worktree_creation_records (worktree_path, project_cwd, created_at) \
                     VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
                    params![worktree_path, project_cwd],
                )?;
                Ok(connection.last_insert_rowid())
            })
            .await
    }

    /// The `record_id` of the current creation record at `worktree_path`, written under any
    /// project spelling.
    pub async fn worktree_creation_record_id(&self, worktree_path: &str) -> Result<Option<i64>> {
        let worktree_path = worktree_path.to_owned();
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "SELECT record_id FROM worktree_creation_records WHERE worktree_path = ?",
                        [worktree_path],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    /// Deletes exactly the creation record `record_id`, and never a later one at its path.
    pub async fn reap_worktree_creation_record(&self, record_id: i64) -> Result<()> {
        self.database
            .call(move |connection| {
                connection.execute(
                    "DELETE FROM worktree_creation_records WHERE record_id = ?",
                    [record_id],
                )?;
                Ok(())
            })
            .await
    }

    pub async fn list_worktree_creation_records(&self) -> Result<Vec<WorktreeCreationRecord>> {
        self.database
            .call(move |connection| {
                connection
                    .prepare(
                        "SELECT record_id, project_cwd, worktree_path FROM worktree_creation_records \
                         ORDER BY worktree_path",
                    )?
                    .query_map([], |row| {
                        Ok(WorktreeCreationRecord {
                            record_id: row.get(0)?,
                            project_cwd: row.get(1)?,
                            worktree_path: row.get(2)?,
                        })
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(Into::into)
            })
            .await
    }

    /// The worktree paths of removals that were prepared and never completed, in every project.
    pub async fn list_incomplete_worktree_removal_paths(&self) -> Result<Vec<String>> {
        self.database
            .call(move |connection| {
                connection
                    .prepare(
                        "SELECT DISTINCT worktree_path FROM worktree_removal_receipts \
                         WHERE state = 'prepared' ORDER BY worktree_path",
                    )?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn upsert_checkpoint_diff_blob(&self, row: CheckpointDiffBlob) -> Result<()> {
        self.database.call(move |connection| {
            connection.execute(
                "INSERT INTO checkpoint_diff_blobs (thread_id, from_turn_count, to_turn_count, diff, created_at) \
                 VALUES (?, ?, ?, ?, ?) \
                 ON CONFLICT (thread_id, from_turn_count, to_turn_count) DO UPDATE SET \
                   diff = excluded.diff, created_at = excluded.created_at",
                params![row.thread_id, row.from_turn_count, row.to_turn_count, row.diff, row.created_at],
            )?;
            Ok(())
        }).await
    }

    pub async fn list_checkpoint_diff_blobs_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<CheckpointDiffBlob>> {
        self.database.call(move |connection| collect(
            connection,
            "SELECT thread_id, from_turn_count, to_turn_count, diff, created_at FROM checkpoint_diff_blobs WHERE thread_id = ? ORDER BY to_turn_count ASC",
            [thread_id],
            decode_checkpoint_diff_blob,
        )).await
    }

    pub async fn upsert_provider_session_runtime(&self, row: ProviderSessionRuntime) -> Result<()> {
        self.database.call(move |connection| {
            connection.execute(
                "INSERT INTO provider_session_runtime ( \
                   thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, \
                   last_seen_at, resume_cursor_json, runtime_payload_json \
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (thread_id) DO UPDATE SET \
                   provider_name = excluded.provider_name, provider_instance_id = excluded.provider_instance_id, \
                   adapter_key = excluded.adapter_key, runtime_mode = excluded.runtime_mode, \
                   status = excluded.status, last_seen_at = excluded.last_seen_at, \
                   resume_cursor_json = excluded.resume_cursor_json, runtime_payload_json = excluded.runtime_payload_json",
                params![row.thread_id, row.provider_name, row.provider_instance_id, row.adapter_key, row.runtime_mode, row.status, row.last_seen_at, optional_json(&row.resume_cursor)?, optional_json(&row.runtime_payload)?],
            )?;
            Ok(())
        }).await
    }

    /// Preserve resumable state only while its thread still exists and is not deleted.
    /// The existence check covers both insertion and conflict updates in one statement.
    pub(crate) async fn upsert_provider_session_runtime_if_thread_live(
        &self,
        row: ProviderSessionRuntime,
    ) -> Result<bool> {
        self.database.call(move |connection| {
            let written = connection.execute(
                "INSERT INTO provider_session_runtime ( \
                   thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, \
                   last_seen_at, resume_cursor_json, runtime_payload_json \
                 ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 \
                   WHERE EXISTS (SELECT 1 FROM projection_threads WHERE thread_id = ?1 AND deleted_at IS NULL) \
                 ON CONFLICT (thread_id) DO UPDATE SET \
                   provider_name = excluded.provider_name, provider_instance_id = excluded.provider_instance_id, \
                   adapter_key = excluded.adapter_key, runtime_mode = excluded.runtime_mode, \
                   status = excluded.status, last_seen_at = excluded.last_seen_at, \
                   resume_cursor_json = excluded.resume_cursor_json, runtime_payload_json = excluded.runtime_payload_json",
                params![row.thread_id, row.provider_name, row.provider_instance_id, row.adapter_key, row.runtime_mode, row.status, row.last_seen_at, optional_json(&row.resume_cursor)?, optional_json(&row.runtime_payload)?],
            )?;
            Ok(written != 0)
        }).await
    }

    /// Links resumable state to a live thread only when the thread has none yet and has not
    /// admitted a turn or user message, so a conversation the thread started is never replaced.
    pub(crate) async fn insert_provider_session_runtime_if_absent_for_live_thread(
        &self,
        row: ProviderSessionRuntime,
    ) -> Result<bool> {
        self.database.call(move |connection| {
            let written = connection.execute(
                "INSERT INTO provider_session_runtime ( \
                   thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, \
                   last_seen_at, resume_cursor_json, runtime_payload_json \
                 ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 \
                   WHERE EXISTS (SELECT 1 FROM projection_threads WHERE thread_id = ?1 AND deleted_at IS NULL \
                   AND latest_turn_id IS NULL AND latest_user_message_at IS NULL) \
                 ON CONFLICT (thread_id) DO NOTHING",
                params![row.thread_id, row.provider_name, row.provider_instance_id, row.adapter_key, row.runtime_mode, row.status, row.last_seen_at, optional_json(&row.resume_cursor)?, optional_json(&row.runtime_payload)?],
            )?;
            Ok(written != 0)
        }).await
    }

    /// Native provider session IDs mapped to a thread that delivered turns to them or can
    /// resume them.
    pub(crate) async fn list_provider_session_owners(&self) -> Result<Vec<(String, String)>> {
        self.database
            .call(|connection| {
                collect(
                    connection,
                    "SELECT provider_session_id, thread_id FROM provider_turn_outbox \
                       WHERE provider_session_id IS NOT NULL \
                     UNION SELECT json_extract(resume_cursor_json, '$.sessionId'), thread_id \
                       FROM provider_session_runtime \
                       WHERE json_type(resume_cursor_json, '$.sessionId') = 'text' \
                     UNION SELECT json_extract(resume_cursor_json, '$.threadId'), thread_id \
                       FROM provider_session_runtime \
                       WHERE json_type(resume_cursor_json, '$.threadId') = 'text'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .await
    }

    pub async fn get_provider_session_runtime(
        &self,
        thread_id: String,
    ) -> Result<Option<ProviderSessionRuntime>> {
        self.database.call(move |connection| connection.query_row(
            "SELECT thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, \
             last_seen_at, resume_cursor_json, runtime_payload_json FROM provider_session_runtime \
             WHERE thread_id = ?", [thread_id], decode_provider_runtime).optional().map_err(Into::into)).await
    }

    pub async fn list_provider_session_runtimes(&self) -> Result<Vec<ProviderSessionRuntime>> {
        self.database.call(|connection| collect(connection, "SELECT thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, last_seen_at, resume_cursor_json, runtime_payload_json FROM provider_session_runtime ORDER BY last_seen_at ASC, thread_id ASC", [], decode_provider_runtime)).await
    }

    pub async fn delete_provider_session_runtime(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM provider_session_runtime WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    pub async fn upsert_project(&self, row: ProjectionProject) -> Result<()> {
        self.database.call(move |connection| {
            connection.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, worktree_discovery_json, created_at, updated_at, deleted_at, repository_identity_json, code_review_prompt) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (project_id) DO UPDATE SET \
                   title=excluded.title, workspace_root=excluded.workspace_root, \
                   default_model_selection_json=excluded.default_model_selection_json, scripts_json=excluded.scripts_json, worktree_discovery_json=excluded.worktree_discovery_json, \
                   created_at=excluded.created_at, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at, repository_identity_json=excluded.repository_identity_json, code_review_prompt=excluded.code_review_prompt",
                params![row.project_id, row.title, row.workspace_root, optional_json(&row.default_model_selection)?, encode_json(&row.scripts)?, encode_json(&row.worktree_discovery)?, row.created_at, row.updated_at, row.deleted_at, optional_json(&row.repository_identity)?, row.code_review_prompt],
            )?; Ok(())
        }).await
    }

    pub async fn get_project(&self, project_id: String) -> Result<Option<ProjectionProject>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &format!("{PROJECT_SELECT} WHERE project_id = ?"),
                        [project_id],
                        decode_project,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn list_projects(&self) -> Result<Vec<ProjectionProject>> {
        self.database
            .call(|connection| {
                collect(
                    connection,
                    &format!("{PROJECT_SELECT}{PROJECT_LIST_ORDER}"),
                    [],
                    decode_project,
                )
            })
            .await
    }

    /// Reads, in one SQLite job, the rows a live (`archived == false`) or archived shell
    /// snapshot shows. Threads must be undeleted and have a project row. Previews need only
    /// the newest rows, so for each thread this reads every message tied for the newest
    /// `user` and `assistant` message, and, when the latest turn is running, every `tool`
    /// activity tied for its newest; ties keep the per-thread list order.
    pub async fn load_shell_snapshot_rows(&self, archived: bool) -> Result<ShellSnapshotRows> {
        self.database
            .call(move |connection| {
                let archive_filter = if archived {
                    "archived_at IS NOT NULL"
                } else {
                    "archived_at IS NULL"
                };
                let mut rows = ShellSnapshotRows {
                    projects: collect(
                        connection,
                        &format!("{PROJECT_SELECT}{PROJECT_LIST_ORDER}"),
                        [],
                        decode_project,
                    )?,
                    threads: collect(
                        connection,
                        &format!(
                            "{THREAD_SELECT} WHERE deleted_at IS NULL AND {archive_filter} \
                             AND project_id IN (SELECT project_id FROM projection_projects) \
                             ORDER BY thread_id ASC"
                        ),
                        [],
                        decode_thread,
                    )?,
                    sessions: Vec::new(),
                    latest_turns: Vec::new(),
                    preview_messages: Vec::new(),
                    preview_activities: Vec::new(),
                    states: collect(
                        connection,
                        PROJECTION_STATE_LIST,
                        [],
                        decode_projection_state,
                    )?,
                };
                read_shell_thread_rows(connection, &mut rows)?;
                Ok(rows)
            })
            .await
    }

    /// The live shell capped for #223: every live, card-backing or `forced` thread and the
    /// most recent finished ones, with the per-thread reads for those only, and what each
    /// project and checkout left out.
    pub async fn load_capped_shell_snapshot_rows(
        &self,
        forced: HashSet<String>,
    ) -> Result<(ShellSnapshotRows, Vec<ShellOlderCount>)> {
        self.database
            .call(move |connection| {
                let threads = live_shell_threads(connection)?;
                let kept = shell_kept_ids(&threads, &shell_live_thread_ids(connection)?, &forced);
                let mut older = HashMap::<(String, Option<Option<String>>), usize>::new();
                let mut kept_threads = Vec::new();
                for thread in threads {
                    if kept.contains(&thread.thread_id) {
                        kept_threads.push(thread);
                        continue;
                    }
                    let chats_in = (thread.kind == "panel").then(|| thread.worktree_path.clone());
                    *older.entry((thread.project_id, chats_in)).or_default() += 1;
                }
                let mut rows = ShellSnapshotRows {
                    projects: collect(
                        connection,
                        &format!("{PROJECT_SELECT}{PROJECT_LIST_ORDER}"),
                        [],
                        decode_project,
                    )?,
                    threads: kept_threads,
                    sessions: Vec::new(),
                    latest_turns: Vec::new(),
                    preview_messages: Vec::new(),
                    preview_activities: Vec::new(),
                    states: collect(
                        connection,
                        PROJECTION_STATE_LIST,
                        [],
                        decode_projection_state,
                    )?,
                };
                read_shell_thread_rows(connection, &mut rows)?;
                let mut older = older
                    .into_iter()
                    .map(|((project_id, chats_in), count)| ShellOlderCount {
                        project_id,
                        chats_in,
                        count,
                    })
                    .collect::<Vec<_>>();
                older.sort_by(|left, right| {
                    (&left.project_id, &left.chats_in).cmp(&(&right.project_id, &right.chats_in))
                });
                Ok((rows, older))
            })
            .await
    }

    /// One page of the threads a capped shell leaves out (or, with `query`, of every unarchived
    /// thread of the scope), newest first after `after`, with the shell's per-thread reads for
    /// the page. The flag says whether more remain.
    pub async fn list_older_thread_rows(
        &self,
        scope: OlderThreadsScope,
        query: Option<String>,
        after: Option<(String, String)>,
        limit: usize,
        forced: HashSet<String>,
    ) -> Result<(ShellSnapshotRows, bool)> {
        self.database
            .call(move |connection| {
                let threads = live_shell_threads(connection)?;
                let kept = shell_kept_ids(&threads, &shell_live_thread_ids(connection)?, &forced);
                let with_session = if matches!(scope, OlderThreadsScope::Agents) {
                    let mut statement =
                        connection.prepare("SELECT thread_id FROM projection_thread_sessions")?;
                    statement
                        .query_map([], |row| row.get::<_, String>(0))?
                        .collect::<rusqlite::Result<HashSet<_>>>()?
                } else {
                    HashSet::new()
                };
                let needle = query.map(|query| query.to_lowercase());
                let mut page = threads
                    .into_iter()
                    .filter(|thread| {
                        let in_scope = match &scope {
                            OlderThreadsScope::Project(project_id) => {
                                thread.project_id == *project_id && thread.kind != "panel"
                            }
                            OlderThreadsScope::Checkout(project_id, worktree_path) => {
                                thread.project_id == *project_id
                                    && thread.kind == "panel"
                                    && thread.worktree_path == *worktree_path
                            }
                            OlderThreadsScope::Agents => with_session.contains(&thread.thread_id),
                            OlderThreadsScope::Search => true,
                        };
                        in_scope
                            && match &needle {
                                // A search finds kept threads too: the caller merges by id.
                                Some(needle) => thread.title.to_lowercase().contains(needle),
                                None => !kept.contains(&thread.thread_id),
                            }
                    })
                    .filter(|thread| match &after {
                        Some((key, thread_id)) => {
                            (shell_recency_key(thread), thread.thread_id.as_str())
                                < (key.as_str(), thread_id.as_str())
                        }
                        None => true,
                    })
                    .collect::<Vec<_>>();
                page.sort_by(newest_shell_thread_first);
                let more = page.len() > limit;
                page.truncate(limit);
                let mut rows = ShellSnapshotRows {
                    projects: Vec::new(),
                    threads: page,
                    sessions: Vec::new(),
                    latest_turns: Vec::new(),
                    preview_messages: Vec::new(),
                    preview_activities: Vec::new(),
                    states: Vec::new(),
                };
                read_shell_thread_rows(connection, &mut rows)?;
                Ok((rows, more))
            })
            .await
    }

    /// The named threads, live or archived, that are undeleted and have a project row, with
    /// the shell's per-thread reads.
    pub async fn load_thread_shell_rows(
        &self,
        thread_ids: Vec<String>,
    ) -> Result<ShellSnapshotRows> {
        self.database
            .call(move |connection| {
                let mut statement = connection.prepare(&format!(
                    "{THREAD_SELECT} WHERE thread_id = ? AND deleted_at IS NULL \
                     AND project_id IN (SELECT project_id FROM projection_projects)"
                ))?;
                let mut threads = Vec::new();
                for thread_id in &thread_ids {
                    threads.extend(statement.query_row([thread_id], decode_thread).optional()?);
                }
                let mut rows = ShellSnapshotRows {
                    projects: Vec::new(),
                    threads,
                    sessions: Vec::new(),
                    latest_turns: Vec::new(),
                    preview_messages: Vec::new(),
                    preview_activities: Vec::new(),
                    states: Vec::new(),
                };
                read_shell_thread_rows(connection, &mut rows)?;
                Ok(rows)
            })
            .await
    }

    /// Which of `thread_ids` are in the live shell now: undeleted, unarchived, with a project.
    pub async fn live_shell_thread_ids_among(
        &self,
        thread_ids: Vec<String>,
    ) -> Result<HashSet<String>> {
        self.database
            .call(move |connection| {
                let mut statement = connection.prepare(
                    "SELECT thread_id FROM projection_threads WHERE thread_id = ? \
                     AND deleted_at IS NULL AND archived_at IS NULL \
                     AND project_id IN (SELECT project_id FROM projection_projects)",
                )?;
                let mut live = HashSet::new();
                for thread_id in &thread_ids {
                    live.extend(
                        statement
                            .query_row([thread_id], |row| row.get::<_, String>(0))
                            .optional()?,
                    );
                }
                Ok(live)
            })
            .await
    }

    /// Establishes the durable repository identity exactly once and then compares only.
    pub async fn pin_project_worktree_repository_key(
        &self,
        project_id: String,
        repository_key: String,
    ) -> Result<Option<WorktreeRepositoryPinOutcome>> {
        self.database
            .call(move |connection| {
                let established = connection.execute(
                    "INSERT INTO project_worktree_repository_pins (project_id, repository_key) \
                     SELECT ?, ? WHERE EXISTS (SELECT 1 FROM projection_projects WHERE project_id = ?) \
                     ON CONFLICT (project_id) DO NOTHING",
                    params![project_id, repository_key, project_id],
                )?;
                let pinned = connection
                    .query_row(
                        "SELECT pins.repository_key FROM projection_projects AS projects \
                         LEFT JOIN project_worktree_repository_pins AS pins USING (project_id) \
                         WHERE projects.project_id = ?",
                        [&project_id],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()?;
                let Some(pinned) = pinned else {
                    return Ok(None);
                };
                let Some(pinned_repository_key) = pinned else {
                    return Ok(None);
                };
                if established == 1 {
                    Ok(Some(WorktreeRepositoryPinOutcome::Established))
                } else if pinned_repository_key == repository_key {
                    Ok(Some(WorktreeRepositoryPinOutcome::Matched))
                } else {
                    Ok(Some(WorktreeRepositoryPinOutcome::Mismatch {
                        pinned_repository_key,
                    }))
                }
            })
            .await
    }

    /// Atomically establishes an immutable command identity without overwriting an existing
    /// receipt. A matching reserved receipt is intentionally resumable after interruption.
    pub async fn reserve_command_receipt(
        &self,
        row: CommandReceipt,
    ) -> Result<(CommandReceipt, bool)> {
        self.database
            .call(move |connection| {
                let inserted = connection.execute(
                    "INSERT OR IGNORE INTO orchestration_command_receipts (\
                       command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest\
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    params![
                        row.command_id,
                        row.aggregate_kind,
                        row.aggregate_id,
                        row.accepted_at,
                        row.result_sequence,
                        row.status,
                        row.error,
                        row.payload_digest
                    ],
                )?;
                let receipt = connection
                    .query_row(
                        "SELECT command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest \
                         FROM orchestration_command_receipts WHERE command_id = ?",
                        [&row.command_id],
                        decode_command_receipt,
                    )
                    .map_err(crate::persistence::PersistenceError::from)?;
                Ok((receipt, inserted == 1))
            })
            .await
    }

    pub async fn release_reserved_command_receipt(
        &self,
        command_id: String,
        aggregate_kind: String,
        aggregate_id: String,
        payload_digest: String,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                connection
                    .execute(
                        "DELETE FROM orchestration_command_receipts \
                         WHERE command_id = ? AND aggregate_kind = ? AND aggregate_id = ? \
                           AND payload_digest = ? AND status = 'reserved'",
                        params![command_id, aggregate_kind, aggregate_id, payload_digest],
                    )
                    .map(|deleted| deleted == 1)
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn prepare_reserved_command_receipt(
        &self,
        command_id: String,
        payload_digest: String,
    ) -> Result<Option<CommandReceipt>> {
        self.database
            .call(move |connection| {
                connection.execute(
                    "UPDATE orchestration_command_receipts SET status = 'prepared' \
                     WHERE command_id = ? AND payload_digest = ? AND status = 'reserved'",
                    params![command_id, payload_digest],
                )?;
                connection
                    .query_row(
                        "SELECT command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest \
                         FROM orchestration_command_receipts WHERE command_id = ?",
                        [&command_id],
                        decode_command_receipt,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn verify_prepared_command_receipt(
        &self,
        command_id: String,
        aggregate_kind: String,
        aggregate_id: String,
        payload_digest: String,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM orchestration_command_receipts \
                         WHERE command_id = ? AND aggregate_kind = ? AND aggregate_id = ? \
                           AND payload_digest = ? AND status = 'prepared')",
                        params![command_id, aggregate_kind, aggregate_id, payload_digest],
                        |row| row.get(0),
                    )
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn delete_project(&self, project_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_projects WHERE project_id = ?",
            project_id,
        )
        .await
    }

    pub async fn upsert_thread(&self, row: ProjectionThread) -> Result<()> {
        self.database.call(move |connection| {
            connection.execute(
                "INSERT INTO projection_threads (thread_id, project_id, title, kind, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, latest_user_message_at, pending_approval_count, pending_user_input_count, has_actionable_proposed_plan, deleted_at, host_thread_id, side_chat, code_review) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (thread_id) DO UPDATE SET \
                   project_id=excluded.project_id, title=excluded.title, kind=excluded.kind, model_selection_json=excluded.model_selection_json, runtime_mode=excluded.runtime_mode, interaction_mode=excluded.interaction_mode, branch=excluded.branch, worktree_path=excluded.worktree_path, latest_turn_id=excluded.latest_turn_id, created_at=excluded.created_at, updated_at=excluded.updated_at, archived_at=excluded.archived_at, latest_user_message_at=excluded.latest_user_message_at, pending_approval_count=excluded.pending_approval_count, pending_user_input_count=excluded.pending_user_input_count, has_actionable_proposed_plan=excluded.has_actionable_proposed_plan, deleted_at=excluded.deleted_at, host_thread_id=excluded.host_thread_id, side_chat=excluded.side_chat, code_review=excluded.code_review",
                params![row.thread_id,row.project_id,row.title,row.kind,encode_json(&row.model_selection)?,row.runtime_mode,row.interaction_mode,row.branch,row.worktree_path,row.latest_turn_id,row.created_at,row.updated_at,row.archived_at,row.latest_user_message_at,row.pending_approval_count,row.pending_user_input_count,row.has_actionable_proposed_plan,row.deleted_at,row.host_thread_id,row.side_chat,row.code_review],
            )?; Ok(())
        }).await
    }

    pub async fn get_thread(&self, thread_id: String) -> Result<Option<ProjectionThread>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(THREAD_SELECT.to_owned() + " WHERE thread_id = ?"),
                        [thread_id],
                        decode_thread,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn list_threads_by_project(
        &self,
        project_id: String,
    ) -> Result<Vec<ProjectionThread>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &(THREAD_SELECT.to_owned()
                        + " WHERE project_id = ? ORDER BY created_at ASC, thread_id ASC"),
                    [project_id],
                    decode_thread,
                )
            })
            .await
    }

    /// Reads the project and its canonical worktree-owning threads in one SQLite job.
    ///
    /// Panel and deleted threads cannot claim worktrees. The extra sentinel row reports
    /// truncation without allowing the returned collection to exceed `limit`.
    pub async fn load_worktree_catalog_projection(
        &self,
        project_id: String,
        limit: usize,
    ) -> Result<Option<WorktreeCatalogProjection>> {
        let limit = min(limit, 512);
        self.database
            .call(move |connection| {
                let Some(project) = connection
                    .query_row(
                        &format!("{PROJECT_SELECT} WHERE project_id = ?"),
                        [&project_id],
                        decode_project,
                    )
                    .optional()?
                else {
                    return Ok(None);
                };
                let sentinel_limit = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
                let mut threads = collect(
                    connection,
                    &(THREAD_SELECT.to_owned()
                        + " WHERE project_id = ? AND kind <> 'panel' AND deleted_at IS NULL ORDER BY created_at ASC, thread_id ASC LIMIT ?"),
                    params![project_id, sentinel_limit],
                    decode_thread,
                )?;
                let truncated = threads.len() > limit;
                threads.truncate(limit);
                Ok(Some(WorktreeCatalogProjection {
                    project,
                    threads,
                    truncated,
                }))
            })
            .await
    }

    pub async fn delete_thread(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_threads WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    pub async fn upsert_message(&self, row: ProjectionThreadMessage) -> Result<()> {
        self.database.call(move |connection| {
            let attachments = row.attachments.as_ref().map(encode_json).transpose()?;
            connection.execute(
                "INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, delivery_state, delivery_provider, delivery_detail, created_at, updated_at, delivery_mode, delivery_held, delivery_reason, delivery_provider_instance_id) \
                 VALUES (?, ?, ?, ?, ?, COALESCE(?, (SELECT attachments_json FROM projection_thread_messages WHERE message_id = ?)), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (message_id) DO UPDATE SET \
                   thread_id=excluded.thread_id, turn_id=excluded.turn_id, role=excluded.role, text=excluded.text, \
                   attachments_json=COALESCE(excluded.attachments_json, projection_thread_messages.attachments_json), \
                   is_streaming=excluded.is_streaming, delivery_state=excluded.delivery_state, delivery_provider=excluded.delivery_provider, delivery_detail=excluded.delivery_detail, delivery_mode=excluded.delivery_mode, delivery_held=excluded.delivery_held, delivery_reason=excluded.delivery_reason, delivery_provider_instance_id=excluded.delivery_provider_instance_id, created_at=excluded.created_at, updated_at=excluded.updated_at",
                params![row.message_id,row.thread_id,row.turn_id,row.role,row.text,attachments,row.message_id,i64::from(row.is_streaming),row.delivery_state,row.delivery_provider,row.delivery_detail,row.created_at,row.updated_at,row.delivery_mode,row.delivery_held,row.delivery_reason,row.delivery_provider_instance_id],
            )?; Ok(())
        }).await
    }

    pub async fn get_provider_turn_delivery(
        &self,
        command_id: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(PROVIDER_TURN_DELIVERY_SELECT.to_owned() + " WHERE command_id = ?"),
                        [command_id],
                        decode_provider_turn_delivery,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn list_provider_turn_deliveries(
        &self,
        states: Vec<TurnDeliveryState>,
    ) -> Result<Vec<ProviderTurnDelivery>> {
        #[cfg(test)]
        if self.delivery_test_hooks.fail_reads.load(Ordering::SeqCst) {
            return Err(PersistenceError::WorkerUnavailable);
        }
        if states.is_empty() {
            return Ok(Vec::new());
        }
        #[cfg(test)]
        let pause_after_read = states.contains(&TurnDeliveryState::Pending);
        let result = self
            .database
            .call(move |connection| {
                let values = states
                    .iter()
                    .map(|state| state.as_str())
                    .collect::<Vec<_>>();
                let placeholders = std::iter::repeat_n("?", values.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                collect(
                    connection,
                    &(PROVIDER_TURN_DELIVERY_SELECT.to_owned()
                        + " WHERE state IN ("
                        + &placeholders
                        + ") ORDER BY created_at ASC, command_id ASC"),
                    rusqlite::params_from_iter(values),
                    decode_provider_turn_delivery,
                )
            })
            .await;
        #[cfg(test)]
        if pause_after_read {
            let pause = self
                .delivery_test_hooks
                .pause_after_next_read
                .lock()
                .expect("provider turn read pause mutex")
                .take();
            if let Some(pause) = pause {
                pause.entered.notify_one();
                pause.release.notified().await;
            }
        }
        result
    }

    pub async fn get_provider_turn_delivery_for_message(
        &self,
        thread_id: String,
        message_id: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(PROVIDER_TURN_DELIVERY_SELECT.to_owned()
                            + " WHERE thread_id = ? AND message_id = ?"),
                        params![thread_id, message_id],
                        decode_provider_turn_delivery,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub(crate) async fn get_queued_provider_turn_head(
        &self,
        thread_id: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database
            .call(move |connection| queued_provider_turn_head_on(connection, &thread_id))
            .await
    }

    pub async fn can_promote_queued_provider_turn(
        &self,
        thread_id: String,
        message_id: String,
        automatic: bool,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                can_promote_queued_provider_turn_on(connection, &thread_id, &message_id, automatic)
            })
            .await
    }

    /// Whether a new turn on `thread_id` must wait although the thread is not running: it has
    /// a pending approval, an open question, a held queued delivery, or a session that ended in
    /// `error`. A person's send is queued then, so it never answers the approval or question
    /// and never starts ahead of a paused queue.
    pub async fn thread_blocks_new_turn(&self, thread_id: String) -> Result<bool> {
        self.database
            .call(move |connection| {
                let open_user_inputs = open_blocking_user_input_requests_sql("?1");
                connection
                    .query_row(
                        &format!(
                            "SELECT EXISTS(SELECT 1 FROM projection_pending_approvals WHERE thread_id = ?1 AND status = 'pending')
                               OR EXISTS({open_user_inputs})
                               OR EXISTS(SELECT 1 FROM provider_turn_outbox WHERE thread_id = ?1 AND state = 'queued' AND held = 1)
                               OR EXISTS(SELECT 1 FROM projection_thread_sessions WHERE thread_id = ?1 AND status = 'error')"
                        ),
                        params![thread_id],
                        |row| row.get(0),
                    )
                    .map_err(Into::into)
            })
            .await
    }

    /// OpenCode deliveries dismissed while uncertain whose pending turn marker still holds the
    /// queue: they are released once OpenCode shows the session idle.
    pub(crate) async fn list_dismissed_uncertain_opencode_markers(
        &self,
    ) -> Result<Vec<ProviderTurnDelivery>> {
        self.database
            .call(|connection| {
                let query = PROVIDER_TURN_DELIVERY_SELECT.to_owned()
                    + " AS dismissed WHERE dismissed.state = 'dismissed' AND dismissed.provider_kind = 'opencode'
                       AND EXISTS(SELECT 1 FROM projection_threads AS thread
                         WHERE thread.thread_id = dismissed.thread_id AND thread.deleted_at IS NULL
                           -- A closed chat panel starts no provider until it is reopened.
                           AND NOT (thread.kind = 'panel' AND thread.archived_at IS NOT NULL))
                       AND EXISTS(SELECT 1 FROM projection_turns AS marker
                         WHERE marker.thread_id = dismissed.thread_id AND marker.pending_message_id = dismissed.message_id
                           AND marker.turn_id IS NULL AND marker.state = 'running')
                       AND EXISTS(SELECT 1 FROM orchestration_events AS resolution
                         WHERE resolution.aggregate_kind = 'thread' AND resolution.stream_id = dismissed.thread_id
                           AND resolution.event_type = 'thread.turn-delivery-updated'
                           AND json_extract(resolution.metadata_json, '$.deliveryCommandId') = dismissed.command_id
                           AND json_extract(resolution.payload_json, '$.state') = 'dismissed'
                           AND json_extract(resolution.metadata_json, '$.deliveryPreviousState') = 'uncertain')
                       ORDER BY dismissed.created_at, dismissed.command_id";
                collect(connection, &query, [], decode_provider_turn_delivery)
            })
            .await
    }

    /// Whether the thread already recorded `request_id`, asked or resolved. A request BiBCode
    /// expired when its session left `running` counts as not recorded: a provider that lists it
    /// again (OpenCode after a restart) still waits on it, so it is shown again.
    pub(crate) async fn request_is_recorded(
        &self,
        thread_id: String,
        request_id: String,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                Ok(connection.query_row(
                    "SELECT COALESCE((SELECT kind NOT IN ('approval.expired', 'user-input.expired')
                       FROM projection_thread_activities
                       WHERE thread_id = ?1 AND json_extract(payload_json, '$.requestId') = ?2
                         AND kind IN ('approval.requested', 'approval.resolved', 'approval.expired',
                                      'user-input.requested', 'user-input.resolved', 'user-input.expired')
                       ORDER BY COALESCE(sequence, 0) DESC, created_at DESC, activity_id DESC
                       LIMIT 1), 0)",
                    params![thread_id, request_id],
                    |row| row.get(0),
                )?)
            })
            .await
    }

    pub(crate) async fn user_input_request_is_open(
        &self,
        thread_id: String,
        request_id: String,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                Ok(user_input_request_is_open_on(
                    connection,
                    &thread_id,
                    &request_id,
                )?)
            })
            .await
    }

    pub async fn list_queued_provider_turn_heads(&self) -> Result<Vec<ProviderTurnDelivery>> {
        self.database.call(|connection| {
            // Rank identifiers once, then load only each thread's head payload.
            let query = "WITH queued_order AS (
                SELECT queued.command_id,
                  ROW_NUMBER() OVER (PARTITION BY queued.thread_id ORDER BY receipt.result_sequence, queued.created_at, queued.command_id) AS position
                FROM provider_turn_outbox AS queued
                JOIN orchestration_command_receipts AS receipt ON receipt.command_id = queued.command_id
                WHERE queued.state = 'queued'
            ) ".to_owned() + PROVIDER_TURN_DELIVERY_SELECT
                + " AS queued WHERE command_id IN (SELECT command_id FROM queued_order WHERE position = 1) ORDER BY (SELECT result_sequence FROM orchestration_command_receipts WHERE command_id = queued.command_id), created_at, command_id";
            collect(connection, &query, [], decode_provider_turn_delivery)
        }).await
    }

    /// Return an unaccepted steer to the durable queue without changing its identity or payload.
    pub async fn requeue_provider_turn(
        &self,
        command_id: String,
        expected_attempt: i64,
        updated_at: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database
            .call(move |connection| {
                requeue_provider_turn_on(connection, &command_id, expected_attempt, &updated_at)
            })
            .await
    }

    pub(crate) async fn get_running_provider_steer_target(
        &self,
        thread_id: String,
        message_id: String,
    ) -> Result<Option<String>> {
        self.database.call(move |connection| {
            let target = provider_turn_steer_target_on(connection, &thread_id, &message_id)?;
            let active: Option<String> = connection.query_row(
                "SELECT session.active_turn_id FROM projection_thread_sessions AS session
                 JOIN provider_turn_outbox AS delivery ON delivery.thread_id = session.thread_id
                 WHERE session.thread_id = ? AND session.status = 'running' AND delivery.message_id = ?
                   AND delivery.mode = 'steer' AND delivery.state IN ('pending', 'sending') AND delivery.held = 0",
                params![thread_id, message_id], |row| row.get::<_, Option<String>>(0),
            ).optional()?.flatten();
            Ok(target.filter(|id| Some(id) == active.as_ref()))
        }).await
    }

    pub async fn list_referenced_attachment_ids(&self) -> Result<Vec<String>> {
        self.database.call(|connection| collect(connection, "SELECT DISTINCT attachment_id FROM orchestration_attachment_refs ORDER BY attachment_id ASC", [], |row| row.get(0))).await
    }

    /// Returns which of `attachment_ids` an accepted command on `thread_id` already attached, each
    /// with its recorded content digest (none for references backfilled from legacy events).
    pub async fn thread_attachment_digests(
        &self,
        thread_id: String,
        attachment_ids: Vec<String>,
    ) -> Result<HashMap<String, Option<String>>> {
        self.database
            .call(move |connection| {
                // One digest per attachment: MAX ignores NULL, so a recorded digest wins over a
                // legacy reference without one. Several different digests for one id, which the
                // immutable attachment files rule out in practice, resolve to the
                // lexicographically greatest, and the stored file must then match that one.
                let mut statement = connection.prepare(
                    "SELECT MAX(refs.content_digest) FROM orchestration_attachment_refs AS refs \
                     JOIN orchestration_command_receipts AS receipts \
                       ON receipts.command_id = refs.command_id \
                     WHERE refs.attachment_id = ? AND receipts.aggregate_kind = 'thread' \
                       AND receipts.aggregate_id = ? AND receipts.status = 'accepted' \
                     GROUP BY refs.attachment_id",
                )?;
                let mut digests = HashMap::new();
                for attachment_id in attachment_ids {
                    let digest = statement
                        .query_row(params![attachment_id, thread_id], |row| {
                            row.get::<_, Option<String>>(0)
                        })
                        .optional()?;
                    if let Some(digest) = digest {
                        digests.insert(attachment_id, digest);
                    }
                }
                Ok(digests)
            })
            .await
    }

    /// Whether the delivery was ever claimed, even if a manual retry reset its attempts since:
    /// the provider may then have edited the checkout. A missing row counts as claimed.
    pub async fn provider_turn_was_claimed(&self, command_id: String) -> Result<bool> {
        self.database
            .call(move |connection| {
                Ok(connection
                    .query_row(
                        "SELECT claimed_once FROM provider_turn_outbox WHERE command_id = ?",
                        [command_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_none_or(|claimed| claimed != 0))
            })
            .await
    }

    pub async fn claim_provider_turn(
        &self,
        command_id: String,
        updated_at: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        #[cfg(test)]
        self.delivery_test_hooks
            .claim_calls
            .fetch_add(1, Ordering::SeqCst);
        let gate = self.agent_claims.gate.get().cloned();
        let claimed_at = updated_at.clone();
        // A closed (archived) chat panel starts nothing until it is reopened.
        let result = self.database.call(move |connection| {
            // In the claim's own call, so no claim slips between the decision and the claim.
            if let Some(gate) = gate {
                match gate(connection, &command_id) {
                    crate::agent_messaging::policy::ClaimDecision::Proceed => {}
                    crate::agent_messaging::policy::ClaimDecision::Wait => return Ok((None, false)),
                    crate::agent_messaging::policy::ClaimDecision::Hold(reason) => {
                        crate::agent_messaging::store::hold_pending_delivery(
                            connection, &command_id, reason, &claimed_at,
                        )?;
                        // Signalled even when it was already held, so a left entry is withdrawn.
                        return Ok((None, true));
                    }
                }
            }
            // An agent message's turn runs in its recipient's mode of now, which the gate has just
            // checked against its sender's, never in the mode it was admitted or requeued in (R6).
            // A person's message keeps the mode it was sent with.
            connection.query_row(
            "UPDATE provider_turn_outbox SET state = 'sending', attempts = attempts + 1, claimed_once = 1, updated_at = ?, payload_json = CASE WHEN EXISTS(SELECT 1 FROM agent_messages WHERE delivery_command_id = provider_turn_outbox.command_id AND sender_kind = 'agent') THEN COALESCE((SELECT json_set(provider_turn_outbox.payload_json, '$.runtimeMode', thread.runtime_mode) FROM projection_threads AS thread WHERE thread.thread_id = provider_turn_outbox.thread_id), payload_json) ELSE payload_json END WHERE command_id = ? AND state = 'pending' AND (mode <> 'start' OR NOT EXISTS(SELECT 1 FROM projection_thread_sessions WHERE thread_id = provider_turn_outbox.thread_id AND status IN ('running', 'starting'))) AND NOT EXISTS(SELECT 1 FROM projection_threads WHERE thread_id = provider_turn_outbox.thread_id AND kind = 'panel' AND archived_at IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM thread_compactions WHERE thread_id = provider_turn_outbox.thread_id AND state IN ('requested', 'running', 'unresolved')) RETURNING command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held",
            params![updated_at, command_id], decode_provider_turn_delivery).optional().map(|claimed| (claimed, false)).map_err(Into::into)
        }).await;
        let result = result.map(|(claimed, held)| {
            if held {
                self.agent_claims.holds.notify_one();
            }
            claimed
        });
        #[cfg(test)]
        if result.as_ref().is_ok_and(Option::is_some) {
            let pause = self
                .delivery_test_hooks
                .pause_after_next_claim
                .lock()
                .expect("provider turn claim pause mutex")
                .take();
            if let Some(pause) = pause {
                pause.entered.notify_one();
                pause.release.notified().await;
            }
        }
        result
    }

    pub async fn freeze_provider_turn_session(
        &self,
        command_id: String,
        expected_attempt: i64,
        provider_instance_id: String,
        provider_kind: String,
        provider_session_id: String,
        updated_at: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "UPDATE provider_turn_outbox SET provider_session_id = ?, updated_at = ? \
                         WHERE command_id = ? AND state = 'sending' AND attempts = ? \
                           AND provider_instance_id = ? AND provider_kind = ? \
                           AND (provider_session_id IS NULL OR provider_session_id = ?) \
                         RETURNING command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held",
                        params![
                            provider_session_id,
                            updated_at,
                            command_id,
                            expected_attempt,
                            provider_instance_id,
                            provider_kind,
                            provider_session_id,
                        ],
                        decode_provider_turn_delivery,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    /// Clears only a claimed start's lost native identity, preserving its payload and FIFO receipt.
    pub(crate) async fn unfreeze_provider_turn_session(
        &self,
        command_id: String,
        expected_attempt: i64,
        provider_instance_id: String,
        provider_kind: String,
        provider_session_id: String,
        updated_at: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database.call(move |connection| {
            connection.query_row(
                "UPDATE provider_turn_outbox SET provider_session_id = NULL, updated_at = ? \
                 WHERE command_id = ? AND state = 'sending' AND mode = 'start' AND attempts = ? \
                   AND provider_instance_id = ? AND provider_kind = ? AND provider_session_id = ? \
                   AND NOT EXISTS (SELECT 1 FROM provider_session_runtime AS runtime \
                     WHERE runtime.thread_id = provider_turn_outbox.thread_id \
                       AND (runtime.provider_name <> provider_turn_outbox.provider_kind \
                         OR runtime.provider_instance_id IS NOT provider_turn_outbox.provider_instance_id \
                         OR runtime.resume_cursor_json IS NOT NULL)) \
                 RETURNING command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held",
                params![updated_at, command_id, expected_attempt, provider_instance_id, provider_kind, provider_session_id],
                decode_provider_turn_delivery,
            ).optional().map_err(Into::into)
        }).await
    }

    pub async fn replace_pending_provider_turn_payload(
        &self,
        command_id: String,
        expected_attempt: i64,
        payload: Value,
        updated_at: String,
    ) -> Result<Option<ProviderTurnDelivery>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "UPDATE provider_turn_outbox SET payload_json = ?, updated_at = ? \
                         WHERE command_id = ? AND state = 'pending' AND attempts = ? \
                         RETURNING command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held",
                        params![
                            encode_json(&payload)?,
                            updated_at,
                            command_id,
                            expected_attempt,
                        ],
                        decode_provider_turn_delivery,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    #[cfg(test)]
    pub(crate) fn fail_provider_turn_reads_for_test(&self, fail: bool) {
        self.delivery_test_hooks
            .fail_reads
            .store(fail, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn provider_turn_claims_for_test(&self) -> usize {
        self.delivery_test_hooks.claim_calls.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn auth_session_read_count_for_test(&self) -> usize {
        self.delivery_test_hooks
            .auth_session_reads
            .load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn fail_auth_session_reads_for_test(&self, fail: bool) {
        self.delivery_test_hooks
            .fail_auth_session_reads
            .store(fail, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn pause_after_next_provider_turn_read_for_test(&self) -> ProviderTurnReadPause {
        let pause = ProviderTurnReadPause {
            entered: Arc::new(tokio::sync::Notify::new()),
            release: Arc::new(tokio::sync::Notify::new()),
        };
        *self
            .delivery_test_hooks
            .pause_after_next_read
            .lock()
            .expect("provider turn read pause mutex") = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    pub(crate) fn pause_after_next_provider_turn_claim_for_test(&self) -> ProviderTurnReadPause {
        let pause = ProviderTurnReadPause {
            entered: Arc::new(tokio::sync::Notify::new()),
            release: Arc::new(tokio::sync::Notify::new()),
        };
        *self
            .delivery_test_hooks
            .pause_after_next_claim
            .lock()
            .expect("provider turn claim pause mutex") = Some(pause.clone());
        pause
    }

    pub async fn get_message(&self, message_id: String) -> Result<Option<ProjectionThreadMessage>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(MESSAGE_SELECT.to_owned() + " WHERE message_id = ? LIMIT 1"),
                        [message_id],
                        decode_message,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }
    pub async fn list_messages_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionThreadMessage>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!("{MESSAGE_SELECT} WHERE thread_id = ?{MESSAGE_LIST_ORDER}"),
                    [thread_id],
                    decode_message,
                )
            })
            .await
    }
    /// Reads at most the first `limit` persisted messages of a thread in chronological order,
    /// avoiding loading full history/activities/reasoning when only initial messages are needed.
    pub async fn list_initial_messages_by_thread(
        &self,
        thread_id: String,
        limit: usize,
    ) -> Result<Vec<ProjectionThreadMessage>> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!("{MESSAGE_SELECT} WHERE thread_id = ?1{MESSAGE_LIST_ORDER} LIMIT ?2"),
                    rusqlite::params![thread_id, limit],
                    decode_message,
                )
            })
            .await
    }
    /// The threads with a started turn still running. A message's marker row, admitted but not
    /// started, has no turn id and does not count.
    pub async fn list_thread_ids_with_running_turns(&self) -> Result<Vec<String>> {
        self.database
            .call(move |connection| {
                let mut statement = connection.prepare(
                    "SELECT DISTINCT thread_id FROM projection_turns WHERE turn_id IS NOT NULL AND state = 'running' ORDER BY thread_id",
                )?;
                let ids = statement
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()?;
                Ok(ids)
            })
            .await
    }
    /// Every assistant message still streaming on an existing, non-deleted thread.
    pub async fn list_streaming_assistant_messages(&self) -> Result<Vec<ProjectionThreadMessage>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!(
                        "{MESSAGE_SELECT} WHERE role = 'assistant' AND is_streaming = 1 AND EXISTS (SELECT 1 FROM projection_threads t WHERE t.thread_id = projection_thread_messages.thread_id AND t.deleted_at IS NULL) ORDER BY thread_id ASC, rowid ASC"
                    ),
                    [],
                    decode_message,
                )
            })
            .await
    }
    /// Clears `is_streaming` on assistant messages belonging to deleted or missing threads so
    /// startup reconciliation never retries the deleted/missing-thread invariant across boots.
    pub async fn clear_streaming_assistant_messages_of_deleted_threads(&self) -> Result<usize> {
        self.database
            .call(move |connection| {
                Ok(connection.execute(
                    "UPDATE projection_thread_messages SET is_streaming = 0 WHERE role = 'assistant' AND is_streaming = 1 AND NOT EXISTS (SELECT 1 FROM projection_threads t WHERE t.thread_id = projection_thread_messages.thread_id AND t.deleted_at IS NULL)",
                    [],
                )?)
            })
            .await
    }
    pub async fn delete_messages_by_thread(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_thread_messages WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    pub async fn upsert_activity(&self, row: ProjectionThreadActivity) -> Result<()> {
        self.database.call(move |connection| { connection.execute(
            "INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (activity_id) DO UPDATE SET thread_id=excluded.thread_id, turn_id=excluded.turn_id, tone=excluded.tone, kind=excluded.kind, summary=excluded.summary, payload_json=excluded.payload_json, sequence=excluded.sequence, created_at=excluded.created_at",
            params![row.activity_id,row.thread_id,row.turn_id,row.tone,row.kind,row.summary,encode_json(&row.payload)?,row.sequence,row.created_at])?; Ok(()) }).await
    }
    pub async fn list_activities_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionThreadActivity>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!("{ACTIVITY_SELECT} WHERE thread_id = ?{ACTIVITY_LIST_ORDER}"),
                    [thread_id],
                    decode_activity,
                )
            })
            .await
    }
    /// Whether `thread_id` has an activity of `kind`.
    pub async fn thread_has_activity_kind(&self, thread_id: String, kind: String) -> Result<bool> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM projection_thread_activities WHERE thread_id = ? AND kind = ?)",
                        params![thread_id, kind],
                        |row| row.get(0),
                    )
                    .map_err(Into::into)
            })
            .await
    }
    /// Whether `thread_id` has any message (queued ones included) or turn (pending ones
    /// included): what `thread.delete` with `onlyIfUnused` refuses.
    pub async fn thread_has_messages_or_turns(&self, thread_id: String) -> Result<bool> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM projection_thread_messages WHERE thread_id = ?1) \
                         OR EXISTS(SELECT 1 FROM projection_turns WHERE thread_id = ?1)",
                        [thread_id],
                        |row| row.get(0),
                    )
                    .map_err(Into::into)
            })
            .await
    }
    pub async fn delete_activities_by_thread(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_thread_activities WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    pub async fn upsert_thread_session(&self, row: ProjectionThreadSession) -> Result<()> {
        self.database.call(move |connection| { connection.execute(
            "INSERT INTO projection_thread_sessions (thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, last_error, last_error_class, last_error_reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (thread_id) DO UPDATE SET status=excluded.status, provider_name=excluded.provider_name, provider_instance_id=excluded.provider_instance_id, runtime_mode=excluded.runtime_mode, active_turn_id=excluded.active_turn_id, last_error=excluded.last_error, last_error_class=excluded.last_error_class, last_error_reason=excluded.last_error_reason, updated_at=excluded.updated_at",
            params![row.thread_id,row.status,row.provider_name,row.provider_instance_id,row.runtime_mode,row.active_turn_id,row.last_error,row.last_error_class,row.last_error_reason,row.updated_at])?; Ok(()) }).await
    }
    pub async fn get_thread_session(
        &self,
        thread_id: String,
    ) -> Result<Option<ProjectionThreadSession>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &format!("{THREAD_SESSION_SELECT} WHERE thread_id = ?"),
                        [thread_id],
                        decode_thread_session,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    /// Sessions that are running or starting, and queued messages, for the update confirmation.
    pub async fn count_active_work(&self) -> Result<(u64, u64)> {
        self.database
            .call(|connection| {
                let running: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM projection_thread_sessions WHERE status IN ('running', 'starting')",
                    [],
                    |row| row.get(0),
                )?;
                let queued: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM provider_turn_outbox WHERE state = 'queued'",
                    [],
                    |row| row.get(0),
                )?;
                // COUNT(*) is never negative.
                Ok((
                    u64::try_from(running).unwrap_or(0),
                    u64::try_from(queued).unwrap_or(0),
                ))
            })
            .await
    }

    pub async fn list_thread_sessions_by_status(
        &self,
        statuses: Vec<String>,
    ) -> Result<Vec<ProjectionThreadSession>> {
        if statuses.is_empty() {
            return Ok(Vec::new());
        }
        self.database.call(move |connection| {
            let placeholders = std::iter::repeat_n("?", statuses.len())
                .collect::<Vec<_>>()
                .join(", ");
            collect(
                connection,
                &format!("SELECT thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, last_error, last_error_class, last_error_reason, updated_at FROM projection_thread_sessions WHERE status IN ({placeholders}) ORDER BY updated_at ASC, thread_id ASC"),
                rusqlite::params_from_iter(statuses),
                decode_thread_session,
            )
        }).await
    }
    pub async fn delete_thread_session(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_thread_sessions WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    pub async fn upsert_pending_approval(&self, row: ProjectionPendingApproval) -> Result<()> {
        self.database.call(move |connection| { connection.execute(
            "INSERT INTO projection_pending_approvals (request_id, thread_id, turn_id, status, decision, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (thread_id, request_id) DO UPDATE SET turn_id=excluded.turn_id, status=excluded.status, decision=excluded.decision, created_at=excluded.created_at, resolved_at=excluded.resolved_at",
            params![row.request_id,row.thread_id,row.turn_id,row.status,row.decision,row.created_at,row.resolved_at])?; Ok(()) }).await
    }
    pub async fn list_pending_approvals_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionPendingApproval>> {
        self.database.call(move |connection| collect(connection, "SELECT request_id, thread_id, turn_id, status, decision, created_at, resolved_at FROM projection_pending_approvals WHERE thread_id = ? ORDER BY created_at ASC, request_id ASC", [thread_id], decode_pending_approval)).await
    }
    pub async fn get_pending_approval(
        &self,
        thread_id: String,
        request_id: String,
    ) -> Result<Option<ProjectionPendingApproval>> {
        self.database.call(move |connection| connection.query_row("SELECT request_id, thread_id, turn_id, status, decision, created_at, resolved_at FROM projection_pending_approvals WHERE thread_id = ? AND request_id = ?", params![thread_id, request_id], decode_pending_approval).optional().map_err(Into::into)).await
    }
    pub async fn delete_pending_approval(
        &self,
        thread_id: String,
        request_id: String,
    ) -> Result<()> {
        self.database
            .call(move |connection| {
                connection.execute(
                    "DELETE FROM projection_pending_approvals WHERE thread_id = ? AND request_id = ?",
                    params![thread_id, request_id],
                )?;
                Ok(())
            })
            .await
    }

    pub async fn upsert_projection_state(&self, row: ProjectionState) -> Result<()> {
        self.database.call(move |connection| { connection.execute("INSERT INTO projection_state (projector, last_applied_sequence, updated_at) VALUES (?, ?, ?) ON CONFLICT (projector) DO UPDATE SET last_applied_sequence=excluded.last_applied_sequence, updated_at=excluded.updated_at", params![row.projector,row.last_applied_sequence,row.updated_at])?; Ok(()) }).await
    }
    pub async fn get_projection_state(&self, projector: String) -> Result<Option<ProjectionState>> {
        self.database.call(move |connection| connection.query_row("SELECT projector, last_applied_sequence, updated_at FROM projection_state WHERE projector = ?", [projector], decode_projection_state).optional().map_err(Into::into)).await
    }
    pub async fn list_projection_states(&self) -> Result<Vec<ProjectionState>> {
        self.database
            .call(|connection| {
                collect(
                    connection,
                    PROJECTION_STATE_LIST,
                    [],
                    decode_projection_state,
                )
            })
            .await
    }
    pub async fn min_last_applied_sequence(&self) -> Result<Option<i64>> {
        self.database
            .call(|connection| {
                connection
                    .query_row(
                        "SELECT MIN(last_applied_sequence) FROM projection_state",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn upsert_proposed_plan(&self, row: ProjectionThreadProposedPlan) -> Result<()> {
        self.database.call(move |connection| { connection.execute("INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (plan_id) DO UPDATE SET thread_id=excluded.thread_id, turn_id=excluded.turn_id, plan_markdown=excluded.plan_markdown, implemented_at=excluded.implemented_at, implementation_thread_id=excluded.implementation_thread_id, created_at=excluded.created_at, updated_at=excluded.updated_at", params![row.plan_id,row.thread_id,row.turn_id,row.plan_markdown,row.implemented_at,row.implementation_thread_id,row.created_at,row.updated_at])?; Ok(()) }).await
    }
    pub async fn list_proposed_plans_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionThreadProposedPlan>> {
        self.database.call(move |connection| collect(connection, "SELECT plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, created_at, updated_at FROM projection_thread_proposed_plans WHERE thread_id = ? ORDER BY created_at ASC, plan_id ASC", [thread_id], decode_proposed_plan)).await
    }
    pub async fn delete_proposed_plans_by_thread(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_thread_proposed_plans WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    /// A thread's reasoning entries in the order its timeline shows them.
    pub async fn list_reasoning_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionThreadReasoning>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!("{REASONING_SELECT} WHERE thread_id = ? ORDER BY created_at ASC, reasoning_id ASC"),
                    [thread_id],
                    decode_reasoning,
                )
            })
            .await
    }

    /// What a thread's history window (#226) reads beside its rows: when each history row was
    /// last written, the thread's history epoch, and the open requests and running
    /// implementations its carried state rows are selected by. One SQLite job, so the marks are
    /// consistent with each other.
    pub async fn load_thread_history_marks(&self, thread_id: String) -> Result<ThreadHistoryMarks> {
        self.database
            .call(move |connection| {
                let written = |table: &str, id: &str| -> Result<HashMap<String, i64>> {
                    let mut statement = connection.prepare(&format!(
                        "SELECT {id}, written_sequence FROM {table} WHERE thread_id = ?"
                    ))?;
                    let rows = statement
                        .query_map([&thread_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                        .collect::<rusqlite::Result<HashMap<String, i64>>>()?;
                    Ok(rows)
                };
                let ids = |sql: &str| -> Result<std::collections::HashSet<String>> {
                    let mut statement = connection.prepare(sql)?;
                    let rows = statement
                        .query_map([&thread_id], |row| row.get::<_, Option<String>>(0))?
                        .filter_map(|row| row.transpose())
                        .collect::<rusqlite::Result<_>>()?;
                    Ok(rows)
                };
                let epoch = connection
                    .query_row(
                        "SELECT history_epoch FROM projection_threads WHERE thread_id = ?",
                        [&thread_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .unwrap_or(0);
                Ok(ThreadHistoryMarks {
                    epoch,
                    messages: written("projection_thread_messages", "message_id")?,
                    activities: written("projection_thread_activities", "activity_id")?,
                    reasoning: written("projection_thread_reasoning", "reasoning_id")?,
                    proposed_plans: written("projection_thread_proposed_plans", "plan_id")?,
                    pending_approvals: ids(
                        "SELECT request_id FROM projection_pending_approvals WHERE thread_id = ? AND status = 'pending'",
                    )?,
                    open_user_inputs: ids(&open_user_input_requests_sql("?1"))?,
                    running_source_plans: ids(
                        "SELECT source_proposed_plan_id FROM projection_turns WHERE source_proposed_plan_thread_id = ? AND state = 'running'",
                    )?,
                })
            })
            .await
    }

    /// Every reasoning entry still streaming, on any thread: what the settlement sweeps close.
    pub async fn list_streaming_reasoning(&self) -> Result<Vec<ProjectionThreadReasoning>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!("{REASONING_SELECT} WHERE is_streaming = 1 ORDER BY thread_id ASC, created_at ASC, reasoning_id ASC"),
                    [],
                    decode_reasoning,
                )
            })
            .await
    }

    /// The reasoning entries of one thread still streaming.
    pub async fn list_streaming_reasoning_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionThreadReasoning>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &format!("{REASONING_SELECT} WHERE thread_id = ? AND is_streaming = 1 ORDER BY created_at ASC, reasoning_id ASC"),
                    [thread_id],
                    decode_reasoning,
                )
            })
            .await
    }

    pub async fn delete_reasoning_by_thread(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_thread_reasoning WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    pub async fn replace_pending_turn_start(&self, row: ProjectionPendingTurnStart) -> Result<()> {
        self.database.call(move |connection| { let transaction = connection.transaction()?; transaction.execute("DELETE FROM projection_turns WHERE thread_id = ? AND turn_id IS NULL AND state = 'pending' AND checkpoint_turn_count IS NULL", [&row.thread_id])?; transaction.execute("INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id, source_proposed_plan_id, assistant_message_id, state, requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json) VALUES (?, NULL, ?, ?, ?, NULL, 'pending', ?, NULL, NULL, NULL, NULL, NULL, '[]')", params![row.thread_id,row.message_id,row.source_proposed_plan_thread_id,row.source_proposed_plan_id,row.requested_at])?; transaction.commit()?; Ok(()) }).await
    }

    pub async fn upsert_turn_by_id(&self, row: ProjectionTurnById) -> Result<()> {
        self.database
            .call(move |connection| {
                connection.execute(
                    TURN_UPSERT_SQL,
                    params![
                        row.thread_id,
                        row.turn_id,
                        row.pending_message_id,
                        row.source_proposed_plan_thread_id,
                        row.source_proposed_plan_id,
                        row.assistant_message_id,
                        row.state,
                        row.requested_at,
                        row.started_at,
                        row.completed_at,
                        row.checkpoint_turn_count,
                        row.checkpoint_ref,
                        row.checkpoint_status,
                        encode_json(&row.checkpoint_files)?
                    ],
                )?;
                Ok(())
            })
            .await
    }
    pub async fn get_pending_turn_start(
        &self,
        thread_id: String,
    ) -> Result<Option<ProjectionPendingTurnStart>> {
        self.database.call(move |connection| connection.query_row("SELECT thread_id, pending_message_id, source_proposed_plan_thread_id, source_proposed_plan_id, requested_at FROM projection_turns WHERE thread_id = ? AND turn_id IS NULL AND state = 'pending' AND pending_message_id IS NOT NULL AND checkpoint_turn_count IS NULL ORDER BY requested_at DESC LIMIT 1", [thread_id], decode_pending_turn).optional().map_err(Into::into)).await
    }
    pub async fn delete_pending_turn_start(&self, thread_id: String) -> Result<()> {
        self.database.call(move |connection| { connection.execute("DELETE FROM projection_turns WHERE thread_id = ? AND turn_id IS NULL AND state = 'pending' AND checkpoint_turn_count IS NULL", [thread_id])?; Ok(()) }).await
    }
    pub async fn list_turns_by_thread(&self, thread_id: String) -> Result<Vec<ProjectionTurn>> {
        self.database.call(move |connection| collect(connection, &(TURN_SELECT.to_owned() + " WHERE thread_id = ? ORDER BY CASE WHEN checkpoint_turn_count IS NULL THEN 1 ELSE 0 END ASC, checkpoint_turn_count ASC, requested_at ASC, turn_id ASC"), [thread_id], decode_turn)).await
    }
    pub async fn get_turn_by_id(
        &self,
        thread_id: String,
        turn_id: String,
    ) -> Result<Option<ProjectionTurnById>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(TURN_SELECT.to_owned() + " WHERE thread_id = ? AND turn_id = ? LIMIT 1"),
                        params![thread_id, turn_id],
                        decode_turn_by_id,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }
    pub async fn clear_checkpoint_turn_conflict(
        &self,
        thread_id: String,
        turn_id: String,
        checkpoint_turn_count: i64,
    ) -> Result<()> {
        self.database.call(move |connection| { connection.execute("UPDATE projection_turns SET checkpoint_turn_count=NULL, checkpoint_ref=NULL, checkpoint_status=NULL, checkpoint_files_json='[]' WHERE thread_id = ? AND checkpoint_turn_count = ? AND (turn_id IS NULL OR turn_id <> ?)", params![thread_id,checkpoint_turn_count,turn_id])?; Ok(()) }).await
    }
    pub async fn delete_turns_by_thread(&self, thread_id: String) -> Result<()> {
        self.delete(
            "DELETE FROM projection_turns WHERE thread_id = ?",
            thread_id,
        )
        .await
    }

    /// Checkpoints are projection-turn rows.  This transaction clears a
    /// conflicting checkpoint key before inserting/updating the canonical turn.
    pub async fn upsert_checkpoint(&self, row: ProjectionCheckpoint) -> Result<()> {
        self.database.call(move |connection| { let transaction = connection.transaction()?; transaction.execute("UPDATE projection_turns SET checkpoint_turn_count=NULL, checkpoint_ref=NULL, checkpoint_status=NULL, checkpoint_files_json='[]' WHERE thread_id = ? AND checkpoint_turn_count = ?", params![row.thread_id,row.checkpoint_turn_count])?; transaction.execute(TURN_UPSERT_SQL, params![row.thread_id,row.turn_id,Option::<String>::None,Option::<String>::None,Option::<String>::None,row.assistant_message_id,if row.status == "error" { "error" } else { "completed" },row.completed_at,row.completed_at,row.completed_at,row.checkpoint_turn_count,row.checkpoint_ref,row.status,encode_json(&row.files)?])?; transaction.execute("UPDATE projection_turns SET checkpoint_diff_available = ? WHERE thread_id = ? AND turn_id = ?", params![row.diff_available,row.thread_id,row.turn_id])?; transaction.commit()?; Ok(()) }).await
    }
    pub async fn list_checkpoints_by_thread(
        &self,
        thread_id: String,
    ) -> Result<Vec<ProjectionCheckpoint>> {
        self.database.call(move |connection| collect(connection, "SELECT thread_id, turn_id, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json, assistant_message_id, completed_at, checkpoint_diff_available FROM projection_turns WHERE thread_id = ? AND checkpoint_turn_count IS NOT NULL ORDER BY checkpoint_turn_count ASC", [thread_id], decode_checkpoint)).await
    }
    pub async fn get_checkpoint(
        &self,
        thread_id: String,
        checkpoint_turn_count: i64,
    ) -> Result<Option<ProjectionCheckpoint>> {
        self.database.call(move |connection| connection.query_row("SELECT thread_id, turn_id, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json, assistant_message_id, completed_at, checkpoint_diff_available FROM projection_turns WHERE thread_id = ? AND checkpoint_turn_count = ?", params![thread_id,checkpoint_turn_count], decode_checkpoint).optional().map_err(Into::into)).await
    }
    pub async fn delete_checkpoints_by_thread(&self, thread_id: String) -> Result<()> {
        self.database.call(move |connection| { connection.execute("UPDATE projection_turns SET checkpoint_turn_count=NULL, checkpoint_ref=NULL, checkpoint_status=NULL, checkpoint_files_json='[]' WHERE thread_id = ? AND checkpoint_turn_count IS NOT NULL", [thread_id])?; Ok(()) }).await
    }

    /// Every thread in every project with the directory its Git commands run in (its worktree,
    /// or its project's root), for finding the threads that share a checkout (#279). Deleted
    /// threads are included only when `include_deleted`, for the event-log evidence.
    pub async fn list_thread_checkouts(
        &self,
        include_deleted: bool,
    ) -> Result<Vec<ThreadCheckout>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    "SELECT thread.thread_id, thread.title, COALESCE(thread.worktree_path, project.workspace_root), thread.deleted_at IS NOT NULL \
                     FROM projection_threads thread JOIN projection_projects project ON project.project_id = thread.project_id \
                     WHERE ?1 OR thread.deleted_at IS NULL ORDER BY thread.thread_id",
                    [include_deleted],
                    |row| {
                        Ok(ThreadCheckout {
                            thread_id: row.get(0)?,
                            title: row.get(1)?,
                            directory: row.get(2)?,
                            deleted: row.get(3)?,
                        })
                    },
                )
            })
            .await
    }

    /// The events of `thread_ids` that end a turn with its files (`thread.turn-diff-completed`)
    /// or start one (`thread.session-set` running), that occurred after `after` and no later
    /// than `until`. Read from the append-only event log, which no revert or deletion changes.
    /// Times compare as instants: stored ones may or may not carry fractional seconds.
    pub async fn list_turn_events_between(
        &self,
        thread_ids: Vec<String>,
        after: Timestamp,
        until: Timestamp,
    ) -> Result<Vec<TurnEventRecord>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        self.database
            .call(move |connection| {
                let mut statement = connection.prepare(
                    "SELECT event_id, stream_id, event_type, payload_json FROM orchestration_events \
                     WHERE aggregate_kind = 'thread' AND stream_id IN (SELECT value FROM json_each(?1)) \
                     AND julianday(occurred_at) > julianday(?2) AND julianday(occurred_at) <= julianday(?3) \
                     AND (event_type = 'thread.turn-diff-completed' OR (event_type = 'thread.session-set' \
                          AND json_extract(payload_json, '$.session.status') = 'running')) \
                     ORDER BY sequence",
                )?;
                let rows = statement.query_map(
                    params![Value::from(thread_ids).to_string(), after, until],
                    |row| {
                        let payload: String = row.get(3)?;
                        Ok(TurnEventRecord {
                            event_id: row.get(0)?,
                            thread_id: row.get(1)?,
                            event_type: row.get(2)?,
                            payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
                        })
                    },
                )?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn create_auth_pairing_link(&self, row: AuthPairingLink) -> Result<()> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                insert_auth_pairing_link_on(&transaction, &row)?;
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(())
            })
            .await
    }
    pub async fn create_auth_pairing_link_with_offer(
        &self,
        row: AuthPairingLink,
        offer: NewAuthPairingOffer,
    ) -> Result<AuthPairingOfferReservation> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let pruned = transaction.execute(
                    "DELETE FROM auth_pairing_offer_idempotency WHERE expires_at <= ?",
                    [&row.created_at],
                )?;
                let existing = transaction
                    .query_row(
                        PAIRING_OFFER_BY_KEY_SQL,
                        params![row.created_at, offer.principal_id, offer.idempotency_key],
                        decode_pairing_offer,
                    )
                    .optional()?;
                if let Some(offer) = existing {
                    let pairing = match &offer.pairing_id {
                        Some(pairing_id) => transaction
                            .query_row(
                                &(PAIRING_SELECT.to_owned()
                                    + " WHERE id = ? AND revoked_at IS NULL
                                         AND consumed_at IS NULL AND expires_at > ?"),
                                params![pairing_id, row.created_at],
                                decode_pairing_link,
                            )
                            .optional()?,
                        None => None,
                    };
                    if pruned > 0 {
                        bump_auth_authority_revision_on(&transaction)?;
                    }
                    transaction.commit()?;
                    return Ok(AuthPairingOfferReservation {
                        offer,
                        pairing,
                        reserved: false,
                    });
                }
                ensure_auth_pairing_offer_capacity_on(&transaction, &offer.principal_id)?;
                insert_auth_pairing_link_on(&transaction, &row)?;
                transaction.execute(
                    "INSERT INTO auth_pairing_offer_idempotency (
                        principal_id, idempotency_key, input_fingerprint, pairing_id,
                        result_json, expires_at, cancelled_at
                     ) VALUES (?, ?, ?, ?, NULL, ?, NULL)",
                    params![
                        offer.principal_id,
                        offer.idempotency_key,
                        offer.input_fingerprint,
                        row.id,
                        offer.expires_at,
                    ],
                )?;
                let persisted = AuthPairingOffer {
                    principal_id: offer.principal_id,
                    idempotency_key: offer.idempotency_key,
                    input_fingerprint: offer.input_fingerprint,
                    pairing_id: Some(row.id.clone()),
                    result: None,
                    expires_at: offer.expires_at,
                    cancelled_at: None,
                };
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(AuthPairingOfferReservation {
                    offer: persisted,
                    pairing: Some(row),
                    reserved: true,
                })
            })
            .await
    }
    pub async fn complete_auth_pairing_offer(
        &self,
        principal_id: String,
        idempotency_key: String,
        result: Value,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let completed = transaction
                    .query_row(
                        "UPDATE auth_pairing_offer_idempotency SET result_json = ?
                         WHERE principal_id = ? AND idempotency_key = ?
                           AND cancelled_at IS NULL AND pairing_id IS NOT NULL
                         RETURNING idempotency_key",
                        params![encode_json(&result)?, principal_id, idempotency_key],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .is_some();
                if completed {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(completed)
            })
            .await
    }
    pub async fn prune_and_list_active_auth_pairing_offers(
        &self,
        now: Timestamp,
    ) -> Result<Vec<AuthPairingOffer>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let pruned = transaction.execute(
                    "DELETE FROM auth_pairing_offer_idempotency WHERE expires_at <= ?",
                    [&now],
                )?;
                let offers = collect(
                    &transaction,
                    PAIRING_OFFER_SELECT,
                    [&now],
                    decode_pairing_offer,
                )?;
                if pruned > 0 {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(offers)
            })
            .await
    }
    pub async fn load_auth_authority_snapshot(
        &self,
        now: Timestamp,
    ) -> Result<AuthAuthoritySnapshot> {
        self.database
            .call(move |connection| {
                let transaction = connection.transaction()?;
                let revision = auth_authority_revision_on(&transaction)?;
                let pairings = collect(
                    &transaction,
                    &(PAIRING_SELECT.to_owned()
                        + " WHERE revoked_at IS NULL AND consumed_at IS NULL
                             AND expires_at > ? ORDER BY created_at DESC, id DESC"),
                    [&now],
                    decode_pairing_link,
                )?;
                let offers = collect(
                    &transaction,
                    PAIRING_OFFER_SELECT,
                    [&now],
                    decode_pairing_offer,
                )?;
                let sessions = collect(
                    &transaction,
                    &(AUTH_SESSION_SELECT.to_owned()
                        + " WHERE revoked_at IS NULL AND expires_at > ?
                             ORDER BY issued_at DESC, session_id DESC"),
                    [&now],
                    decode_auth_session,
                )?;
                let next_expiry_at = transaction.query_row(
                    "SELECT MIN(expires_at) FROM (
                        SELECT MIN(expires_at) AS expires_at FROM auth_pairing_links
                         WHERE revoked_at IS NULL AND consumed_at IS NULL AND expires_at > ?
                        UNION ALL
                        SELECT MIN(expires_at) AS expires_at FROM auth_pairing_offer_idempotency
                         WHERE expires_at > ?
                        UNION ALL
                        SELECT MIN(expires_at) AS expires_at FROM auth_sessions
                         WHERE revoked_at IS NULL AND expires_at > ?
                     )",
                    params![now, now, now],
                    |row| row.get::<_, Option<String>>(0),
                )?;
                let now_ms = parse_epoch_ms(&now).unwrap_or_default();
                let pending_mcp_authorizations = collect(
                    &transaction,
                    &(MCP_OAUTH_AUTHORIZATION_SELECT.to_owned()
                        + " WHERE a.status = 'pending' AND a.expires_at > ? \
                           ORDER BY a.created_at ASC, a.id ASC"),
                    [now_ms],
                    decode_mcp_oauth_authorization,
                )?;
                // A pending authorization's expiry is the next time the authority changes too.
                let next_expiry_at = match (
                    next_expiry_at,
                    pending_mcp_authorizations
                        .iter()
                        .map(|row| row.expires_at_ms)
                        .min(),
                ) {
                    (Some(sooner), Some(pending))
                        if parse_epoch_ms(&sooner).is_some_and(|sooner| sooner <= pending) =>
                    {
                        Some(sooner)
                    }
                    (_, Some(pending)) => Some(crate::persistence::format_timestamp_ms(pending)),
                    (next, None) => next,
                };
                let mcp_named_clients = if table_has_named_clients(&transaction)? {
                    collect(
                        &transaction,
                        "SELECT client_id, name, created_at, taken_over_at IS NOT NULL \
                         FROM mcp_named_clients WHERE revoked_at IS NULL \
                         ORDER BY created_at, client_id",
                        [],
                        |row| {
                            Ok(LiveMcpNamedClient {
                                id: row.get(0)?,
                                name: row.get(1)?,
                                created_at: row.get(2)?,
                                taken_over: row.get(3)?,
                            })
                        },
                    )?
                } else {
                    Vec::new()
                };
                transaction.commit()?;
                Ok(AuthAuthoritySnapshot {
                    revision,
                    next_expiry_at,
                    pairings,
                    offers,
                    sessions,
                    pending_mcp_authorizations,
                    mcp_named_clients,
                })
            })
            .await
    }
    pub async fn auth_authority_revision(&self) -> Result<u64> {
        self.database
            .call(|connection| auth_authority_revision_on(connection))
            .await
    }
    pub async fn prune_and_get_active_auth_pairing_offer(
        &self,
        principal_id: String,
        idempotency_key: String,
        now: Timestamp,
    ) -> Result<Option<AuthPairingOfferReservation>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let pruned = transaction.execute(
                    "DELETE FROM auth_pairing_offer_idempotency WHERE expires_at <= ?",
                    [&now],
                )?;
                let offer = transaction
                    .query_row(
                        PAIRING_OFFER_BY_KEY_SQL,
                        params![now, principal_id, idempotency_key],
                        decode_pairing_offer,
                    )
                    .optional()?;
                let authority = match offer {
                    Some(offer) => {
                        let pairing = match &offer.pairing_id {
                            Some(pairing_id) => transaction
                                .query_row(
                                    &(PAIRING_SELECT.to_owned()
                                        + " WHERE id = ? AND revoked_at IS NULL
                                             AND consumed_at IS NULL AND expires_at > ?"),
                                    params![pairing_id, now],
                                    decode_pairing_link,
                                )
                                .optional()?,
                            None => None,
                        };
                        Some(AuthPairingOfferReservation {
                            offer,
                            pairing,
                            reserved: false,
                        })
                    }
                    None => None,
                };
                if pruned > 0 {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(authority)
            })
            .await
    }
    /// Atomically abandons a reservation whose pairing grant was committed but
    /// whose encoded offer was never recorded. Completed offers, cancellation
    /// tombstones, and conflicting request fingerprints are left untouched.
    pub async fn recover_pending_auth_pairing_offer(
        &self,
        principal_id: String,
        idempotency_key: String,
        input_fingerprint: String,
        now: Timestamp,
        stale_before: Timestamp,
    ) -> Result<Option<String>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let pruned = transaction.execute(
                    "DELETE FROM auth_pairing_offer_idempotency WHERE expires_at <= ?",
                    [&now],
                )?;
                let pending_pairing_id = transaction
                    .query_row(
                        "SELECT offer.pairing_id
                         FROM auth_pairing_offer_idempotency AS offer
                         JOIN auth_pairing_links AS pairing ON pairing.id = offer.pairing_id
                         WHERE offer.principal_id = ? AND offer.idempotency_key = ?
                           AND offer.input_fingerprint = ? AND offer.pairing_id IS NOT NULL
                           AND offer.result_json IS NULL AND offer.cancelled_at IS NULL
                           AND offer.expires_at > ? AND pairing.created_at <= ?",
                        params![
                            principal_id,
                            idempotency_key,
                            input_fingerprint,
                            now,
                            stale_before,
                        ],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?;
                if let Some(pairing_id) = &pending_pairing_id {
                    transaction.execute(
                        "UPDATE auth_pairing_links SET revoked_at = ?
                         WHERE id = ? AND revoked_at IS NULL AND consumed_at IS NULL",
                        params![now, pairing_id],
                    )?;
                    transaction.execute(
                        "DELETE FROM auth_pairing_offer_idempotency
                         WHERE principal_id = ? AND idempotency_key = ?
                           AND input_fingerprint = ? AND pairing_id = ?
                           AND result_json IS NULL AND cancelled_at IS NULL",
                        params![principal_id, idempotency_key, input_fingerprint, pairing_id],
                    )?;
                }
                if pruned > 0 || pending_pairing_id.is_some() {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(pending_pairing_id)
            })
            .await
    }
    pub async fn cancel_auth_pairing_offer(
        &self,
        principal_id: String,
        idempotency_key: String,
        cancelled_at: Timestamp,
        expires_at: Timestamp,
    ) -> Result<AuthPairingOfferCancellation> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                transaction.execute(
                    "DELETE FROM auth_pairing_offer_idempotency WHERE expires_at <= ?",
                    [&cancelled_at],
                )?;
                let existing_pairing_id = transaction
                    .query_row(
                        "SELECT pairing_id FROM auth_pairing_offer_idempotency
                         WHERE principal_id = ? AND idempotency_key = ?",
                        params![principal_id, idempotency_key],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()?;
                if existing_pairing_id.is_none() {
                    ensure_auth_pairing_offer_capacity_on(&transaction, &principal_id)?;
                }
                let pairing_id = existing_pairing_id.flatten();
                let revoked = if let Some(pairing_id) = &pairing_id {
                    transaction
                        .query_row(
                            "UPDATE auth_pairing_links SET revoked_at = ?
                             WHERE id = ? AND revoked_at IS NULL AND consumed_at IS NULL
                             RETURNING id",
                            params![cancelled_at, pairing_id],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()?
                        .is_some()
                } else {
                    false
                };
                transaction.execute(
                    "INSERT INTO auth_pairing_offer_idempotency (
                        principal_id, idempotency_key, input_fingerprint, pairing_id,
                        result_json, expires_at, cancelled_at
                     ) VALUES (?, ?, '', NULL, NULL, ?, ?)
                     ON CONFLICT (principal_id, idempotency_key) DO UPDATE SET
                        input_fingerprint = '', pairing_id = NULL, result_json = NULL,
                        expires_at = excluded.expires_at, cancelled_at = excluded.cancelled_at",
                    params![principal_id, idempotency_key, expires_at, cancelled_at],
                )?;
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(AuthPairingOfferCancellation {
                    pairing_id,
                    revoked,
                })
            })
            .await
    }
    pub async fn consume_auth_pairing_link(
        &self,
        credential: String,
        proof_key_thumbprint: Option<String>,
        consumed_at: Timestamp,
        now: Timestamp,
    ) -> Result<Option<AuthPairingLink>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let pairing = transaction
                    .query_row(
                        PAIRING_RETURNING_SQL,
                        params![consumed_at, credential, now, proof_key_thumbprint],
                        decode_pairing_link,
                    )
                    .optional()?;
                if pairing.is_some() {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(pairing)
            })
            .await
    }
    pub async fn list_active_auth_pairing_links(
        &self,
        now: Timestamp,
    ) -> Result<Vec<AuthPairingLink>> {
        self.database.call(move |connection| collect(connection, &(PAIRING_SELECT.to_owned() + " WHERE revoked_at IS NULL AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id DESC"), [now], decode_pairing_link)).await
    }
    /// How many pairing links are live, as [`Self::list_active_auth_pairing_links`] lists
    /// them. The relay checks capacity with it: it names no column a later migration added, so
    /// it also works on a store from before migration 70 (#280).
    pub async fn count_active_auth_pairing_links(&self, now: Timestamp) -> Result<usize> {
        self.database
            .call(move |connection| {
                let count: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM auth_pairing_links WHERE revoked_at IS NULL AND consumed_at IS NULL AND expires_at > ?",
                    [now],
                    |row| row.get(0),
                )?;
                Ok(usize::try_from(count).unwrap_or(usize::MAX))
            })
            .await
    }
    /// Whether this store knows named MCP clients (migration 70, #280).
    pub async fn has_mcp_named_clients(&self) -> Result<bool> {
        self.database
            .call(|connection| table_has_named_clients(connection))
            .await
    }
    /// Inserts `row` as a run of the live named client `name` (#280), in one transaction: the
    /// live identity of that name, made when there is none, then the link carrying its id.
    /// Returns the identity.
    pub async fn create_named_mcp_pairing_link(
        &self,
        mut row: AuthPairingLink,
        name: String,
    ) -> Result<McpNamedClient> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                // The conflict target repeats the partial index's `WHERE`.
                transaction.execute(
                    "INSERT INTO mcp_named_clients (client_id, name, created_at) VALUES (?1, ?2, ?3) \
                     ON CONFLICT(name) WHERE revoked_at IS NULL DO NOTHING",
                    params![format!("{NAMED_CLIENT_ID_PREFIX}{}", uuid::Uuid::new_v4()), name, row.created_at],
                )?;
                let id: String = transaction.query_row(
                    "SELECT client_id FROM mcp_named_clients WHERE name = ? AND revoked_at IS NULL",
                    [&name],
                    |row| row.get(0),
                )?;
                let named = McpNamedClient { id, name };
                row.mcp_named_client = Some(named.clone());
                insert_auth_pairing_link_on(&transaction, &row)?;
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(named)
            })
            .await
    }
    pub async fn revoke_auth_pairing_link(
        &self,
        id: String,
        revoked_at: Timestamp,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let revoked = transaction
                    .query_row(
                        "UPDATE auth_pairing_links SET revoked_at = ? \
                 WHERE id = ? AND revoked_at IS NULL AND consumed_at IS NULL \
                 RETURNING id",
                        params![revoked_at, id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .is_some();
                if revoked {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(revoked)
            })
            .await
    }
    pub async fn get_auth_pairing_link_by_credential(
        &self,
        credential: String,
    ) -> Result<Option<AuthPairingLink>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(PAIRING_SELECT.to_owned() + " WHERE credential = ?"),
                        [credential],
                        decode_pairing_link,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }

    pub async fn create_auth_session(&self, row: NewAuthSession) -> Result<()> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                insert_auth_session_on(&transaction, &row, None, None)?;
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(())
            })
            .await
    }
    pub async fn find_or_create_pending_renewal_auth_session(
        &self,
        row: NewAuthSession,
        renews_session_id: String,
        now: Timestamp,
        stale_issued_at_or_before: Timestamp,
        max_active_sessions: usize,
    ) -> Result<FindOrCreatePendingRenewalOutcome> {
        if row.delivery_state != AuthSessionDeliveryState::PendingPairing {
            return Err(PersistenceError::CommitRejected);
        }
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let Some(caller) = transaction
                    .query_row(
                        &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
                        [&renews_session_id],
                        decode_auth_session,
                    )
                    .optional()?
                else {
                    return Ok(FindOrCreatePendingRenewalOutcome::CallerUnavailable);
                };
                if !is_renewal_eligible_caller(&caller, &now) {
                    return Ok(FindOrCreatePendingRenewalOutcome::CallerUnavailable);
                }
                let stale_revoked = transaction.execute(
                    "UPDATE auth_sessions SET revoked_at = ?
                     WHERE renews_session_id = ?
                       AND delivery_state = ?
                       AND revoked_at IS NULL
                       AND (expires_at <= ? OR issued_at <= ?)",
                    params![
                        now,
                        renews_session_id,
                        AuthSessionDeliveryState::PendingPairing.as_str(),
                        now,
                        stale_issued_at_or_before
                    ],
                )?;
                if stale_revoked > 0 {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                if let Some(existing) = transaction
                    .query_row(
                        &(AUTH_SESSION_SELECT.to_owned()
                            + " WHERE renews_session_id = ? AND delivery_state = ? \
                                 AND revoked_at IS NULL AND expires_at > ? \
                                 ORDER BY issued_at DESC, session_id DESC LIMIT 1"),
                        params![
                            renews_session_id,
                            AuthSessionDeliveryState::PendingPairing.as_str(),
                            now
                        ],
                        decode_auth_session,
                    )
                    .optional()?
                {
                    transaction.commit()?;
                    return Ok(FindOrCreatePendingRenewalOutcome::Existing(Box::new(
                        existing,
                    )));
                }
                let active_count: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ?",
                    [&now],
                    |row| row.get(0),
                )?;
                let max_active = i64::try_from(max_active_sessions).unwrap_or(i64::MAX);
                if active_count >= max_active {
                    if stale_revoked > 0 {
                        transaction.commit()?;
                    }
                    return Ok(FindOrCreatePendingRenewalOutcome::CapacityExceeded);
                }
                insert_auth_session_on(&transaction, &row, None, Some(renews_session_id.as_str()))?;
                let created = transaction.query_row(
                    &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
                    [&row.session_id],
                    decode_auth_session,
                )?;
                transaction.commit()?;
                Ok(FindOrCreatePendingRenewalOutcome::Created(Box::new(
                    created,
                )))
            })
            .await
    }
    /// Inserts an `mcp-client` session unless its pairing link `link_id` was revoked since its
    /// consume; `None` when the fence wrote nothing (#281). Otherwise the session's access as
    /// written, which is read-only for a run of a taken-over named client (#324).
    pub async fn create_fenced_mcp_auth_session(
        &self,
        row: NewAuthSession,
        link_id: String,
    ) -> Result<Option<McpSessionAccess>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let fenced: bool = transaction.query_row(
                    "SELECT EXISTS (SELECT 1 FROM auth_pairing_links \
                     WHERE id = ? AND revoked_at IS NOT NULL)",
                    [&link_id],
                    |row| row.get(0),
                )?;
                if fenced {
                    return Ok(None);
                }
                insert_auth_session_on(&transaction, &row, None, None)?;
                let mut access = (row.session_id.clone(), row.mcp_access.clone(), None);
                // The run of a named client (#280) takes its link's identity. Ending an
                // identity revokes its links, so the fence above refuses a run of an ended one.
                if table_has_named_clients(&transaction)? {
                    transaction.execute(
                        "UPDATE auth_sessions SET mcp_named_client_id = \
                         (SELECT mcp_named_client_id FROM auth_pairing_links WHERE id = ?1) \
                         WHERE session_id = ?2",
                        params![link_id, row.session_id],
                    )?;
                    // A run of a taken-over identity starts read-only; Hand back restores the
                    // level its own link carried (#324).
                    if let Some(clamped) = transaction
                        .query_row(
                            "UPDATE auth_sessions SET mcp_access_hand_back = mcp_access, \
                             mcp_access = 'read-only' \
                             WHERE session_id = ?1 AND COALESCE(mcp_access, 'read-only') <> 'read-only' \
                             AND (SELECT taken_over_at FROM mcp_named_clients \
                                  WHERE client_id = auth_sessions.mcp_named_client_id) IS NOT NULL \
                             RETURNING session_id, mcp_access, mcp_access_hand_back",
                            [&row.session_id],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                        )
                        .optional()?
                    {
                        access = clamped;
                    }
                }
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(Some(access))
            })
            .await
    }
    /// Revokes an MCP relay's credential `id` in one transaction: its pairing link, consumed
    /// or not, so no later exchange or fenced insert succeeds, and the `mcp-client` session of
    /// that id if it is live. `true` when either changed (#281).
    pub async fn revoke_mcp_credential(&self, id: String, revoked_at: Timestamp) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let link = transaction.execute(
                    "UPDATE auth_pairing_links SET revoked_at = ? \
                     WHERE id = ? AND subject = 'mcp-client' AND revoked_at IS NULL",
                    params![revoked_at, id],
                )?;
                let session = transaction.execute(
                    "UPDATE auth_sessions SET revoked_at = ? \
                     WHERE session_id = ? AND subject = 'mcp-client' AND revoked_at IS NULL",
                    params![revoked_at, id],
                )?;
                let changed = link + session > 0;
                if changed {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(changed)
            })
            .await
    }
    pub async fn has_persisted_auth_sessions(&self) -> Result<bool> {
        self.database
            .call(|connection| {
                connection
                    .query_row("SELECT 1 FROM auth_sessions LIMIT 1", [], |_| Ok(true))
                    .optional()
                    .map(|found| found.unwrap_or(false))
                    .map_err(Into::into)
            })
            .await
    }
    pub async fn get_auth_session(&self, session_id: String) -> Result<Option<AuthSession>> {
        #[cfg(test)]
        {
            self.delivery_test_hooks
                .auth_session_reads
                .fetch_add(1, Ordering::SeqCst);
            if self
                .delivery_test_hooks
                .fail_auth_session_reads
                .load(Ordering::SeqCst)
            {
                return Err(PersistenceError::WorkerUnavailable);
            }
        }
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
                        [session_id],
                        decode_auth_session,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }
    /// Sets a live session's MCP access and the level Hand back restores (#139, slice X1);
    /// `false` when the session is gone.
    /// **Take over** (`access` is `read-only`) or **Hand back** (`access` is the session's
    /// remembered level) of the live `mcp-client` session `session_id`, in one transaction.
    /// Take over keeps a remembered level, else remembers the current one unless it is
    /// read-only. When the session is a run of a live named client (#324), both apply to the
    /// identity: its flag and every live run of it. Returns each changed session; empty when
    /// nothing matched, which includes a Hand back to a level the session does not remember.
    pub async fn set_mcp_session_access(
        &self,
        session_id: String,
        access: String,
        at: Timestamp,
    ) -> Result<Vec<McpSessionAccess>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let named: Option<String> = if table_has_named_clients(&transaction)? {
                    transaction
                        .query_row(
                            "SELECT s.mcp_named_client_id FROM auth_sessions s \
                             JOIN mcp_named_clients n ON n.client_id = s.mcp_named_client_id \
                             WHERE s.session_id = ? AND n.revoked_at IS NULL",
                            [&session_id],
                            |row| row.get(0),
                        )
                        .optional()?
                } else {
                    None
                };
                let take_over = access == "read-only";
                if !take_over {
                    let remembered: Option<String> = transaction
                        .query_row(
                            "SELECT mcp_access_hand_back FROM auth_sessions \
                             WHERE session_id = ? AND revoked_at IS NULL",
                            [&session_id],
                            |row| row.get(0),
                        )
                        .optional()?
                        .flatten();
                    if remembered.as_deref() != Some(access.as_str()) {
                        return Ok(Vec::new());
                    }
                }
                if let Some(named) = &named {
                    transaction.execute(
                        "UPDATE mcp_named_clients SET taken_over_at = ? WHERE client_id = ?",
                        params![take_over.then_some(&at), named],
                    )?;
                }
                let set = if take_over {
                    "UPDATE auth_sessions SET mcp_access_hand_back = COALESCE(mcp_access_hand_back, \
                     CASE WHEN COALESCE(mcp_access, 'read-only') <> 'read-only' THEN mcp_access END), \
                     mcp_access = 'read-only'"
                } else {
                    "UPDATE auth_sessions SET mcp_access = mcp_access_hand_back, \
                     mcp_access_hand_back = NULL"
                };
                let filter = if named.is_some() {
                    " WHERE mcp_named_client_id = ?1"
                } else {
                    " WHERE session_id = ?1"
                };
                let remembering = if take_over {
                    ""
                } else {
                    " AND mcp_access_hand_back IS NOT NULL"
                };
                let sql = format!(
                    "{set}{filter} AND subject = 'mcp-client' AND revoked_at IS NULL{remembering} \
                     RETURNING session_id, mcp_access, mcp_access_hand_back"
                );
                let changed = {
                    let mut statement = transaction.prepare(&sql)?;
                    statement
                        .query_map([named.as_ref().unwrap_or(&session_id)], |row| {
                            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                        })?
                        .collect::<rusqlite::Result<Vec<McpSessionAccess>>>()?
                };
                if !changed.is_empty() {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(changed)
            })
            .await
    }
    pub async fn list_active_auth_sessions(&self, now: Timestamp) -> Result<Vec<AuthSession>> {
        self.database.call(move |connection| collect(connection, &(AUTH_SESSION_SELECT.to_owned() + " WHERE revoked_at IS NULL AND expires_at > ? ORDER BY issued_at DESC, session_id DESC"), [now], decode_auth_session)).await
    }
    pub async fn revoke_auth_session(
        &self,
        session_id: String,
        revoked_at: Timestamp,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let revoked = transaction
                    .query_row(
                        "UPDATE auth_sessions SET revoked_at = ? \
                 WHERE session_id = ? AND revoked_at IS NULL \
                 RETURNING session_id",
                        params![revoked_at, session_id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .is_some();
                if revoked {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(revoked)
            })
            .await
    }
    /// A person's revoke of session `session_id`. When it is a run of a named client (#280),
    /// revoked or not, it ends that identity instead, with every run and link of it, in the
    /// same transaction. `session_id` may also be a named client's own id, to end an idle
    /// identity that has no live run (#324).
    pub async fn revoke_auth_session_and_identity(
        &self,
        session_id: String,
        revoked_at: Timestamp,
    ) -> Result<RevokedAccess> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let RevokeClientOutcome::Done(revoked) = revoke_auth_session_and_identity_on(
                    &transaction,
                    None,
                    &session_id,
                    &revoked_at,
                )?
                else {
                    unreachable!("no current_session_id was passed");
                };
                if revoked != RevokedAccess::default() {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(revoked)
            })
            .await
    }
    /// Revokes `target_session_id` (or its live promoted renewal successor when already
    /// superseded), refusing self-revocation against the resolved live session ID.
    pub async fn revoke_client_session(
        &self,
        current_session_id: String,
        target_session_id: String,
        revoked_at: Timestamp,
    ) -> Result<RevokeClientOutcome> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let outcome = revoke_auth_session_and_identity_on(
                    &transaction,
                    Some(&current_session_id),
                    &target_session_id,
                    &revoked_at,
                )?;
                if let RevokeClientOutcome::Done(ref revoked) = outcome {
                    if *revoked != RevokedAccess::default() {
                        bump_auth_authority_revision_on(&transaction)?;
                    }
                    transaction.commit()?;
                }
                Ok(outcome)
            })
            .await
    }
    /// Whether the named client `client_id` exists and a person ended it (#324).
    pub async fn mcp_named_client_is_revoked(&self, client_id: String) -> Result<bool> {
        self.database
            .call(move |connection| {
                if !table_has_named_clients(connection)? {
                    return Ok(false);
                }
                Ok(connection
                    .query_row(
                        "SELECT revoked_at IS NOT NULL FROM mcp_named_clients WHERE client_id = ?",
                        [&client_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .unwrap_or(false))
            })
            .await
    }
    pub async fn confirm_pending_auth_session(
        &self,
        session_id: String,
        now: Timestamp,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let confirmed = transaction
                    .query_row(
                        "UPDATE auth_sessions SET delivery_state = ?
                         WHERE session_id = ? AND revoked_at IS NULL AND expires_at > ?
                           AND delivery_state = ? AND renews_session_id IS NULL
                         RETURNING session_id",
                        params![
                            AuthSessionDeliveryState::Active.as_str(),
                            session_id,
                            now,
                            AuthSessionDeliveryState::PendingPairing.as_str()
                        ],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .is_some();
                let available = if confirmed {
                    bump_auth_authority_revision_on(&transaction)?;
                    true
                } else {
                    transaction
                        .query_row(
                            "SELECT 1 FROM auth_sessions
                             WHERE session_id = ? AND revoked_at IS NULL AND expires_at > ?
                               AND delivery_state = ?",
                            params![session_id, now, AuthSessionDeliveryState::Active.as_str()],
                            |_| Ok(()),
                        )
                        .optional()?
                        .is_some()
                };
                transaction.commit()?;
                Ok(available)
            })
            .await
    }
    pub async fn revoke_pending_auth_session(
        &self,
        session_id: String,
        revoked_at: Timestamp,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let revoked = transaction
                    .query_row(
                        "UPDATE auth_sessions SET revoked_at = ?
                         WHERE session_id = ? AND revoked_at IS NULL
                           AND delivery_state = ? AND renews_session_id IS NULL
                         RETURNING session_id",
                        params![
                            revoked_at,
                            session_id,
                            AuthSessionDeliveryState::PendingPairing.as_str()
                        ],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .is_some();
                if revoked {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(revoked)
            })
            .await
    }
    pub async fn confirm_session_renewal(
        &self,
        caller_session_id: String,
        replacement_session_id: String,
        now: Timestamp,
    ) -> Result<ConfirmSessionRenewalOutcome> {
        #[cfg(test)]
        let fail_after_promote = Arc::clone(&self.delivery_test_hooks);
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let Some(caller) = transaction
                    .query_row(
                        &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
                        [&caller_session_id],
                        decode_auth_session,
                    )
                    .optional()?
                else {
                    return Ok(ConfirmSessionRenewalOutcome::CallerUnavailable);
                };
                if !is_renewal_eligible_caller(&caller, &now) {
                    return Ok(ConfirmSessionRenewalOutcome::CallerUnavailable);
                }
                let Some(replacement) = transaction
                    .query_row(
                        &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
                        [&replacement_session_id],
                        decode_auth_session,
                    )
                    .optional()?
                else {
                    return Ok(ConfirmSessionRenewalOutcome::InvalidReplacement);
                };
                if replacement.renews_session_id.as_deref() != Some(caller_session_id.as_str())
                    || !replacement.is_pending_renewal()
                    || replacement.revoked_at.is_some()
                    || replacement.expires_at <= now
                {
                    return Ok(ConfirmSessionRenewalOutcome::InvalidReplacement);
                }

                let promoted_id = transaction
                    .query_row(
                        "UPDATE auth_sessions SET delivery_state = ?
                         WHERE session_id = ? AND renews_session_id = ?
                           AND delivery_state = ? AND revoked_at IS NULL AND expires_at > ?
                         RETURNING session_id",
                        params![
                            AuthSessionDeliveryState::Active.as_str(),
                            replacement_session_id,
                            caller_session_id,
                            AuthSessionDeliveryState::PendingPairing.as_str(),
                            now
                        ],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?;
                if promoted_id.is_none() {
                    return Ok(ConfirmSessionRenewalOutcome::InvalidReplacement);
                }
                #[cfg(test)]
                if fail_after_promote
                    .fail_after_confirm_renewal_promote
                    .load(Ordering::Acquire)
                {
                    return Err(PersistenceError::CommitRejected);
                }
                let revoked_id = transaction
                    .query_row(
                        "UPDATE auth_sessions SET revoked_at = ?
                         WHERE session_id = ? AND revoked_at IS NULL AND delivery_state = ?
                         RETURNING session_id",
                        params![
                            now,
                            caller_session_id,
                            AuthSessionDeliveryState::Active.as_str()
                        ],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?;
                if revoked_id.is_none() {
                    transaction.rollback()?;
                    return Ok(ConfirmSessionRenewalOutcome::CallerUnavailable);
                }
                bump_auth_authority_revision_on(&transaction)?;
                let promoted = transaction.query_row(
                    &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
                    [&replacement_session_id],
                    decode_auth_session,
                )?;
                transaction.commit()?;
                Ok(ConfirmSessionRenewalOutcome::Confirmed(Box::new(promoted)))
            })
            .await
    }
    #[cfg(test)]
    pub(crate) fn fail_after_confirm_renewal_promote_for_test(&self, fail: bool) {
        self.delivery_test_hooks
            .fail_after_confirm_renewal_promote
            .store(fail, Ordering::SeqCst);
    }
    /// Revokes unconfirmed pairing sessions issued at or before the cutoff.
    /// The age gate keeps a sweep from racing a confirmation that is still in
    /// flight on a live connection.
    pub async fn revoke_pending_auth_sessions(
        &self,
        revoked_at: Timestamp,
        issued_at_or_before: Timestamp,
    ) -> Result<Vec<String>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let revoked = {
                    let mut statement = transaction.prepare(
                        "UPDATE auth_sessions SET revoked_at = ?
                         WHERE revoked_at IS NULL AND delivery_state = ?
                           AND issued_at <= ?
                         RETURNING session_id",
                    )?;
                    statement
                        .query_map(
                            params![
                                revoked_at,
                                AuthSessionDeliveryState::PendingPairing.as_str(),
                                issued_at_or_before
                            ],
                            |row| row.get(0),
                        )?
                        .collect::<rusqlite::Result<Vec<_>>>()?
                };
                if !revoked.is_empty() {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(revoked)
            })
            .await
    }
    /// Revokes every live session but `current_session_id`, and ends each named client (#280)
    /// one of them was a run of, with its links, in the same transaction.
    pub async fn revoke_other_auth_sessions(
        &self,
        current_session_id: String,
        revoked_at: Timestamp,
    ) -> Result<RevokedAccess> {
        self.database.call(move |connection| {
            let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let sql = if table_has_named_clients(&transaction)? {
                "UPDATE auth_sessions SET revoked_at = ? WHERE session_id <> ? AND revoked_at IS NULL RETURNING session_id, mcp_named_client_id, delivery_state, renews_session_id"
            } else {
                "UPDATE auth_sessions SET revoked_at = ? WHERE session_id <> ? AND revoked_at IS NULL RETURNING session_id, NULL, delivery_state, renews_session_id"
            };
            let rows = {
                let mut statement = transaction.prepare(sql)?;
                statement
                    .query_map(params![revoked_at, current_session_id], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, AuthSessionDeliveryState>(2)?,
                            row.get::<_, Option<String>>(3)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            let mut revoked = RevokedAccess::default();
            let mut identities = Vec::new();
            for (session_id, identity, delivery_state, renews_session_id) in rows {
                if delivery_state == AuthSessionDeliveryState::PendingPairing
                    && renews_session_id.is_some()
                {
                    revoked.hidden_sessions.push(session_id);
                } else {
                    revoked.sessions.push(session_id);
                }
                if let Some(identity) = identity && !identities.contains(&identity) {
                    identities.push(identity);
                }
            }
            // Idle identities have no session to revoke but are rows of their own (#324).
            if table_has_named_clients(&transaction)? {
                let mut idle = transaction.prepare(
                    "SELECT client_id FROM mcp_named_clients WHERE revoked_at IS NULL \
                     AND client_id IS NOT (SELECT mcp_named_client_id FROM auth_sessions WHERE session_id = ?)",
                )?;
                for identity in idle.query_map([&current_session_id], |row| row.get::<_, String>(0))? {
                    let identity = identity?;
                    if !identities.contains(&identity) {
                        identities.push(identity);
                    }
                }
            }
            for identity in identities {
                revoke_mcp_named_client_on(&transaction, &identity, &revoked_at, &mut revoked)?;
            }
            if revoked != RevokedAccess::default() {
                bump_auth_authority_revision_on(&transaction)?;
            }
            transaction.commit()?;
            Ok(revoked)
        }).await
    }
    pub async fn set_auth_session_last_connected_at(
        &self,
        session_id: String,
        last_connected_at: Timestamp,
    ) -> Result<()> {
        self.database.call(move |connection| {
            let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let changed = transaction.execute("UPDATE auth_sessions SET last_connected_at = ? WHERE session_id = ? AND revoked_at IS NULL", params![last_connected_at,session_id])?;
            if changed > 0 {
                bump_auth_authority_revision_on(&transaction)?;
            }
            transaction.commit()?;
            Ok(())
        }).await
    }

    /// Registers an MCP OAuth client (#139, slice R) under the admission limits, after
    /// pruning what has expired. A source past its hourly registrations, or an unproven class
    /// past its own, is refused. When the requester's class holds its share of the live
    /// never-approved clients, or the global cap is full, the oldest never-approved client of
    /// the source holding the most *within the requester's class* is evicted, with its pending
    /// authorizations; an unproven class evicts nothing and is refused.
    pub async fn register_mcp_oauth_client(
        &self,
        client: McpOAuthClient,
        now_ms: i64,
        limits: McpOAuthLimits,
    ) -> Result<McpOAuthAdmission> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let mut changed = prune_mcp_oauth_on(&transaction, now_ms, limits)?;
                let recent: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_clients WHERE source_key = ? AND created_at > ?",
                    params![client.source_key, now_ms - 60 * 60 * 1_000],
                    |row| row.get(0),
                )?;
                let class = source_class(&client.source_key);
                let unproven = limits.unproven_classes.contains(&class);
                let class_pattern = format!("{class}:%");
                let class_recent: i64 = if unproven {
                    transaction.query_row(
                        "SELECT COUNT(*) FROM mcp_oauth_clients \
                         WHERE source_key LIKE ? AND created_at > ?",
                        params![class_pattern, now_ms - 60 * 60 * 1_000],
                        |row| row.get(0),
                    )?
                } else {
                    0
                };
                let unapproved: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_clients WHERE approved_at IS NULL",
                    [],
                    |row| row.get(0),
                )?;
                // Never-approved clients live a day, longer than any hourly cap: each class may
                // hold only its share of them, so no class takes over the table (round 3).
                let class_unapproved: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_clients \
                     WHERE approved_at IS NULL AND source_key LIKE ?",
                    [&class_pattern],
                    |row| row.get(0),
                )?;
                let needs_room = unapproved >= limits.unapproved_clients
                    || class_unapproved >= limits.class_unapproved_clients;
                // Room is made only within the requester's own proven class.
                let victim = if needs_room && !unproven {
                    transaction
                        .query_row(
                            "SELECT client_id FROM mcp_oauth_clients WHERE approved_at IS NULL \
                             AND source_key = (SELECT source_key FROM mcp_oauth_clients \
                               WHERE approved_at IS NULL AND source_key LIKE ?1 \
                               GROUP BY source_key \
                               ORDER BY COUNT(*) DESC, MIN(created_at) ASC LIMIT 1) \
                             ORDER BY created_at ASC, client_id ASC LIMIT 1",
                            [&class_pattern],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()?
                } else {
                    None
                };
                let admission = if recent >= limits.registrations_per_source_per_hour
                    || class_recent >= limits.unproven_class_registrations_per_hour
                    || (needs_room && victim.is_none())
                {
                    McpOAuthAdmission::Refused
                } else {
                    if let Some(victim) = victim {
                        changed |= transaction.execute(
                            "DELETE FROM mcp_oauth_authorizations \
                             WHERE client_id = ? AND status = 'pending'",
                            [&victim],
                        )? > 0;
                        transaction.execute(
                            "DELETE FROM mcp_oauth_clients WHERE client_id = ?",
                            [&victim],
                        )?;
                    }
                    transaction.execute(
                        "INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, \
                         source_key, created_at, approved_at, last_used_at) \
                         VALUES (?, ?, ?, ?, ?, NULL, NULL)",
                        params![
                            client.client_id,
                            client.client_name,
                            encode_json(&serde_json::json!(client.redirect_uris))?,
                            client.source_key,
                            client.created_at_ms,
                        ],
                    )?;
                    McpOAuthAdmission::Admitted
                };
                if changed {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(admission)
            })
            .await
    }
    pub async fn get_mcp_oauth_client(&self, client_id: String) -> Result<Option<McpOAuthClient>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(MCP_OAUTH_CLIENT_SELECT.to_owned() + " WHERE client_id = ?"),
                        [client_id],
                        decode_mcp_oauth_client,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }
    /// Creates a pending authorization under the admission limits. A client, a source or an
    /// unproven class at its own cap is refused. When a proven class holds its share, or the
    /// global cap is full (or, for a source
    /// that already has one pending, all but the reserved headroom), the oldest pending entry
    /// of the source holding the most within the requester's own class is evicted, so a flood
    /// evicts only its class's entries; an unproven class evicts nothing and is refused.
    pub async fn create_mcp_oauth_authorization(
        &self,
        row: NewMcpOAuthAuthorization,
        now_ms: i64,
        limits: McpOAuthLimits,
    ) -> Result<McpOAuthAdmission> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let pruned = prune_mcp_oauth_on(&transaction, now_ms, limits)?;
                let for_client: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_authorizations \
                     WHERE client_id = ? AND status = 'pending' AND expires_at > ?",
                    params![row.client_id, now_ms],
                    |row| row.get(0),
                )?;
                let for_source: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_authorizations \
                     WHERE source_key = ? AND status = 'pending' AND expires_at > ?",
                    params![row.source_key, now_ms],
                    |row| row.get(0),
                )?;
                let class = source_class(&row.source_key);
                let unproven = limits.unproven_classes.contains(&class);
                let class_pattern = format!("{class}:%");
                let for_class: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_authorizations \
                     WHERE source_key LIKE ? AND status = 'pending' AND expires_at > ?",
                    params![class_pattern, now_ms],
                    |row| row.get(0),
                )?;
                let class_full = for_class >= limits.class_pending;
                if for_client >= limits.pending_per_client
                    || for_source >= limits.pending_per_source
                    || (class_full && unproven)
                {
                    if pruned {
                        bump_auth_authority_revision_on(&transaction)?;
                    }
                    transaction.commit()?;
                    return Ok(McpOAuthAdmission::Refused);
                }
                let total: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM mcp_oauth_authorizations \
                     WHERE status = 'pending' AND expires_at > ?",
                    params![now_ms],
                    |row| row.get(0),
                )?;
                let room = if for_source == 0 {
                    limits.pending
                } else {
                    limits.pending - limits.pending_reserved
                };
                // At the global cap, room is made only within the requester's own proven class:
                // an unproven class evicts nothing, and no class evicts another's.
                if total >= room || class_full {
                    let evicted = !unproven
                        && transaction.execute(
                            "DELETE FROM mcp_oauth_authorizations WHERE id = (\
                               SELECT id FROM mcp_oauth_authorizations \
                               WHERE status = 'pending' AND expires_at > ?1 \
                               AND source_key = (SELECT source_key FROM mcp_oauth_authorizations \
                                 WHERE status = 'pending' AND expires_at > ?1 \
                                 AND source_key LIKE ?2 GROUP BY source_key \
                                 ORDER BY COUNT(*) DESC, MIN(created_at) ASC LIMIT 1) \
                               ORDER BY created_at ASC, id ASC LIMIT 1)",
                            params![now_ms, class_pattern],
                        )? == 1;
                    if !evicted {
                        if pruned {
                            bump_auth_authority_revision_on(&transaction)?;
                        }
                        transaction.commit()?;
                        return Ok(McpOAuthAdmission::Refused);
                    }
                }
                transaction.execute(
                    "INSERT INTO mcp_oauth_authorizations (id, user_code, client_id, redirect_uri, \
                     code_challenge, state, resource, scopes, origin, source_key, \
                     status_cookie_hash, status, approved_access, approved_scopes, code_hash, \
                     code_expires_at, session_id, created_at, expires_at) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, \
                     NULL, ?, ?)",
                    params![
                        row.id,
                        row.user_code,
                        row.client_id,
                        row.redirect_uri,
                        row.code_challenge,
                        row.state,
                        row.resource,
                        row.scopes,
                        row.origin,
                        row.source_key,
                        row.status_cookie_hash,
                        row.created_at_ms,
                        row.expires_at_ms,
                    ],
                )?;
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(McpOAuthAdmission::Admitted)
            })
            .await
    }
    pub async fn get_mcp_oauth_authorization(
        &self,
        id: String,
    ) -> Result<Option<McpOAuthAuthorization>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(MCP_OAUTH_AUTHORIZATION_SELECT.to_owned() + " WHERE a.id = ?"),
                        [id],
                        decode_mcp_oauth_authorization,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }
    pub async fn get_mcp_oauth_authorization_by_code(
        &self,
        code_hash: String,
    ) -> Result<Option<McpOAuthAuthorization>> {
        self.database
            .call(move |connection| {
                connection
                    .query_row(
                        &(MCP_OAUTH_AUTHORIZATION_SELECT.to_owned() + " WHERE a.code_hash = ?"),
                        [code_hash],
                        decode_mcp_oauth_authorization,
                    )
                    .optional()
                    .map_err(Into::into)
            })
            .await
    }
    /// The authorizations still waiting for a person, oldest first.
    pub async fn list_pending_mcp_oauth_authorizations(
        &self,
        now_ms: i64,
    ) -> Result<Vec<McpOAuthAuthorization>> {
        self.database
            .call(move |connection| {
                collect(
                    connection,
                    &(MCP_OAUTH_AUTHORIZATION_SELECT.to_owned()
                        + " WHERE a.status = 'pending' AND a.expires_at > ? \
                           ORDER BY a.created_at ASC, a.id ASC"),
                    [now_ms],
                    decode_mcp_oauth_authorization,
                )
            })
            .await
    }
    /// Approves (with the access and scopes a person chose) or denies a pending
    /// authorization; `false` when it is no longer pending.
    pub async fn decide_mcp_oauth_authorization(
        &self,
        id: String,
        decision: McpOAuthDecision,
        now_ms: i64,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let changed = match &decision {
                    McpOAuthDecision::Approve { access, scopes } => {
                        let changed = transaction.execute(
                            "UPDATE mcp_oauth_authorizations \
                             SET status = 'approved', approved_access = ?, approved_scopes = ? \
                             WHERE id = ? AND status = 'pending' AND expires_at > ?",
                            params![access, scopes, id, now_ms],
                        )? == 1;
                        if changed {
                            transaction.execute(
                                "UPDATE mcp_oauth_clients \
                                 SET approved_at = COALESCE(approved_at, ?) WHERE client_id = \
                                 (SELECT client_id FROM mcp_oauth_authorizations WHERE id = ?)",
                                params![now_ms, id],
                            )?;
                        }
                        changed
                    }
                    McpOAuthDecision::Deny => {
                        transaction.execute(
                            "UPDATE mcp_oauth_authorizations SET status = 'denied' \
                             WHERE id = ? AND status = 'pending' AND expires_at > ?",
                            params![id, now_ms],
                        )? == 1
                    }
                };
                if changed {
                    bump_auth_authority_revision_on(&transaction)?;
                }
                transaction.commit()?;
                Ok(changed)
            })
            .await
    }
    /// Stores the hash of a new authorization code on an approved authorization that has none
    /// yet; `false` when it already has one, is not approved, or has expired.
    pub async fn attach_mcp_oauth_code(
        &self,
        id: String,
        code_hash: String,
        code_expires_at_ms: i64,
        now_ms: i64,
    ) -> Result<bool> {
        self.database
            .call(move |connection| {
                Ok(connection.execute(
                    "UPDATE mcp_oauth_authorizations SET code_hash = ?, code_expires_at = ? \
                     WHERE id = ? AND status = 'approved' AND code_hash IS NULL AND expires_at > ?",
                    params![code_hash, code_expires_at_ms, id, now_ms],
                )? == 1)
            })
            .await
    }
    /// Exchanges an approved authorization's code, once: in one transaction the authorization
    /// becomes `exchanged`, and the grant's session and first refresh token are written. A
    /// code already exchanged (a replay, or the loser of a race) revokes the session it
    /// minted instead.
    pub async fn exchange_mcp_oauth_code(
        &self,
        exchange: McpOAuthCodeExchange,
        now_ms: i64,
    ) -> Result<McpOAuthExchangeOutcome> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let claimed = transaction.execute(
                    "UPDATE mcp_oauth_authorizations SET status = 'exchanged', session_id = ? \
                     WHERE id = ? AND code_hash = ? AND status = 'approved' \
                     AND code_expires_at > ?",
                    params![
                        exchange.session.session_id,
                        exchange.authorization_id,
                        exchange.code_hash,
                        now_ms
                    ],
                )? == 1;
                if !claimed {
                    let revoked = revoke_replayed_code_on(
                        &transaction,
                        &exchange.code_hash,
                        &exchange.revoked_at,
                    )?;
                    transaction.commit()?;
                    return Ok(match revoked {
                        Some(session_id) => McpOAuthExchangeOutcome::Replayed { session_id },
                        None => McpOAuthExchangeOutcome::Refused,
                    });
                }
                insert_auth_session_on(
                    &transaction,
                    &exchange.session,
                    Some(&exchange.resource),
                    None,
                )?;
                transaction.execute(
                    "INSERT INTO mcp_oauth_refresh_tokens \
                     (token_hash, session_id, client_id, issued_at, used_at) \
                     VALUES (?, ?, ?, ?, NULL)",
                    params![
                        exchange.refresh_token_hash,
                        exchange.session.session_id,
                        exchange.client_id,
                        now_ms
                    ],
                )?;
                transaction.execute(
                    "UPDATE mcp_oauth_clients SET last_used_at = ? WHERE client_id = ?",
                    params![now_ms, exchange.client_id],
                )?;
                bump_auth_authority_revision_on(&transaction)?;
                transaction.commit()?;
                Ok(McpOAuthExchangeOutcome::Exchanged)
            })
            .await
    }
    /// A second use of a code that was already exchanged revokes the session it minted
    /// (RFC 6749 §4.1.2); `None` when the code names no exchanged authorization.
    pub async fn revoke_replayed_mcp_oauth_code(
        &self,
        code_hash: String,
        revoked_at: Timestamp,
    ) -> Result<Option<String>> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let revoked = revoke_replayed_code_on(&transaction, &code_hash, &revoked_at)?;
                transaction.commit()?;
                Ok(revoked)
            })
            .await
    }
    /// Rotates a refresh token, once. In one transaction an unused token of a live session,
    /// for this client and resource, is marked used, its successor is stored, and the
    /// session's expiry moves to `new_expires_at` (narrowing its scopes when asked). Any use
    /// of a token already used revokes the whole grant (RFC 9700 §4.14.2).
    pub async fn rotate_mcp_oauth_refresh_token(
        &self,
        rotation: McpOAuthRefreshRotation,
        now_ms: i64,
    ) -> Result<McpOAuthRefreshOutcome> {
        self.database
            .call(move |connection| {
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let outcome = rotate_refresh_token_on(&transaction, &rotation, now_ms)?;
                transaction.commit()?;
                Ok(outcome)
            })
            .await
    }

    async fn delete(&self, sql: &'static str, id: String) -> Result<()> {
        self.database
            .call(move |connection| {
                connection.execute(sql, [id])?;
                Ok(())
            })
            .await
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NewOrchestrationEvent {
    pub event_id: String,
    pub event_type: String,
    pub aggregate_kind: String,
    pub aggregate_id: String,
    pub occurred_at: Timestamp,
    pub command_id: Option<String>,
    pub causation_event_id: Option<String>,
    pub correlation_id: Option<String>,
    pub payload: Value,
    pub metadata: Value,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OrchestrationEvent {
    pub sequence: i64,
    #[serde(flatten)]
    pub event: NewOrchestrationEvent,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CommandReceipt {
    pub command_id: String,
    pub aggregate_kind: String,
    pub aggregate_id: String,
    pub accepted_at: Timestamp,
    pub result_sequence: i64,
    pub status: String,
    pub error: Option<String>,
    pub payload_digest: Option<String>,
}

pub(crate) fn finalize_command_receipt_on(
    connection: &Connection,
    receipt: CommandReceipt,
) -> Result<()> {
    let command_id = receipt.command_id.clone();
    let changed = connection.execute(
        "INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT (command_id) DO UPDATE SET \
           aggregate_kind = excluded.aggregate_kind, aggregate_id = excluded.aggregate_id, accepted_at = excluded.accepted_at, \
           result_sequence = excluded.result_sequence, status = excluded.status, error = excluded.error, payload_digest = excluded.payload_digest \
         WHERE orchestration_command_receipts.status IN ('reserved', 'prepared') \
           AND orchestration_command_receipts.aggregate_kind = excluded.aggregate_kind \
           AND orchestration_command_receipts.aggregate_id = excluded.aggregate_id \
           AND orchestration_command_receipts.payload_digest IS excluded.payload_digest",
        params![
            receipt.command_id,
            receipt.aggregate_kind,
            receipt.aggregate_id,
            receipt.accepted_at,
            receipt.result_sequence,
            receipt.status,
            receipt.error,
            receipt.payload_digest
        ],
    )?;
    if changed == 1 {
        Ok(())
    } else {
        Err(PersistenceError::CommandReceiptConflict(command_id))
    }
}
/// A worktree BiBCode created, as `worktree_creation_records` stores it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorktreeCreationRecord {
    pub record_id: i64,
    pub project_cwd: String,
    pub worktree_path: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorktreeRemovalReceipt {
    pub owner_thread_id: String,
    pub project_cwd: String,
    pub worktree_path: String,
    pub identity_nonce: String,
    pub state: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CheckpointDiffBlob {
    pub thread_id: String,
    pub from_turn_count: i64,
    pub to_turn_count: i64,
    pub diff: String,
    pub created_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProviderSessionRuntime {
    pub thread_id: String,
    pub provider_name: String,
    pub provider_instance_id: Option<String>,
    pub adapter_key: String,
    pub runtime_mode: String,
    pub status: String,
    pub last_seen_at: Timestamp,
    pub resume_cursor: Option<Value>,
    pub runtime_payload: Option<Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionProject {
    pub project_id: String,
    pub title: String,
    pub workspace_root: String,
    pub default_model_selection: Option<Value>,
    pub scripts: Value,
    pub worktree_discovery: Value,
    pub worktree_repository_key: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
    pub deleted_at: Option<Timestamp>,
    pub repository_identity: Option<Value>,
    /// The project's review prompt (#293); `""` falls through to the user's and the built-in one.
    #[serde(default)]
    pub code_review_prompt: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorktreeRepositoryPinOutcome {
    Established,
    Matched,
    Mismatch { pinned_repository_key: String },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionThread {
    pub thread_id: String,
    pub project_id: String,
    pub title: String,
    pub kind: String,
    pub model_selection: Value,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub latest_turn_id: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
    pub archived_at: Option<Timestamp>,
    pub latest_user_message_at: Option<Timestamp>,
    pub pending_approval_count: i64,
    pub pending_user_input_count: i64,
    pub has_actionable_proposed_plan: i64,
    /// The state of the newest delivery on this thread that the user still has
    /// to resolve (`failed` or `uncertain`), or `None` when there is none.
    /// Derived from the outbox on every delivery transition, so it clears itself.
    pub unresolved_delivery_state: Option<String>,
    pub unresolved_delivery_detail: Option<String>,
    pub deleted_at: Option<Timestamp>,
    /// Host thread of a `panel` thread, recorded by `worktree.createPanel`.
    #[serde(default)]
    pub host_thread_id: Option<String>,
    /// The thread's unsettled conversation compaction (`compactionId`, `trigger`, `state`,
    /// `failedMessageId`), projected from its events.
    #[serde(default)]
    pub compaction: Option<Value>,
    /// When the provider last showed progress on this thread: one of its events, or the
    /// session entering `starting` or `running`. Client edits never move it. The left
    /// panel ages a Working status from it (#187).
    #[serde(default)]
    pub last_activity_at: Option<Timestamp>,
    /// `{ actor, purpose }` of a thread an outside agent created (#139, slice X1); `None` for
    /// a person's thread.
    #[serde(default)]
    pub requester: Option<Value>,
    /// A `panel` thread that is a side chat of its host (#265): its first delivered turn
    /// carries the host's messages, and it captures no checkpoints.
    #[serde(default)]
    pub side_chat: bool,
    /// A `panel` thread started as a code review (#293): it offers no Implement.
    #[serde(default)]
    pub code_review: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorktreeCatalogProjection {
    pub project: ProjectionProject,
    pub threads: Vec<ProjectionThread>,
    pub truncated: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionThreadMessage {
    pub message_id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub role: String,
    pub text: String,
    pub attachments: Option<Value>,
    pub is_streaming: bool,
    pub delivery_state: Option<String>,
    pub delivery_provider: Option<String>,
    pub delivery_provider_instance_id: Option<String>,
    pub delivery_detail: Option<String>,
    pub delivery_reason: Option<String>,
    pub delivery_mode: Option<String>,
    pub delivery_held: Option<bool>,
    /// The failed message this server-admitted copy sends again.
    #[serde(default)]
    pub resend_of_message_id: Option<String>,
    /// The outside agent that sent this user message (#139, slice X1).
    #[serde(default)]
    pub actor: Option<Value>,
    /// The thread this message came from (a chat panel's provenance, slice X4).
    #[serde(default)]
    pub source_thread_id: Option<String>,
    /// A person's request this message carries (`sendRequests.send`): `requestId`, `action`
    /// and `sourceAddress`.
    #[serde(default)]
    pub person_send: Option<Value>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
/// See [`Repositories::load_thread_history_marks`]. Each history map is keyed by row id and
/// holds the row's `written_sequence`: the sequence of the event that last wrote it.
#[derive(Clone, Debug, Default)]
pub struct ThreadHistoryMarks {
    /// The sequence of the thread's last revert, or 0.
    pub epoch: i64,
    pub messages: HashMap<String, i64>,
    pub activities: HashMap<String, i64>,
    pub reasoning: HashMap<String, i64>,
    pub proposed_plans: HashMap<String, i64>,
    /// Request ids of the thread's pending approvals.
    pub pending_approvals: std::collections::HashSet<String>,
    /// Request ids of the thread's open user-input requests.
    pub open_user_inputs: std::collections::HashSet<String>,
    /// Plan ids of this thread named as the source plan by a running turn, on any thread.
    pub running_source_plans: std::collections::HashSet<String>,
}

/// The rows a shell snapshot shows; see [`Repositories::load_shell_snapshot_rows`].
#[derive(Clone, Debug)]
pub struct ShellSnapshotRows {
    pub projects: Vec<ProjectionProject>,
    pub threads: Vec<ProjectionThread>,
    pub sessions: Vec<ProjectionThreadSession>,
    pub latest_turns: Vec<ProjectionTurn>,
    pub preview_messages: Vec<ProjectionThreadMessage>,
    pub preview_activities: Vec<ProjectionThreadActivity>,
    pub states: Vec<ProjectionState>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionThreadActivity {
    pub activity_id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub tone: String,
    pub kind: String,
    pub summary: String,
    pub payload: Value,
    pub sequence: Option<i64>,
    pub created_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionThreadSession {
    pub thread_id: String,
    pub status: String,
    pub provider_name: Option<String>,
    pub provider_instance_id: Option<String>,
    pub runtime_mode: String,
    pub active_turn_id: Option<String>,
    pub last_error: Option<String>,
    pub last_error_class: Option<String>,
    pub last_error_reason: Option<String>,
    pub updated_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionPendingApproval {
    pub request_id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub status: String,
    pub decision: Option<String>,
    pub created_at: Timestamp,
    pub resolved_at: Option<Timestamp>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionState {
    pub projector: String,
    pub last_applied_sequence: i64,
    pub updated_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionThreadProposedPlan {
    pub plan_id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub plan_markdown: String,
    pub implemented_at: Option<Timestamp>,
    pub implementation_thread_id: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
/// One block of provider reasoning (a Claude thinking block, a Codex reasoning item). Its text
/// is provider output and never leaves the projection through logs or traces.
#[derive(Clone, Serialize, Deserialize)]
pub struct ProjectionThreadReasoning {
    pub reasoning_id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub text: String,
    pub is_streaming: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

impl std::fmt::Debug for ProjectionThreadReasoning {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProjectionThreadReasoning")
            .field("reasoning_id", &self.reasoning_id)
            .field("thread_id", &self.thread_id)
            .field("turn_id", &self.turn_id)
            .field("text_len", &self.text.len())
            .field("is_streaming", &self.is_streaming)
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionTurn {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub pending_message_id: Option<String>,
    pub source_proposed_plan_thread_id: Option<String>,
    pub source_proposed_plan_id: Option<String>,
    pub assistant_message_id: Option<String>,
    pub state: String,
    pub requested_at: Timestamp,
    pub started_at: Option<Timestamp>,
    pub completed_at: Option<Timestamp>,
    pub checkpoint_turn_count: Option<i64>,
    pub checkpoint_ref: Option<String>,
    pub checkpoint_status: Option<String>,
    pub checkpoint_files: Value,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionTurnById {
    pub thread_id: String,
    pub turn_id: String,
    pub pending_message_id: Option<String>,
    pub source_proposed_plan_thread_id: Option<String>,
    pub source_proposed_plan_id: Option<String>,
    pub assistant_message_id: Option<String>,
    pub state: String,
    pub requested_at: Timestamp,
    pub started_at: Option<Timestamp>,
    pub completed_at: Option<Timestamp>,
    pub checkpoint_turn_count: Option<i64>,
    pub checkpoint_ref: Option<String>,
    pub checkpoint_status: Option<String>,
    pub checkpoint_files: Value,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionPendingTurnStart {
    pub thread_id: String,
    pub message_id: String,
    pub source_proposed_plan_thread_id: Option<String>,
    pub source_proposed_plan_id: Option<String>,
    pub requested_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectionCheckpoint {
    pub thread_id: String,
    pub turn_id: String,
    pub checkpoint_turn_count: i64,
    pub checkpoint_ref: String,
    pub status: String,
    pub files: Value,
    /// Whether the turn before's checkpoint is a trusted baseline, so `files` and the one-turn
    /// patch are this turn's change. A `ready` turn without it can still be reverted to.
    pub diff_available: bool,
    pub assistant_message_id: Option<String>,
    pub completed_at: Timestamp,
}
/// A thread and the stored directory its Git commands run in (#279).
#[derive(Clone, Debug)]
pub struct ThreadCheckout {
    pub thread_id: String,
    pub title: String,
    pub directory: String,
    pub deleted: bool,
}
/// A turn's start or end in the event log (#279).
#[derive(Clone, Debug)]
pub struct TurnEventRecord {
    pub event_id: String,
    pub thread_id: String,
    pub event_type: String,
    pub payload: Value,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthPairingLink {
    pub id: String,
    pub credential: String,
    pub method: String,
    pub scopes: Value,
    pub subject: String,
    pub label: Option<String>,
    pub proof_key_thumbprint: Option<String>,
    pub created_at: Timestamp,
    pub expires_at: Timestamp,
    pub consumed_at: Option<Timestamp>,
    pub revoked_at: Option<Timestamp>,
    pub reach: Option<String>,
    pub off_host: Option<bool>,
    /// The MCP access ceiling of an `mcp-client` credential; `None` for every other kind.
    pub mcp_access: Option<String>,
    /// The named client (#280) an `mcp-client` link signs a run of in; `None` when unnamed.
    #[serde(default)]
    pub mcp_named_client: Option<McpNamedClient>,
}
/// A named MCP client (#280): the durable, non-secret identity `bibcode mcp --client <name>`
/// keeps across runs. `id` is `nc_` plus a UUID, so it never equals a session id.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct McpNamedClient {
    pub id: String,
    pub name: String,
}
/// The prefix of every named client id (#280).
pub const NAMED_CLIENT_ID_PREFIX: &str = "nc_";
/// A named client that has not been ended, as the authority snapshot carries it (#324).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiveMcpNamedClient {
    pub id: String,
    pub name: String,
    pub created_at: Timestamp,
    /// A person took this identity over: each new run starts read-only until Hand back.
    pub taken_over: bool,
}
/// One session's MCP access after Take over or Hand back: `(session_id, access, hand_back)`.
pub type McpSessionAccess = (String, Option<String>, Option<String>);
/// What a person's revoke ended, ids only.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RevokedAccess {
    pub sessions: Vec<String>,
    /// Revoked pending renewal rows hidden from Paired clients and `ClientRemoved` counts.
    pub hidden_sessions: Vec<String>,
    pub pairings: Vec<String>,
    /// The named clients it ended (#280).
    pub named_clients: Vec<String>,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RevokeClientOutcome {
    SelfRevokeNotAllowed,
    Done(RevokedAccess),
}
#[derive(Clone, Debug)]
pub enum FindOrCreatePendingRenewalOutcome {
    Existing(Box<AuthSession>),
    Created(Box<AuthSession>),
    CallerUnavailable,
    CapacityExceeded,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NewAuthPairingOffer {
    pub principal_id: String,
    pub idempotency_key: String,
    pub input_fingerprint: String,
    pub expires_at: Timestamp,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthPairingOffer {
    pub principal_id: String,
    pub idempotency_key: String,
    pub input_fingerprint: String,
    pub pairing_id: Option<String>,
    pub result: Option<Value>,
    pub expires_at: Timestamp,
    pub cancelled_at: Option<Timestamp>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthPairingOfferReservation {
    pub offer: AuthPairingOffer,
    pub pairing: Option<AuthPairingLink>,
    pub reserved: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthAuthoritySnapshot {
    pub revision: u64,
    pub next_expiry_at: Option<Timestamp>,
    pub pairings: Vec<AuthPairingLink>,
    pub offers: Vec<AuthPairingOffer>,
    pub sessions: Vec<AuthSession>,
    /// Remote MCP authorizations waiting for a person (#139, slice R).
    #[serde(skip)]
    pub pending_mcp_authorizations: Vec<McpOAuthAuthorization>,
    /// Named clients not yet ended, oldest first (#324).
    #[serde(skip)]
    pub mcp_named_clients: Vec<LiveMcpNamedClient>,
}
/// A dynamically registered public OAuth client of remote MCP (#139, slice R).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpOAuthClient {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub source_key: String,
    pub created_at_ms: i64,
    pub approved_at_ms: Option<i64>,
    pub last_used_at_ms: Option<i64>,
}
/// The admission limits of the unauthenticated OAuth routes, and how long rows are kept.
#[derive(Clone, Copy, Debug)]
pub struct McpOAuthLimits {
    pub registrations_per_source_per_hour: i64,
    pub unapproved_clients: i64,
    pub pending_per_client: i64,
    pub pending_per_source: i64,
    pub pending: i64,
    /// Of `pending`, the entries kept for sources that have none pending.
    pub pending_reserved: i64,
    /// Source classes whose per-source key the server cannot prove (a local proxy's
    /// `X-Forwarded-For`): they share a class cap and never evict another entry.
    pub unproven_classes: &'static [&'static str],
    /// Pending authorizations one source class may hold in all; the classes' shares sum to
    /// no more than `pending`.
    pub class_pending: i64,
    /// Never-approved clients one source class may hold in all; the classes' shares sum to no
    /// more than `unapproved_clients`.
    pub class_unapproved_clients: i64,
    /// Registrations an unproven class may make in an hour, in all.
    pub unproven_class_registrations_per_hour: i64,
    pub unapproved_client_ttl_ms: i64,
    pub approved_client_idle_ms: i64,
    /// How long an authorization row outlives its expiry, so a replayed code still finds it.
    pub finished_authorization_ttl_ms: i64,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum McpOAuthAdmission {
    Admitted,
    /// The client or the source is at its own cap.
    Refused,
}
#[derive(Clone, Debug)]
pub struct NewMcpOAuthAuthorization {
    pub id: String,
    pub user_code: String,
    pub client_id: String,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub state: Option<String>,
    pub resource: String,
    /// Space-separated.
    pub scopes: String,
    pub origin: String,
    pub source_key: String,
    pub status_cookie_hash: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpOAuthAuthorization {
    pub id: String,
    pub user_code: String,
    pub client_id: String,
    /// The client's registered name (untrusted text); empty once the client is gone.
    pub client_name: String,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub state: Option<String>,
    pub resource: String,
    /// Space-separated.
    pub scopes: String,
    pub origin: String,
    pub source_key: String,
    pub status_cookie_hash: String,
    /// `pending`, `approved`, `denied` or `exchanged`.
    pub status: String,
    pub approved_access: Option<String>,
    pub approved_scopes: Option<String>,
    pub code_hash: Option<String>,
    pub code_expires_at_ms: Option<i64>,
    pub session_id: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}
#[derive(Clone, Debug)]
pub enum McpOAuthDecision {
    /// `scopes` space-separated.
    Approve {
        access: String,
        scopes: String,
    },
    Deny,
}
#[derive(Clone, Debug)]
pub struct McpOAuthCodeExchange {
    pub authorization_id: String,
    pub code_hash: String,
    pub client_id: String,
    pub resource: String,
    pub session: NewAuthSession,
    pub refresh_token_hash: String,
    /// When a replay revokes the session it minted.
    pub revoked_at: Timestamp,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum McpOAuthExchangeOutcome {
    Exchanged,
    /// The code was used before: the session it minted is revoked.
    Replayed {
        session_id: String,
    },
    Refused,
}
#[derive(Clone, Debug)]
pub struct McpOAuthRefreshRotation {
    pub token_hash: String,
    pub new_token_hash: String,
    pub client_id: String,
    pub resource: String,
    /// A narrower set the client asked for; `None` keeps the grant's.
    pub scopes: Option<Vec<String>>,
    pub new_expires_at: Timestamp,
    pub now: Timestamp,
}
#[derive(Clone, Debug)]
pub enum McpOAuthRefreshOutcome {
    Rotated(Box<AuthSession>),
    /// A token used before: the grant is revoked (`revoked` is whether it was still live).
    Reused {
        session_id: String,
        revoked: bool,
    },
    InvalidGrant,
    InvalidScope,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthPairingOfferCancellation {
    pub pairing_id: Option<String>,
    pub revoked: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthSessionClient {
    pub label: Option<String>,
    pub ip_address: Option<String>,
    pub user_agent: Option<String>,
    pub device_type: String,
    pub os: Option<String>,
    pub browser: Option<String>,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthSessionDeliveryState {
    Active,
    PendingPairing,
}

impl AuthSessionDeliveryState {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::PendingPairing => "pending-pairing",
        }
    }
}

impl rusqlite::types::FromSql for AuthSessionDeliveryState {
    fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
        match value.as_str()? {
            "active" => Ok(Self::Active),
            "pending-pairing" => Ok(Self::PendingPairing),
            value => Err(rusqlite::types::FromSqlError::Other(
                format!("invalid auth session delivery state: {value}").into(),
            )),
        }
    }
}

#[derive(Clone, Debug)]
pub enum ConfirmSessionRenewalOutcome {
    Confirmed(Box<AuthSession>),
    CallerUnavailable,
    InvalidReplacement,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NewAuthSession {
    pub session_id: String,
    pub subject: String,
    pub scopes: Value,
    pub method: String,
    pub client: AuthSessionClient,
    pub issued_at: Timestamp,
    pub expires_at: Timestamp,
    pub reach: Option<String>,
    pub off_host: Option<bool>,
    /// The MCP access ceiling of an `mcp-client` credential; `None` for every other kind.
    pub mcp_access: Option<String>,
    pub delivery_state: AuthSessionDeliveryState,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthSession {
    pub session_id: String,
    pub subject: String,
    pub scopes: Value,
    pub method: String,
    pub client: AuthSessionClient,
    pub issued_at: Timestamp,
    pub expires_at: Timestamp,
    pub last_connected_at: Option<Timestamp>,
    pub revoked_at: Option<Timestamp>,
    pub reach: Option<String>,
    pub off_host: Option<bool>,
    /// The MCP access ceiling of an `mcp-client` credential; `None` for every other kind.
    pub mcp_access: Option<String>,
    /// The access a person's Take over replaced, which Hand back restores (#139, slice X1).
    #[serde(default)]
    pub mcp_access_hand_back: Option<String>,
    pub delivery_state: AuthSessionDeliveryState,
    /// The resource (`<origin>/mcp`) a remote OAuth session is bound to (#139, slice R);
    /// `None` for every other session.
    #[serde(default)]
    pub mcp_resource: Option<String>,
    /// The named client (#280) whose run this `mcp-client` session is; `None` when unnamed.
    #[serde(default)]
    pub mcp_named_client: Option<McpNamedClient>,
    /// Superseded session ID bound to this pending sliding renewal replacement.
    #[serde(default)]
    pub renews_session_id: Option<String>,
}

impl AuthSession {
    #[must_use]
    pub fn is_pending_renewal(&self) -> bool {
        self.delivery_state == AuthSessionDeliveryState::PendingPairing
            && self.renews_session_id.is_some()
    }
}

fn is_renewal_eligible_caller(caller: &AuthSession, now: &str) -> bool {
    caller.revoked_at.is_none()
        && caller.expires_at.as_str() > now
        && caller.delivery_state == AuthSessionDeliveryState::Active
        && caller.subject != crate::auth::DESKTOP_BOOTSTRAP_SUBJECT
        && caller.subject != crate::auth::MCP_CLIENT_SUBJECT
}

const PROJECT_SELECT: &str = "SELECT project_id, title, workspace_root, default_model_selection_json, scripts_json, worktree_discovery_json, (SELECT repository_key FROM project_worktree_repository_pins WHERE project_id = projection_projects.project_id), created_at, updated_at, deleted_at, repository_identity_json, code_review_prompt FROM projection_projects";
const THREAD_SELECT: &str = "SELECT thread_id, project_id, title, kind, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, latest_user_message_at, pending_approval_count, pending_user_input_count, has_actionable_proposed_plan, unresolved_delivery_state, unresolved_delivery_detail, deleted_at, host_thread_id, compaction_json, last_activity_at, requester_json, side_chat, code_review FROM projection_threads";
const PROJECT_LIST_ORDER: &str = " ORDER BY created_at ASC, project_id ASC";
const MESSAGE_SELECT: &str = "SELECT message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, delivery_state, delivery_provider, delivery_detail, created_at, updated_at, delivery_mode, delivery_held, delivery_reason, delivery_provider_instance_id, resend_of_message_id, actor_json, source_thread_id, person_send_json FROM projection_thread_messages";
const MESSAGE_LIST_ORDER: &str = " ORDER BY CASE WHEN delivery_state = 'queued' THEN (SELECT receipt.result_sequence FROM provider_turn_outbox AS queued JOIN orchestration_command_receipts AS receipt ON receipt.command_id = queued.command_id WHERE queued.message_id = projection_thread_messages.message_id) END ASC, created_at ASC, message_id ASC";
const ACTIVITY_SELECT: &str = "SELECT activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at FROM projection_thread_activities";
/// Activities without a provider sequence come first: SQLite sorts NULL before any value in
/// ascending order. Spelled this way, the order is that of
/// `idx_projection_thread_activities_thread_sequence_created_id`, so a thread's activities
/// stream from the index instead of going through a temporary sort, which spills their
/// payloads to a temporary file once they outgrow the page cache.
const ACTIVITY_LIST_ORDER: &str = " ORDER BY sequence ASC, created_at ASC, activity_id ASC";
const THREAD_SESSION_SELECT: &str = "SELECT thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, last_error, last_error_class, last_error_reason, updated_at FROM projection_thread_sessions";
const PROJECTION_STATE_LIST: &str = "SELECT projector, last_applied_sequence, updated_at FROM projection_state ORDER BY projector ASC";
const PROVIDER_TURN_DELIVERY_SELECT: &str = "SELECT command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held FROM provider_turn_outbox";
const TURN_SELECT: &str = "SELECT thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id, source_proposed_plan_id, assistant_message_id, state, requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json FROM projection_turns";
const TURN_UPSERT_SQL: &str = "INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id, source_proposed_plan_id, assistant_message_id, state, requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id, turn_id) DO UPDATE SET pending_message_id=excluded.pending_message_id, source_proposed_plan_thread_id=excluded.source_proposed_plan_thread_id, source_proposed_plan_id=excluded.source_proposed_plan_id, assistant_message_id=excluded.assistant_message_id, state=excluded.state, requested_at=excluded.requested_at, started_at=excluded.started_at, completed_at=excluded.completed_at, checkpoint_turn_count=excluded.checkpoint_turn_count, checkpoint_ref=excluded.checkpoint_ref, checkpoint_status=excluded.checkpoint_status, checkpoint_files_json=excluded.checkpoint_files_json";
const PAIRING_SELECT: &str = "SELECT id, credential, method, scopes, subject, label, proof_key_thumbprint, created_at, expires_at, consumed_at, revoked_at, reach, off_host, mcp_access, mcp_named_client_id, (SELECT name FROM mcp_named_clients WHERE client_id = auth_pairing_links.mcp_named_client_id) FROM auth_pairing_links";
const PAIRING_OFFER_SELECT: &str = "SELECT principal_id, idempotency_key, input_fingerprint, pairing_id, result_json, expires_at, cancelled_at FROM auth_pairing_offer_idempotency WHERE expires_at > ? ORDER BY expires_at, principal_id, idempotency_key";
const PAIRING_OFFER_BY_KEY_SQL: &str = "SELECT principal_id, idempotency_key, input_fingerprint, pairing_id, result_json, expires_at, cancelled_at FROM auth_pairing_offer_idempotency WHERE expires_at > ? AND principal_id = ? AND idempotency_key = ?";
const PAIRING_RETURNING_SQL: &str = "UPDATE auth_pairing_links SET consumed_at = ? WHERE credential = ? AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > ? AND (proof_key_thumbprint IS NULL OR proof_key_thumbprint = ?) RETURNING id, credential, method, scopes, subject, label, proof_key_thumbprint, created_at, expires_at, consumed_at, revoked_at, reach, off_host, mcp_access, mcp_named_client_id, (SELECT name FROM mcp_named_clients WHERE client_id = auth_pairing_links.mcp_named_client_id)";
const AUTH_SESSION_SELECT: &str = "SELECT session_id, subject, scopes, method, client_label, client_ip_address, client_user_agent, client_device_type, client_os, client_browser, issued_at, expires_at, last_connected_at, revoked_at, reach, off_host, delivery_state, mcp_access, mcp_access_hand_back, mcp_resource, mcp_named_client_id, (SELECT name FROM mcp_named_clients WHERE client_id = auth_sessions.mcp_named_client_id), renews_session_id FROM auth_sessions";

const MCP_OAUTH_CLIENT_SELECT: &str = "SELECT client_id, client_name, redirect_uris_json, source_key, created_at, approved_at, last_used_at FROM mcp_oauth_clients";
const MCP_OAUTH_AUTHORIZATION_SELECT: &str = "SELECT a.id, a.user_code, a.client_id, a.redirect_uri, a.code_challenge, a.state, a.resource, a.scopes, a.origin, a.source_key, a.status_cookie_hash, a.status, a.approved_access, a.approved_scopes, a.code_hash, a.code_expires_at, a.session_id, a.created_at, a.expires_at, c.client_name FROM mcp_oauth_authorizations AS a LEFT JOIN mcp_oauth_clients AS c ON c.client_id = a.client_id";

fn decode_mcp_oauth_client(row: &Row<'_>) -> rusqlite::Result<McpOAuthClient> {
    Ok(McpOAuthClient {
        client_id: row.get(0)?,
        client_name: row.get(1)?,
        redirect_uris: decode_string_list(row.get(2)?)?,
        source_key: row.get(3)?,
        created_at_ms: row.get(4)?,
        approved_at_ms: row.get(5)?,
        last_used_at_ms: row.get(6)?,
    })
}

fn decode_mcp_oauth_authorization(row: &Row<'_>) -> rusqlite::Result<McpOAuthAuthorization> {
    Ok(McpOAuthAuthorization {
        id: row.get(0)?,
        user_code: row.get(1)?,
        client_id: row.get(2)?,
        redirect_uri: row.get(3)?,
        code_challenge: row.get(4)?,
        state: row.get(5)?,
        resource: row.get(6)?,
        scopes: row.get(7)?,
        origin: row.get(8)?,
        source_key: row.get(9)?,
        status_cookie_hash: row.get(10)?,
        status: row.get(11)?,
        approved_access: row.get(12)?,
        approved_scopes: row.get(13)?,
        code_hash: row.get(14)?,
        code_expires_at_ms: row.get(15)?,
        session_id: row.get(16)?,
        created_at_ms: row.get(17)?,
        expires_at_ms: row.get(18)?,
        client_name: row.get::<_, Option<String>>(19)?.unwrap_or_default(),
    })
}

fn decode_string_list(value: String) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str(&value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

/// A source key's class: what comes before its first `:` (`direct`, `proxy`, `tunnel`,
/// `other`).
fn source_class(source_key: &str) -> &str {
    source_key.split(':').next().unwrap_or_default()
}

/// An RFC 3339 timestamp as epoch milliseconds; `None` when it does not parse.
fn parse_epoch_ms(value: &str) -> Option<i64> {
    time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
        .ok()
        .and_then(|timestamp| i64::try_from(timestamp.unix_timestamp_nanos() / 1_000_000).ok())
}

/// How many used refresh tokens a grant keeps for reuse detection, beside its current one.
const MCP_OAUTH_USED_REFRESH_TOKENS_KEPT: i64 = 32;

/// Removes what the OAuth routes no longer need: clients never approved after a day,
/// approved clients unused for 90 days (with their pending authorizations), authorizations
/// past their expiry by the kept window, and the refresh tokens of sessions that are gone.
/// Whether a pending authorization went, which the authority must announce.
fn prune_mcp_oauth_on(
    connection: &Connection,
    now_ms: i64,
    limits: McpOAuthLimits,
) -> Result<bool> {
    connection.execute(
        "DELETE FROM mcp_oauth_clients WHERE approved_at IS NULL AND created_at <= ?",
        params![now_ms - limits.unapproved_client_ttl_ms],
    )?;
    connection.execute(
        "DELETE FROM mcp_oauth_clients WHERE approved_at IS NOT NULL \
         AND COALESCE(last_used_at, approved_at) <= ?",
        params![now_ms - limits.approved_client_idle_ms],
    )?;
    let pending_gone = connection.execute(
        "DELETE FROM mcp_oauth_authorizations WHERE status = 'pending' AND client_id NOT IN \
         (SELECT client_id FROM mcp_oauth_clients)",
        [],
    )? > 0;
    connection.execute(
        "DELETE FROM mcp_oauth_authorizations WHERE expires_at <= ?",
        params![now_ms - limits.finished_authorization_ttl_ms],
    )?;
    // Every token of a grant that is revoked, expired or gone.
    connection.execute(
        "DELETE FROM mcp_oauth_refresh_tokens WHERE session_id NOT IN \
         (SELECT session_id FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ?)",
        params![crate::persistence::format_timestamp_ms(now_ms)],
    )?;
    Ok(pending_gone)
}

fn revoke_session_on(connection: &Connection, session_id: &str, revoked_at: &str) -> Result<bool> {
    Ok(connection.execute(
        "UPDATE auth_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
        params![revoked_at, session_id],
    )? == 1)
}

fn revoke_replayed_code_on(
    connection: &Connection,
    code_hash: &str,
    revoked_at: &str,
) -> Result<Option<String>> {
    let exchanged = connection
        .query_row(
            "SELECT session_id FROM mcp_oauth_authorizations \
             WHERE code_hash = ? AND status = 'exchanged'",
            [code_hash],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let Some(session_id) = exchanged else {
        return Ok(None);
    };
    revoke_session_on(connection, &session_id, revoked_at)?;
    connection.execute(
        "DELETE FROM mcp_oauth_refresh_tokens WHERE session_id = ?",
        [&session_id],
    )?;
    bump_auth_authority_revision_on(connection)?;
    Ok(Some(session_id))
}

fn rotate_refresh_token_on(
    connection: &Connection,
    rotation: &McpOAuthRefreshRotation,
    now_ms: i64,
) -> Result<McpOAuthRefreshOutcome> {
    let presented = connection
        .query_row(
            "SELECT session_id, client_id, used_at FROM mcp_oauth_refresh_tokens \
             WHERE token_hash = ?",
            [&rotation.token_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((session_id, client_id, used_at)) = presented else {
        return Ok(McpOAuthRefreshOutcome::InvalidGrant);
    };
    if used_at.is_some() {
        let revoked = revoke_session_on(connection, &session_id, &rotation.now)?;
        connection.execute(
            "DELETE FROM mcp_oauth_refresh_tokens WHERE session_id = ?",
            [&session_id],
        )?;
        bump_auth_authority_revision_on(connection)?;
        return Ok(McpOAuthRefreshOutcome::Reused {
            session_id,
            revoked,
        });
    }
    let session = connection
        .query_row(
            &(AUTH_SESSION_SELECT.to_owned() + " WHERE session_id = ?"),
            [&session_id],
            decode_auth_session,
        )
        .optional()?
        .filter(|session| {
            session.revoked_at.is_none()
                && parse_epoch_ms(&session.expires_at).is_some_and(|expiry| expiry > now_ms)
        });
    let Some(mut session) = session else {
        return Ok(McpOAuthRefreshOutcome::InvalidGrant);
    };
    if client_id != rotation.client_id
        || session.mcp_resource.as_deref() != Some(rotation.resource.as_str())
    {
        return Ok(McpOAuthRefreshOutcome::InvalidGrant);
    }
    let granted = session
        .scopes
        .as_array()
        .map(|scopes| {
            scopes
                .iter()
                .filter_map(|scope| scope.as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if let Some(requested) = &rotation.scopes
        && (requested.is_empty() || requested.iter().any(|scope| !granted.contains(scope)))
    {
        return Ok(McpOAuthRefreshOutcome::InvalidScope);
    }
    connection.execute(
        "UPDATE mcp_oauth_refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
        params![now_ms, rotation.token_hash],
    )?;
    connection.execute(
        "INSERT INTO mcp_oauth_refresh_tokens (token_hash, session_id, client_id, issued_at, \
         used_at) VALUES (?, ?, ?, ?, NULL)",
        params![rotation.new_token_hash, session_id, client_id, now_ms],
    )?;
    // Keep the current token and only the most recent used ones, which are enough to catch a
    // replay; an older used token is merely unknown (review round 2).
    connection.execute(
        "DELETE FROM mcp_oauth_refresh_tokens WHERE session_id = ?1 AND used_at IS NOT NULL \
         AND token_hash NOT IN (SELECT token_hash FROM mcp_oauth_refresh_tokens \
           WHERE session_id = ?1 AND used_at IS NOT NULL \
           ORDER BY used_at DESC, issued_at DESC, rowid DESC LIMIT ?2)",
        params![session_id, MCP_OAUTH_USED_REFRESH_TOKENS_KEPT],
    )?;
    if let Some(requested) = &rotation.scopes {
        // Narrowing keeps the grant's order, so the access token's scopes match the session.
        let narrowed = granted
            .into_iter()
            .filter(|scope| requested.contains(scope))
            .collect::<Vec<_>>();
        session.scopes = serde_json::json!(narrowed);
    }
    connection.execute(
        "UPDATE auth_sessions SET expires_at = ?, scopes = ? WHERE session_id = ?",
        params![
            rotation.new_expires_at,
            encode_json(&session.scopes)?,
            session_id
        ],
    )?;
    connection.execute(
        "UPDATE mcp_oauth_clients SET last_used_at = ? WHERE client_id = ?",
        params![now_ms, client_id],
    )?;
    session.expires_at = rotation.new_expires_at.clone();
    bump_auth_authority_revision_on(connection)?;
    Ok(McpOAuthRefreshOutcome::Rotated(Box::new(session)))
}

fn insert_auth_session_on(
    connection: &Connection,
    row: &NewAuthSession,
    mcp_resource: Option<&str>,
    renews_session_id: Option<&str>,
) -> Result<()> {
    connection.execute("INSERT INTO auth_sessions (session_id, subject, scopes, method, client_label, client_ip_address, client_user_agent, client_device_type, client_os, client_browser, issued_at, expires_at, revoked_at, reach, off_host, delivery_state, mcp_access, mcp_resource, renews_session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)", params![row.session_id,row.subject,encode_json(&row.scopes)?,row.method,row.client.label,row.client.ip_address,row.client.user_agent,row.client.device_type,row.client.os,row.client.browser,row.issued_at,row.expires_at,row.reach,row.off_host,row.delivery_state.as_str(),row.mcp_access,mcp_resource,renews_session_id])?;
    Ok(())
}

/// How many finished threads a capped shell keeps across the environment (#223).
pub const SHELL_RECENT_FINISHED: usize = 25;
/// How many of each project's newest non-panel finished threads a capped shell keeps.
pub const SHELL_RECENT_PER_PROJECT: usize = 3;

/// The threads one project left out of a capped shell: its non-panel threads
/// (`chats_in: None`), or its chat panels in one checkout (`Some(worktree_path)`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShellOlderCount {
    pub project_id: String,
    pub chats_in: Option<Option<String>>,
    pub count: usize,
}

/// Which left-out threads an older-threads page lists.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OlderThreadsScope {
    /// A project's non-panel threads.
    Project(String),
    /// A project's chat panels in one checkout (`None`: the main checkout).
    Checkout(String, Option<String>),
    /// Every thread with a session, panels included, as the Agents rows list them.
    Agents,
    /// Every unarchived thread; only with a query.
    Search,
}

/// The newest-first key of a capped shell and of older pages: the last user message, or the
/// last update of a thread that has none.
pub(crate) fn shell_recency_key(thread: &ProjectionThread) -> &str {
    thread
        .latest_user_message_at
        .as_deref()
        .unwrap_or(&thread.updated_at)
}

fn newest_shell_thread_first(
    left: &ProjectionThread,
    right: &ProjectionThread,
) -> std::cmp::Ordering {
    (shell_recency_key(right), right.thread_id.as_str())
        .cmp(&(shell_recency_key(left), left.thread_id.as_str()))
}

/// Every thread of the live shell: undeleted, unarchived, with a project row.
fn live_shell_threads(connection: &Connection) -> Result<Vec<ProjectionThread>> {
    collect(
        connection,
        &format!(
            "{THREAD_SELECT} WHERE deleted_at IS NULL AND archived_at IS NULL \
             AND project_id IN (SELECT project_id FROM projection_projects) \
             ORDER BY thread_id ASC"
        ),
        [],
        decode_thread,
    )
}

/// Threads live by rows beside their own: a starting or running session, a running latest
/// turn, or a queued message.
fn shell_live_thread_ids(connection: &Connection) -> Result<HashSet<String>> {
    let mut live = HashSet::new();
    for sql in [
        "SELECT thread_id FROM projection_thread_sessions WHERE status IN ('starting', 'running')",
        "SELECT threads.thread_id FROM projection_threads AS threads \
         JOIN projection_turns AS turns ON turns.thread_id = threads.thread_id \
         AND turns.turn_id = threads.latest_turn_id WHERE turns.state = 'running'",
        "SELECT DISTINCT thread_id FROM projection_thread_messages WHERE delivery_state = 'queued'",
    ] {
        let mut statement = connection.prepare(sql)?;
        for thread_id in statement.query_map([], |row| row.get::<_, String>(0))? {
            live.insert(thread_id?);
        }
    }
    Ok(live)
}

/// The ids a capped shell keeps (#223): live threads, card-backing ones (`default`, and
/// `workspace` with a worktree), `forced` ones, then of the rest the newest
/// [`SHELL_RECENT_FINISHED`] plus the newest [`SHELL_RECENT_PER_PROJECT`] non-panel threads of
/// each project.
fn shell_kept_ids(
    threads: &[ProjectionThread],
    live: &HashSet<String>,
    forced: &HashSet<String>,
) -> HashSet<String> {
    let mut kept = HashSet::new();
    let mut rest = Vec::new();
    for thread in threads {
        let card = thread.kind == "default"
            || (thread.kind == "workspace" && thread.worktree_path.is_some());
        let live_row = thread.pending_approval_count > 0
            || thread.pending_user_input_count > 0
            || thread.unresolved_delivery_state.is_some()
            || thread.compaction.is_some();
        if card || live_row || live.contains(&thread.thread_id) {
            kept.insert(thread.thread_id.clone());
        } else {
            // A forced thread keeps its place in the ranking below: taken out of it, the
            // threads a stream already holds would hand their recent slots to older ones, and
            // every re-read would widen the cap.
            if forced.contains(&thread.thread_id) {
                kept.insert(thread.thread_id.clone());
            }
            rest.push(thread);
        }
    }
    rest.sort_by(|left, right| newest_shell_thread_first(left, right));
    let mut per_project = HashMap::<&str, usize>::new();
    for (index, thread) in rest.into_iter().enumerate() {
        let project_slot = thread.kind != "panel" && {
            let seen = per_project.entry(&thread.project_id).or_default();
            *seen += 1;
            *seen <= SHELL_RECENT_PER_PROJECT
        };
        if index < SHELL_RECENT_FINISHED || project_slot {
            kept.insert(thread.thread_id.clone());
        }
    }
    kept
}

/// Reads, for each of `rows.threads`, its session, the messages tied for its newest `user` and
/// `assistant` message, its latest turn and, while that turn runs, the `tool` activities tied
/// for its newest.
fn read_shell_thread_rows(connection: &Connection, rows: &mut ShellSnapshotRows) -> Result<()> {
    let mut session =
        connection.prepare(&format!("{THREAD_SESSION_SELECT} WHERE thread_id = ?"))?;
    let mut newest_messages = connection.prepare(&format!(
        "{MESSAGE_SELECT} WHERE thread_id = ?1 AND role = ?2 AND created_at = \
         (SELECT created_at FROM projection_thread_messages WHERE thread_id = ?1 \
          AND role = ?2 ORDER BY created_at DESC LIMIT 1){MESSAGE_LIST_ORDER}"
    ))?;
    // (thread_id, turn_id) is unique, so this is at most one row.
    let mut latest_turn = connection.prepare(&format!(
        "{TURN_SELECT} WHERE thread_id = ? AND turn_id = ?"
    ))?;
    let mut newest_tools = connection.prepare(&format!(
        "{ACTIVITY_SELECT} WHERE thread_id = ?1 AND turn_id = ?2 AND tone = 'tool' \
         AND created_at = (SELECT created_at FROM projection_thread_activities \
          WHERE thread_id = ?1 AND turn_id = ?2 AND tone = 'tool' \
          ORDER BY created_at DESC LIMIT 1){ACTIVITY_LIST_ORDER}"
    ))?;
    for thread in &rows.threads {
        rows.sessions.extend(
            session
                .query_row([&thread.thread_id], decode_thread_session)
                .optional()?,
        );
        for role in ["user", "assistant"] {
            for message in
                newest_messages.query_map(params![thread.thread_id, role], decode_message)?
            {
                rows.preview_messages.push(message?);
            }
        }
        let Some(turn_id) = &thread.latest_turn_id else {
            continue;
        };
        let Some(turn) = latest_turn
            .query_row(params![thread.thread_id, turn_id], decode_turn)
            .optional()?
        else {
            continue;
        };
        if turn.state == "running" {
            for activity in
                newest_tools.query_map(params![thread.thread_id, turn_id], decode_activity)?
            {
                rows.preview_activities.push(activity?);
            }
        }
        rows.latest_turns.push(turn);
    }
    Ok(())
}

fn collect<T, P>(
    connection: &rusqlite::Connection,
    sql: &str,
    params: P,
    decode: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>>
where
    P: rusqlite::Params,
{
    let mut statement = connection.prepare(sql)?;
    Ok(statement
        .query_map(params, decode)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
fn insert_auth_pairing_link_on(connection: &Connection, row: &AuthPairingLink) -> Result<()> {
    // The column is named only for a named link, so an unnamed relay's insert also works on a
    // store from before migration 70 (#280).
    let named_id = row.mcp_named_client.as_ref().map(|named| named.id.as_str());
    let (named_column, named_value) = if named_id.is_some() {
        (", mcp_named_client_id", ", ?")
    } else {
        ("", "")
    };
    let mut statement = connection.prepare(&format!(
        "INSERT INTO auth_pairing_links (
            id, credential, method, scopes, subject, label, proof_key_thumbprint,
            created_at, expires_at, consumed_at, revoked_at, reach, off_host, mcp_access{named_column}
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?{named_value})"
    ))?;
    let scopes = encode_json(&row.scopes)?;
    let mut values: Vec<&dyn rusqlite::ToSql> = vec![
        &row.id,
        &row.credential,
        &row.method,
        &scopes,
        &row.subject,
        &row.label,
        &row.proof_key_thumbprint,
        &row.created_at,
        &row.expires_at,
        &row.reach,
        &row.off_host,
        &row.mcp_access,
    ];
    if let Some(named_id) = &named_id {
        values.push(named_id);
    }
    statement.execute(values.as_slice())?;
    Ok(())
}
fn revoke_auth_session_and_identity_on(
    connection: &Connection,
    current_session_id: Option<&str>,
    session_id: &str,
    revoked_at: &str,
) -> Result<RevokeClientOutcome> {
    let named: Option<String> = if !table_has_named_clients(connection)? {
        None
    } else if session_id.starts_with(NAMED_CLIENT_ID_PREFIX) {
        Some(session_id.to_owned())
    } else {
        connection
            .query_row(
                "SELECT mcp_named_client_id FROM auth_sessions WHERE session_id = ?",
                [session_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten()
    };
    let mut revoked = RevokedAccess::default();
    match &named {
        Some(client_id) => {
            if let Some(current) = current_session_id {
                let is_self = current == client_id
                    || connection
                        .query_row(
                            "SELECT 1 FROM auth_sessions WHERE session_id = ? AND mcp_named_client_id = ?",
                            params![current, client_id],
                            |_| Ok(()),
                        )
                        .optional()?
                        .is_some();
                if is_self {
                    return Ok(RevokeClientOutcome::SelfRevokeNotAllowed);
                }
            }
            revoke_mcp_named_client_on(connection, client_id, revoked_at, &mut revoked)?;
        }
        None => {
            let Some((target_id, target_revoked_at, target_delivery_state, target_renews_id)) =
                connection
                    .query_row(
                        "SELECT session_id, revoked_at, delivery_state, renews_session_id
                           FROM auth_sessions
                          WHERE session_id = ?",
                        [session_id],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, Option<String>>(1)?,
                                row.get::<_, AuthSessionDeliveryState>(2)?,
                                row.get::<_, Option<String>>(3)?,
                            ))
                        },
                    )
                    .optional()?
            else {
                return Ok(RevokeClientOutcome::Done(revoked));
            };

            let resolved: Option<(String, bool)> = if target_revoked_at.is_none() {
                let is_hidden = target_delivery_state == AuthSessionDeliveryState::PendingPairing
                    && target_renews_id.is_some();
                Some((target_id, is_hidden))
            } else {
                let mut cursor = target_id;
                let mut visited = HashSet::from([cursor.clone()]);
                let mut live_successor = None;
                loop {
                    let next: Option<(String, Option<String>)> = connection
                        .query_row(
                            "SELECT session_id, revoked_at
                               FROM auth_sessions
                              WHERE renews_session_id = ?
                                AND delivery_state = ?
                              ORDER BY issued_at DESC, session_id DESC
                              LIMIT 1",
                            params![cursor, AuthSessionDeliveryState::Active.as_str()],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .optional()?;
                    let Some((next_id, next_revoked_at)) = next else {
                        break;
                    };
                    if !visited.insert(next_id.clone()) {
                        break;
                    }
                    if next_revoked_at.is_none() {
                        live_successor = Some((next_id, false));
                        break;
                    }
                    cursor = next_id;
                }
                live_successor
            };

            if let Some((live_id, is_hidden)) = resolved {
                if current_session_id == Some(live_id.as_str()) {
                    return Ok(RevokeClientOutcome::SelfRevokeNotAllowed);
                }
                if let Some(revoked_id) = connection
                    .query_row(
                        "UPDATE auth_sessions SET revoked_at = ?
                         WHERE session_id = ? AND revoked_at IS NULL
                         RETURNING session_id",
                        params![revoked_at, live_id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                {
                    if is_hidden {
                        revoked.hidden_sessions.push(revoked_id.clone());
                    } else {
                        revoked.sessions.push(revoked_id.clone());
                    }
                    let mut pending_stmt = connection.prepare_cached(
                        "UPDATE auth_sessions SET revoked_at = ?
                         WHERE renews_session_id = ?
                           AND delivery_state = ?
                           AND revoked_at IS NULL
                         RETURNING session_id",
                    )?;
                    revoked.hidden_sessions.extend(
                        pending_stmt
                            .query_map(
                                params![
                                    revoked_at,
                                    revoked_id,
                                    AuthSessionDeliveryState::PendingPairing.as_str()
                                ],
                                |row| row.get::<_, String>(0),
                            )?
                            .collect::<rusqlite::Result<Vec<String>>>()?,
                    );
                }
            }
        }
    }
    Ok(RevokeClientOutcome::Done(revoked))
}

/// Ends named client `client_id` (#280) on `connection`: its row, every pairing link carrying
/// it, consumed or not, so neither an exchange nor a fenced insert succeeds, and every live
/// session of it. Adds what it revoked to `revoked`.
fn revoke_mcp_named_client_on(
    connection: &Connection,
    client_id: &str,
    revoked_at: &str,
    revoked: &mut RevokedAccess,
) -> Result<()> {
    let ended = connection.execute(
        "UPDATE mcp_named_clients SET revoked_at = ?1 WHERE client_id = ?2 AND revoked_at IS NULL",
        params![revoked_at, client_id],
    )?;
    if ended > 0 {
        revoked.named_clients.push(client_id.to_owned());
    }
    let mut links = connection.prepare_cached(
        "UPDATE auth_pairing_links SET revoked_at = ?1 \
         WHERE mcp_named_client_id = ?2 AND revoked_at IS NULL RETURNING id",
    )?;
    revoked.pairings.extend(
        links
            .query_map(params![revoked_at, client_id], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?,
    );
    let mut sessions = connection.prepare_cached(
        "UPDATE auth_sessions SET revoked_at = ?1 \
         WHERE mcp_named_client_id = ?2 AND revoked_at IS NULL RETURNING session_id",
    )?;
    revoked.sessions.extend(
        sessions
            .query_map(params![revoked_at, client_id], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?,
    );
    Ok(())
}
fn auth_authority_revision_on(connection: &Connection) -> Result<u64> {
    let revision = connection.query_row(
        "SELECT revision FROM auth_authority_state WHERE singleton = 1",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    u64::try_from(revision)
        .map_err(|_| PersistenceError::Corrupt("auth authority revision is negative".to_owned()))
}
fn bump_auth_authority_revision_on(connection: &Connection) -> Result<()> {
    let changed = connection.execute(
        "UPDATE auth_authority_state SET revision = revision + 1
         WHERE singleton = 1 AND revision < 9223372036854775807",
        [],
    )?;
    if changed == 1 {
        Ok(())
    } else {
        Err(PersistenceError::Corrupt(
            "auth authority revision is unavailable or exhausted".to_owned(),
        ))
    }
}
fn ensure_auth_pairing_offer_capacity_on(
    connection: &Connection,
    principal_id: &str,
) -> Result<()> {
    let principal_count = connection.query_row(
        "SELECT COUNT(*) FROM auth_pairing_offer_idempotency WHERE principal_id = ?",
        [principal_id],
        |row| row.get::<_, i64>(0),
    )?;
    if principal_count
        >= i64::try_from(MAX_ACTIVE_PAIRING_OFFERS_PER_PRINCIPAL)
            .expect("pairing offer principal quota fits i64")
    {
        return Err(PersistenceError::PairingOfferPrincipalCapacityExceeded);
    }
    let global_count = connection.query_row(
        "SELECT COUNT(*) FROM auth_pairing_offer_idempotency",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    if global_count
        >= i64::try_from(MAX_ACTIVE_PAIRING_OFFERS).expect("pairing offer global quota fits i64")
    {
        return Err(PersistenceError::PairingOfferGlobalCapacityExceeded);
    }
    Ok(())
}
fn encode_json(value: &Value) -> Result<String> {
    serde_json::to_string(value).map_err(|error| {
        PersistenceError::Corrupt(format!("could not encode JSON for SQLite TEXT: {error}"))
    })
}
fn optional_json(value: &Option<Value>) -> Result<Option<String>> {
    value.as_ref().map(encode_json).transpose()
}
fn decode_json(value: String, _column: &str) -> rusqlite::Result<Value> {
    serde_json::from_str(&value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}
fn decode_optional_json(value: Option<String>, column: &str) -> rusqlite::Result<Option<Value>> {
    value.map(|value| decode_json(value, column)).transpose()
}

/// What `changes_since` asks [`Repositories::read_change_feed`] for.
#[derive(Clone, Debug)]
pub struct ChangeFeedQuery {
    pub after_sequence: i64,
    pub after_activity: i64,
    pub thread_id: Option<String>,
    pub scan_limit: usize,
    /// The most payload bytes of transition-type events the read parses.
    pub parse_budget: usize,
    pub activity_limit: usize,
}

/// One event that may be a `changes_since` transition: ids, enums and timestamps only.
#[derive(Clone, Debug, Default)]
pub struct TransitionRow {
    pub sequence: i64,
    pub event_type: String,
    pub thread_id: String,
    pub occurred_at: String,
    /// `thread.created`: the thread's kind (`panel` for a chat panel).
    pub thread_kind: Option<String>,
    /// `thread.session-set`: the session's status and active turn, and those of the thread's
    /// session update before it.
    pub status: Option<String>,
    pub turn_id: Option<String>,
    pub previous_status: Option<String>,
    pub previous_turn_id: Option<String>,
    /// `thread.activity-appended`: the approval or input activity's kind and request id.
    pub activity_kind: Option<String>,
    pub request_id: Option<String>,
    /// The event's `metadata.actor` as JSON (slice X1), when an outside agent planned it.
    pub actor_json: Option<String>,
    /// `thread.created`: why the outside agent that created it did (#271), as it gave it.
    pub purpose: Option<String>,
}

/// One `mcp_activity` row (slice X1): ids, an outcome tag and a target of ids and counts.
#[derive(Clone, Debug)]
pub struct ActivityChangeRow {
    pub activity_id: i64,
    pub occurred_at: String,
    pub session_id: String,
    pub label: Option<String>,
    pub tool: String,
    pub thread_id: Option<String>,
    pub outcome: String,
    pub target_json: String,
    /// The named client (#280) the session was a run of.
    pub named_client_id: Option<String>,
}

/// One snapshot of both logs after a `changes_since` cursor.
#[derive(Clone, Debug)]
pub struct ChangeFeedRead {
    /// The scanned events that may be transitions, in sequence order.
    pub transitions: Vec<TransitionRow>,
    /// How many events were scanned, and the last one's sequence (the cursor's when none).
    pub scanned: usize,
    pub scanned_to: i64,
    /// More events follow the window: it reached `scan_limit`, or the parse budget cut it.
    pub more_events: bool,
    /// Activity rows after the cursor, in id order.
    pub activity: Vec<ActivityChangeRow>,
    /// The oldest activity row kept, if any.
    pub oldest_activity: Option<i64>,
    /// [`Repositories::change_feed_heads`] in the same snapshot.
    pub event_head: i64,
    pub activity_head: i64,
}

/// The events `changes_since` maps, and the approval and input activities among
/// `thread.activity-appended` (including confirmed stale settlement failures so change-feed and
/// webhook consumers see stale approvals/questions close as expired, while excluding retryable
/// failures).
fn transition_filter_sql() -> String {
    let stale_clauses = STALE_PENDING_REQUEST_FAILURE_PHRASES
        .iter()
        .map(|phrase| {
            format!(
                "lower(COALESCE(json_extract(e.payload_json, '$.activity.payload.detail'), '')) LIKE '%{phrase}%'"
            )
        })
        .collect::<Vec<_>>()
        .join(" OR ");
    format!(
        "e.aggregate_kind = 'thread' AND (\
            e.event_type IN ('thread.created', 'thread.archived', 'thread.turn-start-requested', 'thread.session-set') \
            OR (e.event_type = 'thread.activity-appended' AND (\
                json_extract(e.payload_json, '$.activity.kind') IN ('approval.requested', 'approval.resolved', 'approval.expired', 'user-input.requested', 'user-input.resolved', 'user-input.expired') \
                OR (json_extract(e.payload_json, '$.activity.kind') IN ('provider.approval.respond.failed', 'provider.user-input.respond.failed') AND ({stale_clauses}))\
            ))\
        )"
    )
}

/// The transition fields, extracted in SQL. A session update also reads the status and turn
/// of the thread's session update before it, through the stream's index.
const TRANSITION_COLUMNS: &str = "e.sequence, e.event_type, e.stream_id, e.occurred_at, \
    CASE WHEN e.event_type = 'thread.created' THEN json_extract(e.payload_json, '$.kind') END, \
    CASE WHEN e.event_type = 'thread.session-set' THEN json_extract(e.payload_json, '$.session.status') END, \
    CASE WHEN e.event_type = 'thread.session-set' THEN json_extract(e.payload_json, '$.session.activeTurnId') END, \
    CASE WHEN e.event_type = 'thread.session-set' THEN (SELECT json_array(json_extract(p.payload_json, '$.session.status'), json_extract(p.payload_json, '$.session.activeTurnId')) FROM orchestration_events AS p WHERE p.aggregate_kind = 'thread' AND p.stream_id = e.stream_id AND p.sequence < e.sequence AND p.event_type = 'thread.session-set' ORDER BY p.sequence DESC LIMIT 1) END, \
    CASE WHEN e.event_type = 'thread.activity-appended' THEN json_extract(e.payload_json, '$.activity.kind') END, \
    CASE WHEN e.event_type = 'thread.activity-appended' THEN COALESCE(NULLIF(json_extract(e.payload_json, '$.activity.payload.requestId'), ''), json_extract(e.metadata_json, '$.requestId')) END, \
    json_extract(e.metadata_json, '$.actor'), \
    CASE WHEN e.event_type = 'thread.created' THEN json_extract(e.payload_json, '$.purpose') END";

/// The bytes of payload the transition read may parse for event `o`: a transition type's whole
/// payload (an approval's kind is inside it), plus, for a session update, the payload of the
/// thread's previous session update its mapping reads (a provider error there is uncapped);
/// nothing for any other event. Sizes come from `octet_length`, through the stream index.
const PARSE_COST: &str = "CASE WHEN o.aggregate_kind = 'thread' AND o.event_type IN ('thread.created', 'thread.archived', 'thread.turn-start-requested', 'thread.session-set', 'thread.activity-appended') THEN octet_length(o.payload_json) ELSE 0 END \
    + CASE WHEN o.aggregate_kind = 'thread' AND o.event_type = 'thread.session-set' THEN COALESCE((SELECT octet_length(p.payload_json) FROM orchestration_events AS p WHERE p.aggregate_kind = 'thread' AND p.stream_id = o.stream_id AND p.sequence < o.sequence AND p.event_type = 'thread.session-set' ORDER BY p.sequence DESC LIMIT 1), 0) ELSE 0 END";

fn change_feed_heads(connection: &Connection) -> Result<(i64, i64)> {
    Ok(connection.query_row(
        "SELECT (SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events), \
           MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'mcp_activity'), 0), \
               COALESCE((SELECT MAX(activity_id) FROM mcp_activity), 0))",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

/// The window query: `?1` the cursor's sequence, `?2` the scan limit, `?3` the parse budget,
/// `?4` the thread (a thread's window is read through its stream index).
fn change_window_sql(thread: bool) -> String {
    let stream = if thread {
        "o.aggregate_kind = 'thread' AND o.stream_id = ?4 AND"
    } else {
        "?4 IS NULL AND"
    };
    format!(
        "SELECT COUNT(*), COALESCE(SUM(kept), 0), MAX(CASE WHEN kept THEN sequence END) FROM ( \
           SELECT sequence, (n = 1 OR spent <= ?3) AS kept FROM ( \
             SELECT sequence, ROW_NUMBER() OVER w AS n, SUM(cost) OVER w AS spent FROM ( \
               SELECT o.sequence AS sequence, {PARSE_COST} AS cost FROM orchestration_events AS o \
               WHERE {stream} o.sequence > ?1 ORDER BY o.sequence LIMIT ?2) \
             WINDOW w AS (ORDER BY sequence ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)))"
    )
}

/// The transitions of the window: `?1` the cursor's sequence, `?2` the window's last, `?3`
/// the thread (read through its stream index, not the whole range).
fn transitions_sql(thread: bool) -> String {
    let stream = if thread {
        "e.stream_id = ?3 AND"
    } else {
        "?3 IS NULL AND"
    };
    let transition_filter = transition_filter_sql();
    format!(
        "SELECT {TRANSITION_COLUMNS} FROM orchestration_events AS e \
         WHERE {stream} e.sequence > ?1 AND e.sequence <= ?2 AND {transition_filter} \
         ORDER BY e.sequence"
    )
}

fn read_change_feed(connection: &Connection, query: &ChangeFeedQuery) -> Result<ChangeFeedRead> {
    let (event_head, activity_head) = change_feed_heads(connection)?;
    let scan_limit = i64::try_from(query.scan_limit).unwrap_or(i64::MAX);
    let thread = query.thread_id.as_deref();
    let parse_budget = i64::try_from(query.parse_budget).unwrap_or(i64::MAX);
    // The scanned window: at most `scan_limit` events after the cursor (a thread's through its
    // stream index), cut before the event whose payloads to parse (its own, and the previous
    // session update a session update consults) would bring the bytes past `parse_budget`.
    // `octet_length` reads a payload's size from the record header, never its text. The first
    // event is always kept, and charged, so a call progresses.
    let (total, scanned, scanned_to): (i64, i64, Option<i64>) = connection.query_row(
        &change_window_sql(thread.is_some()),
        params![query.after_sequence, scan_limit, parse_budget, thread],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let scanned_to = scanned_to.unwrap_or(query.after_sequence);
    let transitions = {
        let mut statement = connection.prepare_cached(&transitions_sql(thread.is_some()))?;
        statement
            .query_map(
                params![query.after_sequence, scanned_to, thread],
                decode_transition,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let activity_limit = i64::try_from(query.activity_limit).unwrap_or(i64::MAX);
    let activity = {
        let mut statement = connection.prepare_cached(
            "SELECT a.activity_id, a.occurred_at, a.session_id, a.label, a.tool, a.thread_id, a.outcome, a.target_json, s.mcp_named_client_id \
             FROM mcp_activity AS a LEFT JOIN auth_sessions AS s ON s.session_id = a.session_id \
             WHERE a.activity_id > ?1 AND (?2 IS NULL OR a.thread_id = ?2) \
             AND a.tool NOT IN ('agent_message_send', 'agent_message_reply', 'agent_message_delivery') \
             ORDER BY a.activity_id LIMIT ?3",
        )?;
        statement
            .query_map(
                params![query.after_activity, thread, activity_limit],
                |row| {
                    Ok(ActivityChangeRow {
                        activity_id: row.get(0)?,
                        occurred_at: row.get(1)?,
                        session_id: row.get(2)?,
                        label: row.get(3)?,
                        tool: row.get(4)?,
                        thread_id: row.get(5)?,
                        outcome: row.get(6)?,
                        target_json: row.get(7)?,
                        named_client_id: row.get(8)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let oldest_activity =
        connection.query_row("SELECT MIN(activity_id) FROM mcp_activity", [], |row| {
            row.get(0)
        })?;
    Ok(ChangeFeedRead {
        transitions,
        scanned: usize::try_from(scanned).unwrap_or(0),
        more_events: total >= scan_limit || scanned < total,
        scanned_to,
        activity,
        oldest_activity,
        event_head,
        activity_head,
    })
}

/// A column as text, or `None` for null or any other type: a hand-edited payload never fails
/// the read.
fn text_column(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<String>> {
    Ok(match row.get_ref(index)? {
        rusqlite::types::ValueRef::Text(text) => std::str::from_utf8(text).ok().map(str::to_owned),
        _ => None,
    })
}

fn decode_transition(row: &Row<'_>) -> rusqlite::Result<TransitionRow> {
    let previous: Option<Vec<Option<String>>> = text_column(row, 7)?
        .and_then(|previous| serde_json::from_str::<Vec<Value>>(&previous).ok())
        .map(|previous| {
            previous
                .into_iter()
                .map(|value| value.as_str().map(str::to_owned))
                .collect()
        });
    let previous_field = |index: usize| {
        previous
            .as_ref()
            .and_then(|previous| previous.get(index).cloned().flatten())
    };
    Ok(TransitionRow {
        sequence: row.get(0)?,
        event_type: row.get(1)?,
        thread_id: row.get(2)?,
        occurred_at: row.get(3)?,
        thread_kind: text_column(row, 4)?,
        status: text_column(row, 5)?,
        turn_id: text_column(row, 6)?,
        previous_status: previous_field(0),
        previous_turn_id: previous_field(1),
        activity_kind: text_column(row, 8)?,
        request_id: text_column(row, 9)?,
        actor_json: text_column(row, 10)?,
        purpose: text_column(row, 11)?,
    })
}

fn infer_actor_kind(event: &NewOrchestrationEvent) -> &'static str {
    if let Some(actor) = event.metadata.get("actor") {
        return if actor.get("kind").and_then(Value::as_str) == Some("hosted-agent") {
            "hosted-agent"
        } else {
            "mcp-client"
        };
    }
    match event.command_id.as_deref() {
        Some(command_id) if command_id.starts_with("provider:") => "provider",
        Some(command_id) if command_id.starts_with("server:") => "server",
        Some(_) => "client",
        None if event.metadata.get("providerTurnId").is_some()
            || event.metadata.get("providerItemId").is_some()
            || event.metadata.get("adapterKey").is_some() =>
        {
            "provider"
        }
        None => "server",
    }
}

fn decode_event(row: &Row<'_>) -> rusqlite::Result<OrchestrationEvent> {
    Ok(OrchestrationEvent {
        sequence: row.get(0)?,
        event: NewOrchestrationEvent {
            event_id: row.get(1)?,
            event_type: row.get(2)?,
            aggregate_kind: row.get(3)?,
            aggregate_id: row.get(4)?,
            occurred_at: row.get(5)?,
            command_id: row.get(6)?,
            causation_event_id: row.get(7)?,
            correlation_id: row.get(8)?,
            payload: decode_json(row.get(9)?, "payload_json")?,
            metadata: decode_json(row.get(10)?, "metadata_json")?,
        },
    })
}
fn decode_command_receipt(row: &Row<'_>) -> rusqlite::Result<CommandReceipt> {
    Ok(CommandReceipt {
        command_id: row.get(0)?,
        aggregate_kind: row.get(1)?,
        aggregate_id: row.get(2)?,
        accepted_at: row.get(3)?,
        result_sequence: row.get(4)?,
        status: row.get(5)?,
        error: row.get(6)?,
        payload_digest: row.get(7)?,
    })
}
fn decode_worktree_removal_receipt(row: &Row<'_>) -> rusqlite::Result<WorktreeRemovalReceipt> {
    Ok(WorktreeRemovalReceipt {
        owner_thread_id: row.get(0)?,
        project_cwd: row.get(1)?,
        worktree_path: row.get(2)?,
        identity_nonce: row.get(3)?,
        state: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}
fn decode_checkpoint_diff_blob(row: &Row<'_>) -> rusqlite::Result<CheckpointDiffBlob> {
    Ok(CheckpointDiffBlob {
        thread_id: row.get(0)?,
        from_turn_count: row.get(1)?,
        to_turn_count: row.get(2)?,
        diff: row.get(3)?,
        created_at: row.get(4)?,
    })
}
fn decode_provider_runtime(row: &Row<'_>) -> rusqlite::Result<ProviderSessionRuntime> {
    Ok(ProviderSessionRuntime {
        thread_id: row.get(0)?,
        provider_name: row.get(1)?,
        provider_instance_id: row.get(2)?,
        adapter_key: row.get(3)?,
        runtime_mode: row.get(4)?,
        status: row.get(5)?,
        last_seen_at: row.get(6)?,
        resume_cursor: decode_optional_json(row.get(7)?, "resume_cursor_json")?,
        runtime_payload: decode_optional_json(row.get(8)?, "runtime_payload_json")?,
    })
}
fn decode_project(row: &Row<'_>) -> rusqlite::Result<ProjectionProject> {
    Ok(ProjectionProject {
        project_id: row.get(0)?,
        title: row.get(1)?,
        workspace_root: row.get(2)?,
        default_model_selection: decode_optional_json(row.get(3)?, "default_model_selection_json")?,
        scripts: decode_json(row.get(4)?, "scripts_json")?,
        worktree_discovery: decode_json(row.get(5)?, "worktree_discovery_json")?,
        worktree_repository_key: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        deleted_at: row.get(9)?,
        repository_identity: decode_optional_json(row.get(10)?, "repository_identity_json")?,
        code_review_prompt: row.get(11)?,
    })
}
fn decode_thread(row: &Row<'_>) -> rusqlite::Result<ProjectionThread> {
    Ok(ProjectionThread {
        thread_id: row.get(0)?,
        project_id: row.get(1)?,
        title: row.get(2)?,
        kind: row.get(3)?,
        model_selection: decode_json(row.get(4)?, "model_selection_json")?,
        runtime_mode: row.get(5)?,
        interaction_mode: row.get(6)?,
        branch: row.get(7)?,
        worktree_path: row.get(8)?,
        latest_turn_id: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        archived_at: row.get(12)?,
        latest_user_message_at: row.get(13)?,
        pending_approval_count: row.get(14)?,
        pending_user_input_count: row.get(15)?,
        has_actionable_proposed_plan: row.get(16)?,
        unresolved_delivery_state: row.get(17)?,
        unresolved_delivery_detail: row.get(18)?,
        deleted_at: row.get(19)?,
        host_thread_id: row.get(20)?,
        compaction: decode_optional_json(row.get(21)?, "compaction_json")?,
        last_activity_at: row.get(22)?,
        requester: decode_optional_json(row.get(23)?, "requester_json")?,
        side_chat: row.get(24)?,
        code_review: row.get(25)?,
    })
}
fn decode_message(row: &Row<'_>) -> rusqlite::Result<ProjectionThreadMessage> {
    Ok(ProjectionThreadMessage {
        message_id: row.get(0)?,
        thread_id: row.get(1)?,
        turn_id: row.get(2)?,
        role: row.get(3)?,
        text: row.get(4)?,
        attachments: decode_optional_json(row.get(5)?, "attachments_json")?,
        is_streaming: row.get::<_, i64>(6)? == 1,
        delivery_state: row.get(7)?,
        delivery_provider: row.get(8)?,
        delivery_provider_instance_id: row.get(15)?,
        delivery_detail: row.get(9)?,
        delivery_reason: row.get(14)?,
        delivery_mode: row.get(12)?,
        delivery_held: row.get(13)?,
        resend_of_message_id: row.get(16)?,
        actor: decode_optional_json(row.get(17)?, "actor_json")?,
        source_thread_id: row.get(18)?,
        person_send: decode_optional_json(row.get(19)?, "person_send_json")?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

/// The caller owns the transaction that also appends and projects the hold events.
pub(crate) fn hold_queued_provider_turns(
    connection: &Connection,
    thread_id: &str,
    updated_at: &str,
) -> Result<Vec<String>> {
    let command_ids = collect(
        connection,
        "SELECT command_id FROM provider_turn_outbox WHERE thread_id = ? AND (state = 'queued' OR (mode = 'steer' AND state IN ('pending', 'sending'))) ORDER BY created_at, command_id",
        [thread_id],
        |row| row.get(0),
    )?;
    connection.execute("UPDATE provider_turn_outbox SET held = 1, updated_at = ? WHERE thread_id = ? AND (state = 'queued' OR (mode = 'steer' AND state IN ('pending', 'sending')))", params![updated_at, thread_id])?;
    Ok(command_ids)
}

pub(crate) fn requeue_provider_turn_on(
    connection: &Connection,
    command_id: &str,
    expected_attempt: i64,
    updated_at: &str,
) -> Result<Option<ProviderTurnDelivery>> {
    connection.query_row(
        "UPDATE provider_turn_outbox SET state = 'queued', mode = 'start', attempts = 0, last_error = NULL, updated_at = ? WHERE command_id = ? AND mode = 'steer' AND state IN ('pending', 'sending') AND attempts = ? RETURNING command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held",
        params![updated_at, command_id, expected_attempt], decode_provider_turn_delivery,
    ).optional().map_err(Into::into)
}

pub(crate) fn provider_turn_steer_target_on(
    connection: &Connection,
    thread_id: &str,
    message_id: &str,
) -> Result<Option<String>> {
    // The accepted steer event owns the target; never retarget a later running turn.
    Ok(connection
        .query_row(
            "SELECT json_extract(payload_json, '$.turnId') FROM orchestration_events
         WHERE stream_id = ? AND event_type = 'thread.turn-steer-requested'
           AND json_extract(payload_json, '$.messageId') = ? ORDER BY sequence DESC LIMIT 1",
            params![thread_id, message_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|id| !id.trim().is_empty()))
}

pub(crate) fn queued_provider_turn_head_on(
    connection: &Connection,
    thread_id: &str,
) -> Result<Option<ProviderTurnDelivery>> {
    connection
        .query_row(
            &(PROVIDER_TURN_DELIVERY_SELECT.to_owned()
                + " WHERE command_id = (
            SELECT queued.command_id FROM provider_turn_outbox AS queued
            JOIN orchestration_command_receipts AS receipt ON receipt.command_id = queued.command_id
            WHERE queued.thread_id = ? AND queued.state = 'queued'
            ORDER BY receipt.result_sequence, queued.created_at, queued.command_id LIMIT 1
        )"),
            [thread_id],
            decode_provider_turn_delivery,
        )
        .optional()
        .map_err(Into::into)
}

/// The request ids of `thread_expr`'s questions that still wait for an answer: those whose
/// newest record is the ask itself, or a refused answer the provider did not call stale.
/// One rule for the queue head and the thread's pending-question count, so a question holds
/// the queue exactly while the left panel says the agent awaits input.
pub(crate) fn pending_approval_is_open_on(
    connection: &Connection,
    thread_id: &str,
    request_id: &str,
) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM projection_pending_approvals WHERE thread_id = ?1 AND request_id = ?2 AND status = 'pending')",
        params![thread_id, request_id],
        |row| row.get(0),
    )
}

pub(crate) fn user_input_request_is_open_on(
    connection: &Connection,
    thread_id: &str,
    request_id: &str,
) -> rusqlite::Result<bool> {
    let open = open_user_input_requests_sql("?1");
    connection.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM ({open}) WHERE request_id = ?2)"),
        params![thread_id, request_id],
        |row| row.get(0),
    )
}

fn stale_pending_request_failure_sql() -> String {
    STALE_PENDING_REQUEST_FAILURE_PHRASES
        .iter()
        .map(|phrase| {
            format!("lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%{phrase}%'")
        })
        .collect::<Vec<_>>()
        .join("\n               OR ")
}

/// True when `request_id` has already been settled on `thread_id` (resolved, expired, or
/// closed by a stale provider respond failure) rather than never having existed on that thread.
pub(crate) fn pending_approval_was_settled_on(
    connection: &Connection,
    thread_id: &str,
    request_id: &str,
) -> rusqlite::Result<bool> {
    let stale_any = stale_pending_request_failure_sql();
    connection.query_row(
        &format!(
            "SELECT EXISTS(
                SELECT 1 FROM projection_pending_approvals
                WHERE thread_id = ?1 AND request_id = ?2 AND status != 'pending'
             ) OR EXISTS(
                SELECT 1 FROM projection_thread_activities
                WHERE thread_id = ?1
                  AND json_extract(payload_json, '$.requestId') = ?2
                  AND (
                    kind IN ('approval.resolved', 'approval.expired')
                    OR (kind = 'provider.approval.respond.failed' AND ({stale_any}))
                  )
             )"
        ),
        params![thread_id, request_id],
        |row| row.get(0),
    )
}

/// True when `request_id` has already been settled on `thread_id` (resolved, expired, or
/// closed by a stale provider respond failure) rather than never having existed on that thread.
pub(crate) fn user_input_request_was_settled_on(
    connection: &Connection,
    thread_id: &str,
    request_id: &str,
) -> rusqlite::Result<bool> {
    let stale_any = stale_pending_request_failure_sql();
    connection.query_row(
        &format!(
            "SELECT EXISTS(
                SELECT 1 FROM projection_thread_activities
                WHERE thread_id = ?1
                  AND json_extract(payload_json, '$.requestId') = ?2
                  AND (
                    kind IN ('user-input.resolved', 'user-input.expired')
                    OR (kind = 'provider.user-input.respond.failed' AND ({stale_any}))
                  )
             )"
        ),
        params![thread_id, request_id],
        |row| row.get(0),
    )
}

/// Canonical lowercase substring phrases identifying stale/lost-session pending-request
/// failures across SQLite queries, migrations, projectors, and web client reducers (#451, #456).
/// Keep in exact parity with `STALE_PENDING_REQUEST_FAILURE_PHRASES` in `apps/web/src/session-logic.ts`.
pub(crate) const STALE_PENDING_REQUEST_FAILURE_PHRASES: &[&str] = &[
    "stale pending approval request",
    "stale pending user-input request",
    "unknown pending approval request",
    "unknown pending permission request",
    "unknown pending request",
    "unknown pending user-input request",
    "unknown pending user input request",
    "unknown pending codex user input request",
    "unknown pending question",
    "unknown permission",
    "unknown question",
    "pending request not found",
    "stale provider session",
    "no active session",
    "no active provider session",
    "session is no longer active",
    "provider session is no longer running",
    "was superseded or withdrawn before delivery",
];

pub(crate) fn is_stale_pending_request_failure_detail(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    STALE_PENDING_REQUEST_FAILURE_PHRASES
        .iter()
        .any(|phrase| lower.contains(phrase))
}

/// Normalizes a pending-request activity payload by merging non-empty `requestId` and
/// `requestKind` from event `metadata` whenever the payload lacks a valid non-empty value or is
/// not a JSON object. Shared by Migration 80 and `apply_activities_projector_tx` so full
/// projection rebuilds preserve the exact same repaired shape (#451, #456).
pub(crate) fn merge_pending_request_activity_metadata(
    payload: &mut Value,
    metadata: &Value,
) -> bool {
    let meta_request_id = metadata
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let meta_request_kind = metadata
        .get("requestKind")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    if meta_request_id.is_none() && meta_request_kind.is_none() {
        return false;
    }
    let mut changed = false;
    if !payload.is_object() {
        *payload = serde_json::json!({});
        changed = true;
    }
    if let Some(obj) = payload.as_object_mut() {
        let has_valid_request_id = obj
            .get("requestId")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty());
        if !has_valid_request_id && let Some(request_id) = meta_request_id {
            obj.insert("requestId".to_owned(), Value::String(request_id.to_owned()));
            changed = true;
        }
        let has_valid_request_kind = obj
            .get("requestKind")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty());
        if !has_valid_request_kind && let Some(request_kind) = meta_request_kind {
            obj.insert(
                "requestKind".to_owned(),
                Value::String(request_kind.to_owned()),
            );
            changed = true;
        }
    }
    changed
}

pub(crate) fn open_user_input_requests_sql(thread_expr: &str) -> String {
    let stale_any = STALE_PENDING_REQUEST_FAILURE_PHRASES
        .iter()
        .map(|phrase| {
            format!("lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%{phrase}%'")
        })
        .collect::<Vec<_>>()
        .join("\n               OR ");
    // Exclude transient `provider.user-input.respond.failed` entries BEFORE ranking so a late
    // transient failure never reopens an already-resolved or expired question (#451, #456).
    format!(
        "SELECT request_id FROM (
           SELECT json_extract(payload_json, '$.requestId') AS request_id, kind,
             ROW_NUMBER() OVER (PARTITION BY json_extract(payload_json, '$.requestId') ORDER BY COALESCE(sequence, 0) DESC, created_at DESC, activity_id DESC) AS position
           FROM projection_thread_activities WHERE thread_id = {thread_expr}
             AND json_extract(payload_json, '$.requestId') IS NOT NULL
             AND (
               kind IN ('user-input.requested', 'user-input.resolved', 'user-input.expired')
               OR (kind = 'provider.user-input.respond.failed' AND ({stale_any}))
             )
         ) WHERE position = 1 AND kind = 'user-input.requested'"
    )
}

/// Blocking open user-input requests: excludes non-blocking (`isBlocking: false`) asks that do
/// not pause the running turn, so the left panel stays in `Working` and new/steered turns are not
/// held behind an optional background question.
pub(crate) fn open_blocking_user_input_requests_sql(thread_expr: &str) -> String {
    let all_open = open_user_input_requests_sql(thread_expr);
    format!(
        "SELECT open.request_id FROM ({all_open}) AS open
         WHERE COALESCE((
           SELECT json_extract(asked.payload_json, '$.isBlocking')
           FROM projection_thread_activities AS asked
           WHERE asked.thread_id = {thread_expr}
             AND asked.kind = 'user-input.requested'
             AND json_extract(asked.payload_json, '$.requestId') = open.request_id
           ORDER BY COALESCE(asked.sequence, 0) DESC, asked.created_at DESC, asked.activity_id DESC
           LIMIT 1
         ), 1) != 0"
    )
}

pub(crate) fn can_promote_queued_provider_turn_on(
    connection: &Connection,
    thread_id: &str,
    message_id: &str,
    automatic: bool,
) -> Result<bool> {
    let open_user_inputs = open_blocking_user_input_requests_sql("queued.thread_id");
    connection.query_row(
        &format!("SELECT EXISTS(
           SELECT 1 FROM provider_turn_outbox AS queued
           JOIN projection_threads AS thread ON thread.thread_id = queued.thread_id AND thread.deleted_at IS NULL
           LEFT JOIN projection_thread_sessions AS session ON session.thread_id = queued.thread_id
           WHERE queued.thread_id = ? AND queued.message_id = ? AND queued.state = 'queued'
             AND COALESCE(session.status, 'idle') NOT IN ('running', 'starting')
             AND (? = 0 OR (
               session.status = 'ready' AND queued.held = 0
               -- A closed (archived) chat panel keeps its queue until it is reopened.
               AND NOT (thread.kind = 'panel' AND thread.archived_at IS NOT NULL)
               AND NOT EXISTS(SELECT 1 FROM projection_turns AS turn WHERE turn.thread_id = queued.thread_id AND turn.state = 'running'
                 AND NOT (turn.turn_id IS NULL AND EXISTS(SELECT 1 FROM provider_turn_outbox AS dismissed
                   WHERE dismissed.thread_id = turn.thread_id AND dismissed.message_id = turn.pending_message_id AND dismissed.state = 'dismissed'
                     AND EXISTS(SELECT 1 FROM orchestration_events AS resolution
                       WHERE resolution.aggregate_kind = 'thread' AND resolution.stream_id = dismissed.thread_id
                         AND resolution.event_type = 'thread.turn-delivery-updated'
                         AND json_extract(resolution.metadata_json, '$.deliveryCommandId') = dismissed.command_id
                         AND json_extract(resolution.payload_json, '$.state') = 'dismissed'
                         AND json_extract(resolution.metadata_json, '$.deliveryPreviousState') IN ('pending', 'failed')))))
               AND NOT EXISTS(SELECT 1 FROM projection_pending_approvals WHERE thread_id = queued.thread_id AND status = 'pending')
               AND NOT EXISTS({open_user_inputs})
             ))
             AND NOT EXISTS(SELECT 1 FROM provider_turn_outbox AS active
               WHERE active.thread_id = queued.thread_id AND active.state IN ('pending', 'sending'))
             -- An unsettled compaction holds the thread, for Send now too: the copy it may admit
             -- goes first, and a promoted start would wait behind the compaction with a marker.
             AND NOT EXISTS(SELECT 1 FROM thread_compactions AS compaction
               WHERE compaction.thread_id = queued.thread_id AND compaction.state IN ('requested', 'running', 'unresolved'))
             AND queued.command_id = (
               SELECT next.command_id FROM provider_turn_outbox AS next
               JOIN orchestration_command_receipts AS receipt ON receipt.command_id = next.command_id
               WHERE next.thread_id = queued.thread_id AND next.state = 'queued'
               ORDER BY receipt.result_sequence, next.created_at, next.command_id LIMIT 1
             )
         )"),
        params![thread_id, message_id, automatic], |row| row.get(0),
    ).map_err(Into::into)
}

fn decode_provider_turn_delivery(row: &Row<'_>) -> rusqlite::Result<ProviderTurnDelivery> {
    let state = match row.get::<_, String>(8)?.as_str() {
        "queued" => TurnDeliveryState::Queued,
        "pending" => TurnDeliveryState::Pending,
        "sending" => TurnDeliveryState::Sending,
        "delivered" => TurnDeliveryState::Delivered,
        "uncertain" => TurnDeliveryState::Uncertain,
        "dismissed" => TurnDeliveryState::Dismissed,
        "failed" => TurnDeliveryState::Failed,
        state => {
            return Err(rusqlite::Error::FromSqlConversionFailure(
                8,
                rusqlite::types::Type::Text,
                format!("unknown turn delivery state: {state}").into(),
            ));
        }
    };
    Ok(ProviderTurnDelivery {
        command_id: row.get(0)?,
        thread_id: row.get(1)?,
        message_id: row.get(2)?,
        provider_instance_id: row.get(3)?,
        provider_kind: row.get(4)?,
        provider_session_id: row.get(5)?,
        delivery_key: row.get(6)?,
        payload: decode_json(row.get(7)?, "payload_json")?,
        state,
        mode: match row.get::<_, String>(13)?.as_str() {
            "start" => TurnDeliveryMode::Start,
            "steer" => TurnDeliveryMode::Steer,
            mode => {
                return Err(rusqlite::Error::FromSqlConversionFailure(
                    13,
                    rusqlite::types::Type::Text,
                    format!("unknown turn delivery mode: {mode}").into(),
                ));
            }
        },
        held: row.get(14)?,
        attempts: row.get(9)?,
        last_error: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

impl TurnDeliveryState {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Pending => "pending",
            Self::Sending => "sending",
            Self::Delivered => "delivered",
            Self::Uncertain => "uncertain",
            Self::Dismissed => "dismissed",
            Self::Failed => "failed",
        }
    }
}
fn decode_activity(row: &Row<'_>) -> rusqlite::Result<ProjectionThreadActivity> {
    Ok(ProjectionThreadActivity {
        activity_id: row.get(0)?,
        thread_id: row.get(1)?,
        turn_id: row.get(2)?,
        tone: row.get(3)?,
        kind: row.get(4)?,
        summary: row.get(5)?,
        payload: decode_json(row.get(6)?, "payload_json")?,
        sequence: row.get(7)?,
        created_at: row.get(8)?,
    })
}
fn decode_thread_session(row: &Row<'_>) -> rusqlite::Result<ProjectionThreadSession> {
    Ok(ProjectionThreadSession {
        thread_id: row.get(0)?,
        status: row.get(1)?,
        provider_name: row.get(2)?,
        provider_instance_id: row.get(3)?,
        runtime_mode: row.get(4)?,
        active_turn_id: row.get(5)?,
        last_error: row.get(6)?,
        last_error_class: row.get(7)?,
        last_error_reason: row.get(8)?,
        updated_at: row.get(9)?,
    })
}
fn decode_pending_approval(row: &Row<'_>) -> rusqlite::Result<ProjectionPendingApproval> {
    Ok(ProjectionPendingApproval {
        request_id: row.get(0)?,
        thread_id: row.get(1)?,
        turn_id: row.get(2)?,
        status: row.get(3)?,
        decision: row.get(4)?,
        created_at: row.get(5)?,
        resolved_at: row.get(6)?,
    })
}
fn decode_projection_state(row: &Row<'_>) -> rusqlite::Result<ProjectionState> {
    Ok(ProjectionState {
        projector: row.get(0)?,
        last_applied_sequence: row.get(1)?,
        updated_at: row.get(2)?,
    })
}
fn decode_proposed_plan(row: &Row<'_>) -> rusqlite::Result<ProjectionThreadProposedPlan> {
    Ok(ProjectionThreadProposedPlan {
        plan_id: row.get(0)?,
        thread_id: row.get(1)?,
        turn_id: row.get(2)?,
        plan_markdown: row.get(3)?,
        implemented_at: row.get(4)?,
        implementation_thread_id: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}
const REASONING_SELECT: &str = "SELECT reasoning_id, thread_id, turn_id, text, is_streaming, created_at, updated_at FROM projection_thread_reasoning";

fn decode_reasoning(row: &Row<'_>) -> rusqlite::Result<ProjectionThreadReasoning> {
    Ok(ProjectionThreadReasoning {
        reasoning_id: row.get(0)?,
        thread_id: row.get(1)?,
        turn_id: row.get(2)?,
        text: row.get(3)?,
        is_streaming: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}
fn decode_turn(row: &Row<'_>) -> rusqlite::Result<ProjectionTurn> {
    Ok(ProjectionTurn {
        thread_id: row.get(0)?,
        turn_id: row.get(1)?,
        pending_message_id: row.get(2)?,
        source_proposed_plan_thread_id: row.get(3)?,
        source_proposed_plan_id: row.get(4)?,
        assistant_message_id: row.get(5)?,
        state: row.get(6)?,
        requested_at: row.get(7)?,
        started_at: row.get(8)?,
        completed_at: row.get(9)?,
        checkpoint_turn_count: row.get(10)?,
        checkpoint_ref: row.get(11)?,
        checkpoint_status: row.get(12)?,
        checkpoint_files: decode_json(row.get(13)?, "checkpoint_files_json")?,
    })
}
fn decode_turn_by_id(row: &Row<'_>) -> rusqlite::Result<ProjectionTurnById> {
    let turn = decode_turn(row)?;
    Ok(ProjectionTurnById {
        thread_id: turn.thread_id,
        turn_id: turn.turn_id.ok_or(rusqlite::Error::InvalidQuery)?,
        pending_message_id: turn.pending_message_id,
        source_proposed_plan_thread_id: turn.source_proposed_plan_thread_id,
        source_proposed_plan_id: turn.source_proposed_plan_id,
        assistant_message_id: turn.assistant_message_id,
        state: turn.state,
        requested_at: turn.requested_at,
        started_at: turn.started_at,
        completed_at: turn.completed_at,
        checkpoint_turn_count: turn.checkpoint_turn_count,
        checkpoint_ref: turn.checkpoint_ref,
        checkpoint_status: turn.checkpoint_status,
        checkpoint_files: turn.checkpoint_files,
    })
}
fn decode_pending_turn(row: &Row<'_>) -> rusqlite::Result<ProjectionPendingTurnStart> {
    Ok(ProjectionPendingTurnStart {
        thread_id: row.get(0)?,
        message_id: row.get(1)?,
        source_proposed_plan_thread_id: row.get(2)?,
        source_proposed_plan_id: row.get(3)?,
        requested_at: row.get(4)?,
    })
}
fn decode_checkpoint(row: &Row<'_>) -> rusqlite::Result<ProjectionCheckpoint> {
    Ok(ProjectionCheckpoint {
        thread_id: row.get(0)?,
        turn_id: row.get(1)?,
        checkpoint_turn_count: row.get(2)?,
        checkpoint_ref: row.get(3)?,
        status: row.get(4)?,
        files: decode_json(row.get(5)?, "checkpoint_files_json")?,
        assistant_message_id: row.get(6)?,
        completed_at: row.get(7)?,
        diff_available: row.get(8)?,
    })
}
fn decode_pairing_link(row: &Row<'_>) -> rusqlite::Result<AuthPairingLink> {
    Ok(AuthPairingLink {
        id: row.get(0)?,
        credential: row.get(1)?,
        method: row.get(2)?,
        scopes: decode_json(row.get(3)?, "scopes")?,
        subject: row.get(4)?,
        label: row.get(5)?,
        proof_key_thumbprint: row.get(6)?,
        created_at: row.get(7)?,
        expires_at: row.get(8)?,
        consumed_at: row.get(9)?,
        revoked_at: row.get(10)?,
        reach: row.get(11)?,
        off_host: row.get(12)?,
        mcp_access: row.get(13)?,
        mcp_named_client: decode_named_client(row, 14)?,
    })
}
fn decode_named_client(row: &Row<'_>, id_at: usize) -> rusqlite::Result<Option<McpNamedClient>> {
    let id: Option<String> = row.get(id_at)?;
    let name: Option<String> = row.get(id_at + 1)?;
    Ok(id.zip(name).map(|(id, name)| McpNamedClient { id, name }))
}
fn table_has_named_clients(connection: &Connection) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mcp_named_clients')",
        [],
        |row| row.get(0),
    )?)
}
fn decode_pairing_offer(row: &Row<'_>) -> rusqlite::Result<AuthPairingOffer> {
    Ok(AuthPairingOffer {
        principal_id: row.get(0)?,
        idempotency_key: row.get(1)?,
        input_fingerprint: row.get(2)?,
        pairing_id: row.get(3)?,
        result: row
            .get::<_, Option<String>>(4)?
            .map(|value| decode_json(value, "result_json"))
            .transpose()?,
        expires_at: row.get(5)?,
        cancelled_at: row.get(6)?,
    })
}
fn decode_auth_session(row: &Row<'_>) -> rusqlite::Result<AuthSession> {
    Ok(AuthSession {
        session_id: row.get(0)?,
        subject: row.get(1)?,
        scopes: decode_json(row.get(2)?, "scopes")?,
        method: row.get(3)?,
        client: AuthSessionClient {
            label: row.get(4)?,
            ip_address: row.get(5)?,
            user_agent: row.get(6)?,
            device_type: row.get(7)?,
            os: row.get(8)?,
            browser: row.get(9)?,
        },
        issued_at: row.get(10)?,
        expires_at: row.get(11)?,
        last_connected_at: row.get(12)?,
        revoked_at: row.get(13)?,
        reach: row.get(14)?,
        off_host: row.get(15)?,
        mcp_access: row.get(17)?,
        mcp_access_hand_back: row.get(18)?,
        delivery_state: row.get(16)?,
        mcp_resource: row.get(19)?,
        mcp_named_client: decode_named_client(row, 20)?,
        renews_session_id: row.get(22)?,
    })
}

#[cfg(test)]
mod change_feed_plan_tests {
    use super::*;
    use crate::persistence::run_migrations;

    /// Both previous-session lookups (the window's cost and the mapper's) seek a thread's
    /// session updates directly, never walking the events between them.
    #[tokio::test]
    async fn the_previous_session_lookups_seek_the_session_update_index() {
        let database = Database::open_in_memory().await.unwrap();
        let plans = database
            .call(|connection| {
                run_migrations(connection, None)?;
                let mut plans = Vec::new();
                for (sql, parameters) in [
                    (change_window_sql(false), 4),
                    (change_window_sql(true), 4),
                    (transitions_sql(false), 3),
                    (transitions_sql(true), 3),
                ] {
                    let mut statement = connection.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                    let values = vec![rusqlite::types::Value::Null; parameters];
                    let details = statement
                        .query_map(rusqlite::params_from_iter(values), |row| {
                            row.get::<_, String>(3)
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    plans.push(details);
                }
                Ok(plans)
            })
            .await
            .unwrap();
        for plan in plans {
            let lookups: Vec<&String> = plan
                .iter()
                .filter(|detail| detail.starts_with("SEARCH p "))
                .collect();
            assert!(!lookups.is_empty(), "{plan:?}");
            assert!(
                lookups
                    .iter()
                    .all(|detail| detail.contains("idx_orch_events_thread_session_updates")),
                "{plan:?}"
            );
        }
    }
}

#[cfg(test)]
mod activity_order_tests {
    use super::*;
    use crate::persistence::run_migrations;

    #[tokio::test]
    async fn thread_activities_stream_from_the_sequence_index_without_a_temporary_sort() {
        let database = Database::open_in_memory().await.unwrap();
        let plan = database
            .call(|connection| {
                run_migrations(connection, None)?;
                let mut statement = connection.prepare(&format!(
                    "EXPLAIN QUERY PLAN {ACTIVITY_SELECT} WHERE thread_id = ?{ACTIVITY_LIST_ORDER}"
                ))?;
                let details = statement
                    .query_map(["thread"], |row| row.get::<_, String>(3))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(details)
            })
            .await
            .unwrap();
        assert!(
            plan.iter().any(|detail| detail
                .contains("idx_projection_thread_activities_thread_sequence_created_id")),
            "{plan:?}"
        );
        assert!(
            !plan.iter().any(|detail| detail.contains("TEMP B-TREE")),
            "{plan:?}"
        );
    }
}

#[cfg(test)]
mod worktree_creation_record_tests {
    use super::*;
    use crate::persistence::run_migrations;

    async fn migrated(database: Database) -> Repositories {
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .unwrap();
        Repositories::new(database)
    }

    async fn recorded_paths(repositories: &Repositories) -> Vec<String> {
        repositories
            .list_worktree_creation_records()
            .await
            .unwrap()
            .into_iter()
            .map(|record| record.worktree_path)
            .collect()
    }

    #[tokio::test]
    async fn worktree_creation_record_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let database = Database::create_new(&path).await.unwrap();
        let repositories = migrated(database.clone()).await;
        repositories
            .record_worktree_creation("/repo", "/worktrees/feature-a")
            .await
            .unwrap();
        drop(repositories);
        database.close().await;

        let reopened = migrated(Database::open_existing(&path).await.unwrap()).await;
        let records = reopened.list_worktree_creation_records().await.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].project_cwd, "/repo");
        assert_eq!(records[0].worktree_path, "/worktrees/feature-a");
    }

    #[tokio::test]
    async fn worktree_creation_record_is_idempotent() {
        let repositories = migrated(Database::open_in_memory().await.unwrap()).await;
        for _ in 0..2 {
            repositories
                .record_worktree_creation("/repo", "/worktrees/feature-a")
                .await
                .unwrap();
        }
        assert_eq!(
            recorded_paths(&repositories).await,
            ["/worktrees/feature-a"]
        );
    }

    #[tokio::test]
    async fn worktree_creation_record_of_a_recreation_replaces_the_earlier_one() {
        let repositories = migrated(Database::open_in_memory().await.unwrap()).await;
        repositories
            .record_worktree_creation("/repo", "/worktrees/feature-a")
            .await
            .unwrap();
        let first = repositories.list_worktree_creation_records().await.unwrap();
        repositories
            .record_worktree_creation("/repo", "/worktrees/feature-a")
            .await
            .unwrap();
        let second = repositories.list_worktree_creation_records().await.unwrap();
        assert_eq!(second.len(), 1, "one record per path: {second:?}");
        assert_ne!(
            first[0].record_id, second[0].record_id,
            "a new creation is a new record"
        );

        repositories
            .reap_worktree_creation_record(first[0].record_id)
            .await
            .unwrap();
        assert_eq!(
            recorded_paths(&repositories).await,
            ["/worktrees/feature-a"],
            "reaping the earlier record keeps the later one"
        );
        repositories
            .reap_worktree_creation_record(second[0].record_id)
            .await
            .unwrap();
        assert!(recorded_paths(&repositories).await.is_empty());
    }

    #[tokio::test]
    async fn worktree_creation_record_id_names_the_current_record() {
        let repositories = migrated(Database::open_in_memory().await.unwrap()).await;
        let first = repositories
            .record_worktree_creation("/repo", "/worktrees/feature-a")
            .await
            .unwrap();
        assert_eq!(
            repositories
                .worktree_creation_record_id("/worktrees/feature-a")
                .await
                .unwrap(),
            Some(first)
        );
        let second = repositories
            .record_worktree_creation("/repo", "/worktrees/feature-a")
            .await
            .unwrap();
        assert_ne!(first, second, "a recreation is a new record");
        assert_eq!(
            repositories
                .worktree_creation_record_id("/worktrees/feature-a")
                .await
                .unwrap(),
            Some(second)
        );
        repositories
            .reap_worktree_creation_record(first)
            .await
            .unwrap();
        assert_eq!(
            recorded_paths(&repositories).await,
            ["/worktrees/feature-a"],
            "reaping the old id keeps the later record"
        );
        assert_eq!(
            repositories
                .worktree_creation_record_id("/worktrees/other")
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn incomplete_removal_paths_do_not_depend_on_the_project_spelling() {
        let repositories = migrated(Database::open_in_memory().await.unwrap()).await;
        for (owner, project, path) in [
            ("thread-a", "/repo/", "/worktrees/feature-a"),
            ("thread-b", "/repo", "/worktrees/feature-b"),
        ] {
            repositories
                .prepare_worktree_removal_receipt(WorktreeRemovalReceipt {
                    owner_thread_id: owner.to_owned(),
                    project_cwd: project.to_owned(),
                    worktree_path: path.to_owned(),
                    identity_nonce: format!("nonce-{owner}"),
                    state: "prepared".to_owned(),
                    created_at: String::new(),
                    updated_at: String::new(),
                })
                .await
                .unwrap();
        }
        assert_eq!(
            repositories
                .list_incomplete_worktree_removal_paths()
                .await
                .unwrap(),
            ["/worktrees/feature-a", "/worktrees/feature-b"]
        );
    }
}

#[cfg(test)]
mod frozen_session_unfreeze_tests {
    use super::*;
    use crate::persistence::{ProviderSessionRuntime, run_migrations};
    use serde_json::json;

    async fn fixture() -> Repositories {
        let database = Database::open_in_memory().await.unwrap();
        database.call(|connection| {
            run_migrations(connection, None)?;
            connection.execute(
                "INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, payload_digest) VALUES ('frozen', 'thread', 't1', 'created', 123, 'accepted', 'digest')", [],
            )?;
            connection.execute(
                "INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at) VALUES ('frozen', 't1', 'm1', 'cursor-instance', 'cursor', 'old-session', 'same-key', '{\"text\":\"preserve\"}', 'sending', 3, 'previous error', 'created', 'before')", [],
            )?;
            Ok(())
        }).await.unwrap();
        Repositories::new(database)
    }

    async fn unfreeze(repositories: &Repositories) -> Option<ProviderTurnDelivery> {
        repositories
            .unfreeze_provider_turn_session(
                "frozen".to_owned(),
                3,
                "cursor-instance".to_owned(),
                "cursor".to_owned(),
                "old-session".to_owned(),
                "after".to_owned(),
            )
            .await
            .unwrap()
    }

    async fn runtime(
        repositories: &Repositories,
        provider: &str,
        instance: Option<&str>,
        cursor: Option<Value>,
    ) {
        repositories
            .upsert_provider_session_runtime(ProviderSessionRuntime {
                thread_id: "t1".to_owned(),
                provider_name: provider.to_owned(),
                provider_instance_id: instance.map(str::to_owned),
                adapter_key: "cursor-acp".to_owned(),
                runtime_mode: "full-access".to_owned(),
                status: "suspended".to_owned(),
                last_seen_at: "seen".to_owned(),
                resume_cursor: cursor,
                runtime_payload: None,
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn unfreeze_preserves_payload_fifo_receipt_and_attempt_for_missing_or_cursorless_runtime()
    {
        for cursorless_row in [false, true] {
            let repositories = fixture().await;
            if cursorless_row {
                runtime(&repositories, "cursor", Some("cursor-instance"), None).await;
            }
            let row = unfreeze(&repositories)
                .await
                .expect("expected identity unfreezes");
            assert_eq!(row.provider_session_id, None);
            assert_eq!(row.state, TurnDeliveryState::Sending);
            assert_eq!(row.attempts, 3);
            assert_eq!(row.payload, json!({"text":"preserve"}));
            assert_eq!(row.delivery_key, "same-key");
            assert_eq!(row.last_error.as_deref(), Some("previous error"));
            assert_eq!(row.created_at, "created");
            let sequence: i64 = repositories.database.call(|connection| {
                Ok(connection.query_row("SELECT result_sequence FROM orchestration_command_receipts WHERE command_id = 'frozen'", [], |row| row.get(0))?)
            }).await.unwrap();
            assert_eq!(sequence, 123);
            assert!(
                unfreeze(&repositories).await.is_none(),
                "the old freeze cannot clear twice"
            );
        }
    }

    #[tokio::test]
    async fn unfreeze_rejects_wrong_command_attempt_instance_provider_native_session_state_or_mode()
    {
        for (command, attempt, instance, provider, session, state, mode) in [
            (
                "other",
                3,
                "cursor-instance",
                "cursor",
                "old-session",
                "sending",
                "start",
            ),
            (
                "frozen",
                2,
                "cursor-instance",
                "cursor",
                "old-session",
                "sending",
                "start",
            ),
            (
                "frozen",
                3,
                "other",
                "cursor",
                "old-session",
                "sending",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "claudeAgent",
                "old-session",
                "sending",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "cursor",
                "other",
                "sending",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "cursor",
                "old-session",
                "pending",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "cursor",
                "old-session",
                "delivered",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "cursor",
                "old-session",
                "uncertain",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "cursor",
                "old-session",
                "dismissed",
                "start",
            ),
            (
                "frozen",
                3,
                "cursor-instance",
                "cursor",
                "old-session",
                "sending",
                "steer",
            ),
        ] {
            let repositories = fixture().await;
            repositories
                .database
                .call(move |connection| {
                    connection.execute(
                        "UPDATE provider_turn_outbox SET state = ?, mode = ?",
                        params![state, mode],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();
            assert!(
                repositories
                    .unfreeze_provider_turn_session(
                        command.to_owned(),
                        attempt,
                        instance.to_owned(),
                        provider.to_owned(),
                        session.to_owned(),
                        "after".to_owned(),
                    )
                    .await
                    .unwrap()
                    .is_none()
            );
            let row = repositories
                .get_provider_turn_delivery("frozen".to_owned())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row.provider_session_id.as_deref(), Some("old-session"));
            assert_eq!(row.updated_at, "before");
        }
    }

    #[tokio::test]
    async fn unfreeze_cas_refuses_runtime_resume_or_identity_restored_after_loss_was_observed() {
        for (provider, instance, cursor) in [
            (
                "cursor",
                Some("cursor-instance"),
                Some(json!({"sessionId":"old-session"})),
            ),
            (
                "cursor",
                Some("cursor-instance"),
                Some(json!({"sessionId":"replacement"})),
            ),
            ("cursor", Some("other"), None),
            ("codex", Some("cursor-instance"), None),
            ("cursor", None, None),
        ] {
            let repositories = fixture().await;
            runtime(&repositories, provider, instance, cursor.clone()).await;
            assert!(unfreeze(&repositories).await.is_none());
            assert_eq!(
                repositories
                    .get_provider_turn_delivery("frozen".to_owned())
                    .await
                    .unwrap()
                    .unwrap()
                    .provider_session_id
                    .as_deref(),
                Some("old-session")
            );
            let retained = repositories
                .get_provider_session_runtime("t1".to_owned())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(retained.resume_cursor, cursor);
            assert_eq!(retained.provider_name, provider);
            assert_eq!(retained.provider_instance_id.as_deref(), instance);
        }
    }
}

#[cfg(test)]
mod timestamp_text_order_tests {
    use super::*;
    use crate::persistence::format_timestamp_ms;

    /// 2026-01-01T00:00:00Z, a whole second: the instant a trimmed fraction writes shortest.
    const SECOND_MS: i64 = 1_767_225_600_000;

    /// #362: the cleanup keeps the refresh token of a session that expires one millisecond
    /// after a cleanup run on a whole second. Fixed timestamps, so load cannot change it.
    #[test]
    fn the_oauth_cleanup_keeps_a_token_whose_session_outlives_it_by_a_millisecond() {
        let mut connection = Connection::open_in_memory().expect("in-memory SQLite");
        crate::persistence::run_migrations(&mut connection, None).expect("migrations apply");
        connection
            .execute(
                "INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, \
                 expires_at) VALUES ('session-a', 'mcp-client', '[]', 'mcp-oauth', ?1, ?2)",
                params![
                    format_timestamp_ms(SECOND_MS - 60_000),
                    format_timestamp_ms(SECOND_MS + 1)
                ],
            )
            .expect("session row");
        connection
            .execute(
                "INSERT INTO mcp_oauth_refresh_tokens (token_hash, session_id, client_id, \
                 issued_at) VALUES ('hash-a', 'session-a', 'client-a', ?1)",
                params![SECOND_MS - 60_000],
            )
            .expect("refresh token row");

        prune_mcp_oauth_on(&connection, SECOND_MS, crate::auth::oauth::LIMITS)
            .expect("the cleanup runs");

        let kept: i64 = connection
            .query_row("SELECT COUNT(*) FROM mcp_oauth_refresh_tokens", [], |row| {
                row.get(0)
            })
            .expect("count");
        assert_eq!(
            kept, 1,
            "the live session's refresh token was deleted early"
        );
    }

    #[tokio::test]
    async fn thread_session_repository_round_trips_and_clears_last_error_reason() {
        let database = Database::open_in_memory().await.expect("sqlite");
        database
            .call(|connection| {
                crate::persistence::run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let row = ProjectionThreadSession {
            thread_id: "thread-reason".to_owned(),
            status: "error".to_owned(),
            provider_name: Some("antigravity".to_owned()),
            provider_instance_id: Some("antigravity".to_owned()),
            runtime_mode: "full-access".to_owned(),
            active_turn_id: None,
            last_error: Some("oversized".to_owned()),
            last_error_class: Some("transport_error".to_owned()),
            last_error_reason: Some("line_too_long".to_owned()),
            updated_at: "2026-07-16T00:00:00Z".to_owned(),
        };
        repositories
            .upsert_thread_session(row.clone())
            .await
            .expect("upsert with reason");
        let loaded = repositories
            .get_thread_session("thread-reason".to_owned())
            .await
            .expect("get")
            .expect("session row");
        assert_eq!(loaded.last_error_reason.as_deref(), Some("line_too_long"));
        let listed = repositories
            .list_thread_sessions_by_status(vec!["error".to_owned()])
            .await
            .expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(
            listed[0].last_error_reason.as_deref(),
            Some("line_too_long")
        );

        let cleared = ProjectionThreadSession {
            status: "ready".to_owned(),
            last_error: None,
            last_error_class: None,
            last_error_reason: None,
            updated_at: "2026-07-16T00:00:01Z".to_owned(),
            ..row
        };
        repositories
            .upsert_thread_session(cleared)
            .await
            .expect("clear reason");
        let reloaded = repositories
            .get_thread_session("thread-reason".to_owned())
            .await
            .expect("get cleared")
            .expect("session row");
        assert_eq!(reloaded.last_error_reason, None);
    }

    #[tokio::test]
    async fn session_renewal_confirmation_is_atomic_bound_and_swept_selectively() {
        let database = Database::open_in_memory().await.expect("sqlite");
        database
            .call(|connection| {
                crate::persistence::run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let caller_row = NewAuthSession {
            session_id: "session-caller".to_owned(),
            subject: "one-time-token".to_owned(),
            scopes: serde_json::json!(["orchestration:read"]),
            method: "bearer-access-token".to_owned(),
            client: AuthSessionClient {
                label: Some("Phone".to_owned()),
                ip_address: None,
                user_agent: None,
                device_type: "mobile".to_owned(),
                os: None,
                browser: None,
            },
            issued_at: "2026-07-01T00:00:00.000Z".to_owned(),
            expires_at: "2026-07-31T00:00:00.000Z".to_owned(),
            reach: Some("another-device".to_owned()),
            off_host: Some(true),
            mcp_access: None,
            delivery_state: AuthSessionDeliveryState::Active,
        };
        let other_row = NewAuthSession {
            session_id: "session-foreign".to_owned(),
            ..caller_row.clone()
        };
        repositories
            .create_auth_session(caller_row.clone())
            .await
            .expect("caller insert");
        repositories
            .create_auth_session(other_row)
            .await
            .expect("foreign insert");

        let replacement_row = NewAuthSession {
            session_id: "session-replacement".to_owned(),
            issued_at: "2026-07-20T00:00:00.000Z".to_owned(),
            expires_at: "2026-08-19T00:00:00.000Z".to_owned(),
            delivery_state: AuthSessionDeliveryState::PendingPairing,
            ..caller_row.clone()
        };
        let created_outcome = repositories
            .find_or_create_pending_renewal_auth_session(
                replacement_row,
                "session-caller".to_owned(),
                "2026-07-20T00:01:00.000Z".to_owned(),
                "2026-07-19T23:59:00.000Z".to_owned(),
                16,
            )
            .await
            .expect("pending renewal insert");
        assert!(matches!(
            created_outcome,
            FindOrCreatePendingRenewalOutcome::Created(ref row)
                if row.session_id == "session-replacement"
                    && row.delivery_state == AuthSessionDeliveryState::PendingPairing
                    && row.is_pending_renewal()
        ));

        let duplicate_candidate = NewAuthSession {
            session_id: "session-competing".to_owned(),
            issued_at: "2026-07-20T00:01:05.000Z".to_owned(),
            expires_at: "2026-08-19T00:01:05.000Z".to_owned(),
            delivery_state: AuthSessionDeliveryState::PendingPairing,
            ..caller_row.clone()
        };
        // Even when active session count (3) reaches or exceeds max_active_sessions (3),
        // finding an existing reusable pending renewal succeeds while minting a new one fails.
        let found_outcome = repositories
            .find_or_create_pending_renewal_auth_session(
                duplicate_candidate,
                "session-caller".to_owned(),
                "2026-07-20T00:01:10.000Z".to_owned(),
                "2026-07-19T23:59:10.000Z".to_owned(),
                3,
            )
            .await
            .expect("find existing pending renewal at capacity");
        let FindOrCreatePendingRenewalOutcome::Existing(found) = found_outcome else {
            panic!("expected existing pending renewal");
        };
        assert_eq!(found.session_id, "session-replacement");
        assert_eq!(found.renews_session_id.as_deref(), Some("session-caller"));
        assert_eq!(
            found.delivery_state,
            AuthSessionDeliveryState::PendingPairing
        );
        assert!(found.is_pending_renewal());

        let foreign_candidate = NewAuthSession {
            session_id: "session-foreign-pending".to_owned(),
            issued_at: "2026-07-20T00:01:12.000Z".to_owned(),
            expires_at: "2026-08-19T00:01:12.000Z".to_owned(),
            delivery_state: AuthSessionDeliveryState::PendingPairing,
            ..caller_row
        };
        assert!(matches!(
            repositories
                .find_or_create_pending_renewal_auth_session(
                    foreign_candidate,
                    "session-foreign".to_owned(),
                    "2026-07-20T00:01:15.000Z".to_owned(),
                    "2026-07-19T23:59:15.000Z".to_owned(),
                    3,
                )
                .await
                .expect("capacity check for new pending renewal"),
            FindOrCreatePendingRenewalOutcome::CapacityExceeded
        ));

        // Cross-session confirmation is refused without mutating either row.
        assert!(matches!(
            repositories
                .confirm_session_renewal(
                    "session-foreign".to_owned(),
                    "session-replacement".to_owned(),
                    "2026-07-20T00:01:00.000Z".to_owned(),
                )
                .await
                .expect("foreign confirm call"),
            ConfirmSessionRenewalOutcome::InvalidReplacement
        ));

        // Injecting a failure between promoting replacement and revoking caller rolls back BOTH.
        let revision_before = repositories
            .auth_authority_revision()
            .await
            .expect("revision before");
        repositories.fail_after_confirm_renewal_promote_for_test(true);
        assert!(
            repositories
                .confirm_session_renewal(
                    "session-caller".to_owned(),
                    "session-replacement".to_owned(),
                    "2026-07-20T00:01:00.000Z".to_owned(),
                )
                .await
                .is_err(),
            "injected failure must fail transaction"
        );
        repositories.fail_after_confirm_renewal_promote_for_test(false);
        assert_eq!(
            repositories
                .auth_authority_revision()
                .await
                .expect("revision after rollback"),
            revision_before
        );
        let rolled_back_replacement = repositories
            .get_auth_session("session-replacement".to_owned())
            .await
            .unwrap()
            .unwrap();
        let rolled_back_caller = repositories
            .get_auth_session("session-caller".to_owned())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            rolled_back_replacement.delivery_state,
            AuthSessionDeliveryState::PendingPairing
        );
        assert!(rolled_back_replacement.is_pending_renewal());
        assert_eq!(rolled_back_caller.revoked_at, None);

        // Atomic confirmation promotes replacement, revokes caller, and bumps revision.
        let outcome = repositories
            .confirm_session_renewal(
                "session-caller".to_owned(),
                "session-replacement".to_owned(),
                "2026-07-20T00:01:00.000Z".to_owned(),
            )
            .await
            .expect("atomic confirm");
        assert!(matches!(
            outcome,
            ConfirmSessionRenewalOutcome::Confirmed(ref row)
                if row.session_id == "session-replacement"
                    && row.delivery_state == AuthSessionDeliveryState::Active
        ));
        assert_ne!(
            repositories.auth_authority_revision().await.unwrap(),
            revision_before
        );
        assert!(
            repositories
                .get_auth_session("session-caller".to_owned())
                .await
                .unwrap()
                .unwrap()
                .revoked_at
                .is_some()
        );

        // Sweep revokes an expired pending renewal without touching the active promoted row.
        let abandoned = NewAuthSession {
            session_id: "session-abandoned".to_owned(),
            subject: "one-time-token".to_owned(),
            scopes: serde_json::json!(["orchestration:read"]),
            method: "bearer-access-token".to_owned(),
            client: AuthSessionClient {
                label: Some("Phone".to_owned()),
                ip_address: None,
                user_agent: None,
                device_type: "mobile".to_owned(),
                os: None,
                browser: None,
            },
            issued_at: "2026-07-20T00:00:00.000Z".to_owned(),
            expires_at: "2026-08-19T00:00:00.000Z".to_owned(),
            reach: Some("another-device".to_owned()),
            off_host: Some(true),
            mcp_access: None,
            delivery_state: AuthSessionDeliveryState::PendingPairing,
        };
        let abandoned_outcome = repositories
            .find_or_create_pending_renewal_auth_session(
                abandoned,
                "session-replacement".to_owned(),
                "2026-07-20T00:01:30.000Z".to_owned(),
                "2026-07-19T23:59:30.000Z".to_owned(),
                16,
            )
            .await
            .expect("abandoned pending renewal");
        assert!(matches!(
            abandoned_outcome,
            FindOrCreatePendingRenewalOutcome::Created(_)
        ));
        let swept = repositories
            .revoke_pending_auth_sessions(
                "2026-07-20T00:03:00.000Z".to_owned(),
                "2026-07-20T00:01:00.000Z".to_owned(),
            )
            .await
            .expect("pending sweep");
        assert_eq!(swept, vec!["session-abandoned".to_owned()]);
        assert_eq!(
            repositories
                .get_auth_session("session-replacement".to_owned())
                .await
                .unwrap()
                .unwrap()
                .revoked_at,
            None
        );
        assert!(matches!(
            repositories
                .confirm_session_renewal(
                    "session-replacement".to_owned(),
                    "session-abandoned".to_owned(),
                    "2026-07-20T00:03:05.000Z".to_owned(),
                )
                .await
                .expect("confirm swept row"),
            ConfirmSessionRenewalOutcome::InvalidReplacement
        ));
    }
}
