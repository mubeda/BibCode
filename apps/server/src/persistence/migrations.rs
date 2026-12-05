use std::{
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use rusqlite::{
    Connection, ErrorCode, OpenFlags, OptionalExtension, Result, Transaction,
    backup::{Backup, StepResult},
    params_from_iter,
    types::Value,
};
use thiserror::Error;
use tokio_util::sync::CancellationToken;

const VALIDATION_BACKUP_PAGES_PER_STEP: i32 = 128;
const VALIDATION_TIMEOUT: Duration = Duration::from_secs(5);
const VALIDATION_BACKUP_RETRY_DELAY: Duration = Duration::from_millis(2);
const VALIDATION_INSPECTION_PROGRESS_OPS: i32 = 1_000;

const MIGRATIONS_TABLE_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS effect_sql_migrations (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
)
"#;

const CORE_TABLES: &[(u32, &str)] = &[
    (1, "orchestration_events"),
    (2, "orchestration_command_receipts"),
    (3, "checkpoint_diff_blobs"),
    (4, "provider_session_runtime"),
    (5, "projection_projects"),
    (5, "projection_threads"),
    (5, "projection_thread_messages"),
    (5, "projection_thread_activities"),
    (5, "projection_thread_sessions"),
    (5, "projection_turns"),
    (5, "projection_pending_approvals"),
    (5, "projection_state"),
    (13, "projection_thread_proposed_plans"),
    (20, "auth_pairing_links"),
    (20, "auth_sessions"),
    (47, "auth_pairing_offer_idempotency"),
    (48, "auth_authority_state"),
    (34, "activity_scopes"),
    (34, "activity_records"),
    (34, "activity_entries"),
    (34, "activity_journal"),
    (36, "activity_event_idempotency"),
    (37, "activity_entry_owners"),
    (38, "activity_record_retention_counts"),
    (39, "provider_turn_outbox"),
    (39, "orchestration_attachment_refs"),
    (43, "worktree_removal_receipts"),
    (53, "pull_request_snapshots"),
    (55, "projection_thread_reasoning"),
    (58, "mcp_tool_requests"),
    (60, "mcp_activity"),
    (61, "webhook_endpoints"),
    (61, "webhook_deliveries"),
    (61, "webhook_state"),
    (62, "mcp_oauth_clients"),
    (62, "mcp_oauth_authorizations"),
    (62, "mcp_oauth_refresh_tokens"),
    (70, "mcp_named_clients"),
    (72, "worktree_creation_records"),
    (76, "agent_messages"),
];

#[derive(Debug, Error)]
pub(crate) enum ExistingStoreValidationError {
    #[error("SQLite integrity validation failed for {path}: {detail}")]
    Corrupt { path: PathBuf, detail: String },
    #[error("SQLite store at {path} is not a recognized BiBCode store: {detail}")]
    Unrecognized { path: PathBuf, detail: String },
    #[error("SQLite store at {path} cannot be inspected without side effects: {detail}")]
    Unsafe { path: PathBuf, detail: String },
}

pub(crate) fn validate_existing_bibcode_store(
    path: &Path,
    cancellation: &CancellationToken,
) -> std::result::Result<(), ExistingStoreValidationError> {
    validate_existing_bibcode_store_inner(
        path,
        cancellation,
        VALIDATION_TIMEOUT,
        || Ok(()),
        |_, _| Ok(()),
        VALIDATION_INSPECTION_PROGRESS_OPS,
        || {},
    )
}

pub(crate) fn validate_existing_bibcode_store_immutable(
    path: &Path,
    cancellation: &CancellationToken,
) -> std::result::Result<(), ExistingStoreValidationError> {
    let deadline = Instant::now()
        .checked_add(VALIDATION_TIMEOUT)
        .ok_or_else(|| ExistingStoreValidationError::Unsafe {
            path: path.to_path_buf(),
            detail: "SQLite store validation deadline exceeds the monotonic clock range".to_owned(),
        })?;
    ensure_validation_active(path, cancellation, deadline)?;
    let mut uri =
        url::Url::from_file_path(path).map_err(|()| ExistingStoreValidationError::Unsafe {
            path: path.to_path_buf(),
            detail: "SQLite store path cannot be represented as an immutable file URI".to_owned(),
        })?;
    uri.query_pairs_mut().append_pair("immutable", "1");
    let connection = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_URI,
    )
    .map_err(|source| ExistingStoreValidationError::Unsafe {
        path: path.to_path_buf(),
        detail: format!("failed to open immutable SQLite store: {source}"),
    })?;
    let inspection_cancellation = cancellation.clone();
    connection
        .progress_handler(
            VALIDATION_INSPECTION_PROGRESS_OPS,
            Some(move || validation_stop_reason(&inspection_cancellation, deadline).is_some()),
        )
        .map_err(|source| ExistingStoreValidationError::Unsafe {
            path: path.to_path_buf(),
            detail: format!("failed to install SQLite validation progress handler: {source}"),
        })?;
    let integrity = connection
        .query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
        .map_err(|source| map_corrupt_inspection_error(path, cancellation, deadline, source))?;
    ensure_validation_active(path, cancellation, deadline)?;
    if integrity != "ok" {
        return Err(ExistingStoreValidationError::Corrupt {
            path: path.to_path_buf(),
            detail: integrity,
        });
    }
    validate_bibcode_schema(&connection, path, cancellation, deadline)
}

/// The migration-ledger prefix and required-table checks every store validator runs. They
/// read a few rows, so their cost does not grow with the database.
pub(crate) fn validate_bibcode_schema(
    connection: &Connection,
    path: &Path,
    cancellation: &CancellationToken,
    deadline: Instant,
) -> std::result::Result<(), ExistingStoreValidationError> {
    ensure_validation_active(path, cancellation, deadline)?;
    if !table_exists(connection, "effect_sql_migrations")
        .map_err(|source| map_unrecognized_inspection_error(path, cancellation, deadline, source))?
    {
        return Err(ExistingStoreValidationError::Unrecognized {
            path: path.to_path_buf(),
            detail: "migration ledger is missing".to_owned(),
        });
    }

    ensure_validation_active(path, cancellation, deadline)?;
    let mut statement = connection
        .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC")
        .map_err(|source| {
            map_unrecognized_inspection_error(path, cancellation, deadline, source)
        })?;
    let recorded = statement
        .query_map([], |row| {
            Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?))
        })
        .and_then(Iterator::collect::<rusqlite::Result<Vec<_>>>)
        .map_err(|source| {
            map_unrecognized_inspection_error(path, cancellation, deadline, source)
        })?;
    ensure_validation_active(path, cancellation, deadline)?;
    if recorded.is_empty() {
        return Err(ExistingStoreValidationError::Unrecognized {
            path: path.to_path_buf(),
            detail: "migration ledger is empty".to_owned(),
        });
    }
    if recorded.len() > MIGRATIONS.len()
        || recorded
            .iter()
            .zip(MIGRATIONS)
            .any(|((id, name), expected)| *id != expected.id || name != expected.name)
    {
        return Err(ExistingStoreValidationError::Unrecognized {
            path: path.to_path_buf(),
            detail: "migration ledger is not an exact prefix of this binary".to_owned(),
        });
    }

    let latest_migration_id = recorded.last().expect("non-empty ledger").0;
    for (_, table) in CORE_TABLES
        .iter()
        .filter(|(migration_id, _)| *migration_id <= latest_migration_id)
    {
        ensure_validation_active(path, cancellation, deadline)?;
        if !table_exists(connection, table).map_err(|source| {
            map_unrecognized_inspection_error(path, cancellation, deadline, source)
        })? {
            return Err(ExistingStoreValidationError::Unrecognized {
                path: path.to_path_buf(),
                detail: format!("required table {table} is missing"),
            });
        }
    }
    ensure_validation_active(path, cancellation, deadline)
}

#[cfg(test)]
fn validate_existing_bibcode_store_with_barrier<F>(
    path: &Path,
    cancellation: &CancellationToken,
    barrier: F,
) -> std::result::Result<(), ExistingStoreValidationError>
where
    F: FnOnce() -> std::result::Result<(), ExistingStoreValidationError>,
{
    validate_existing_bibcode_store_inner(
        path,
        cancellation,
        VALIDATION_TIMEOUT,
        barrier,
        |_, _| Ok(()),
        VALIDATION_INSPECTION_PROGRESS_OPS,
        || {},
    )
}

#[cfg(test)]
pub(super) fn validate_existing_bibcode_store_with_control<F, G>(
    path: &Path,
    cancellation: &CancellationToken,
    timeout: Duration,
    barrier: F,
    after_step: G,
) -> std::result::Result<(), ExistingStoreValidationError>
where
    F: FnOnce() -> std::result::Result<(), ExistingStoreValidationError>,
    G: FnMut(
        StepResult,
        rusqlite::backup::Progress,
    ) -> std::result::Result<(), ExistingStoreValidationError>,
{
    validate_existing_bibcode_store_inner(
        path,
        cancellation,
        timeout,
        barrier,
        after_step,
        VALIDATION_INSPECTION_PROGRESS_OPS,
        || {},
    )
}

#[cfg(test)]
pub(super) fn validate_existing_bibcode_store_with_inspection_control<F, G, H>(
    path: &Path,
    cancellation: &CancellationToken,
    timeout: Duration,
    barrier: F,
    after_step: G,
    inspection_progress: H,
) -> std::result::Result<(), ExistingStoreValidationError>
where
    F: FnOnce() -> std::result::Result<(), ExistingStoreValidationError>,
    G: FnMut(
        StepResult,
        rusqlite::backup::Progress,
    ) -> std::result::Result<(), ExistingStoreValidationError>,
    H: FnMut() + Send + 'static,
{
    validate_existing_bibcode_store_inner(
        path,
        cancellation,
        timeout,
        barrier,
        after_step,
        1,
        inspection_progress,
    )
}

fn validate_existing_bibcode_store_inner<F, G, H>(
    path: &Path,
    cancellation: &CancellationToken,
    timeout: Duration,
    barrier: F,
    after_step: G,
    inspection_progress_ops: i32,
    mut inspection_progress: H,
) -> std::result::Result<(), ExistingStoreValidationError>
where
    F: FnOnce() -> std::result::Result<(), ExistingStoreValidationError>,
    G: FnMut(
        StepResult,
        rusqlite::backup::Progress,
    ) -> std::result::Result<(), ExistingStoreValidationError>,
    H: FnMut() + Send + 'static,
{
    let started = Instant::now();
    let deadline =
        started
            .checked_add(timeout)
            .ok_or_else(|| ExistingStoreValidationError::Unsafe {
                path: path.to_path_buf(),
                detail: "SQLite store validation deadline exceeds the monotonic clock range"
                    .to_owned(),
            })?;
    let connection =
        coherent_validation_snapshot(path, cancellation, deadline, barrier, after_step)?;
    ensure_validation_active(path, cancellation, deadline)?;
    let inspection_cancellation = cancellation.clone();
    connection
        .progress_handler(
            inspection_progress_ops,
            Some(move || {
                inspection_progress();
                validation_stop_reason(&inspection_cancellation, deadline).is_some()
            }),
        )
        .map_err(|source| ExistingStoreValidationError::Unsafe {
            path: path.to_path_buf(),
            detail: format!("failed to install SQLite validation progress handler: {source}"),
        })?;

    ensure_validation_active(path, cancellation, deadline)?;
    let integrity = connection
        .query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
        .map_err(|source| map_corrupt_inspection_error(path, cancellation, deadline, source))?;
    ensure_validation_active(path, cancellation, deadline)?;
    if integrity != "ok" {
        return Err(ExistingStoreValidationError::Corrupt {
            path: path.to_path_buf(),
            detail: integrity,
        });
    }
    validate_bibcode_schema(&connection, path, cancellation, deadline)
}

fn coherent_validation_snapshot<F, G>(
    source_database: &Path,
    cancellation: &CancellationToken,
    deadline: Instant,
    barrier: F,
    mut after_step: G,
) -> std::result::Result<Connection, ExistingStoreValidationError>
where
    F: FnOnce() -> std::result::Result<(), ExistingStoreValidationError>,
    G: FnMut(
        StepResult,
        rusqlite::backup::Progress,
    ) -> std::result::Result<(), ExistingStoreValidationError>,
{
    ensure_validation_active(source_database, cancellation, deadline)?;
    let source = Connection::open_with_flags(
        source_database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|source| ExistingStoreValidationError::Unsafe {
        path: source_database.to_path_buf(),
        detail: format!("failed to open source for coherent SQLite backup: {source}"),
    })?;
    source
        .busy_timeout(Duration::ZERO)
        .map_err(|source| ExistingStoreValidationError::Unsafe {
            path: source_database.to_path_buf(),
            detail: format!("failed to disable SQLite's internal validation busy wait: {source}"),
        })?;
    ensure_validation_active(source_database, cancellation, deadline)?;
    barrier()?;
    ensure_validation_active(source_database, cancellation, deadline)?;

    loop {
        ensure_validation_active(source_database, cancellation, deadline)?;
        let mut snapshot = Connection::open_in_memory().map_err(|source| {
            ExistingStoreValidationError::Unsafe {
                path: source_database.to_path_buf(),
                detail: format!("failed to create in-memory validation snapshot: {source}"),
            }
        })?;
        snapshot.busy_timeout(Duration::ZERO).map_err(|source| {
            ExistingStoreValidationError::Unsafe {
                path: source_database.to_path_buf(),
                detail: format!("failed to disable SQLite's internal snapshot busy wait: {source}"),
            }
        })?;
        ensure_validation_active(source_database, cancellation, deadline)?;
        let backup = match Backup::new(&source, &mut snapshot) {
            Ok(backup) => backup,
            Err(source) if is_transient_backup_error(&source) => {
                thread::sleep(VALIDATION_BACKUP_RETRY_DELAY);
                continue;
            }
            Err(source) => {
                return Err(ExistingStoreValidationError::Corrupt {
                    path: source_database.to_path_buf(),
                    detail: format!("failed to initialize coherent SQLite backup: {source}"),
                });
            }
        };
        let completed = loop {
            ensure_validation_active(source_database, cancellation, deadline)?;
            let (state, restart_attempt) = match backup.step(VALIDATION_BACKUP_PAGES_PER_STEP) {
                Ok(state) => (state, false),
                Err(source) if source.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => {
                    (StepResult::Busy, true)
                }
                Err(source) if source.sqlite_error_code() == Some(ErrorCode::DatabaseLocked) => {
                    (StepResult::Locked, true)
                }
                Err(source) => {
                    return Err(ExistingStoreValidationError::Corrupt {
                        path: source_database.to_path_buf(),
                        detail: format!("failed to read coherent SQLite backup: {source}"),
                    });
                }
            };
            let progress = backup.progress();
            if progress.remaining < 0
                || progress.pagecount < 0
                || progress.remaining > progress.pagecount
            {
                return Err(ExistingStoreValidationError::Unsafe {
                    path: source_database.to_path_buf(),
                    detail: format!(
                        "coherent SQLite backup reported invalid progress: {} of {} pages remain",
                        progress.remaining, progress.pagecount
                    ),
                });
            }
            after_step(state, progress)?;
            ensure_validation_active(source_database, cancellation, deadline)?;
            if restart_attempt {
                break false;
            }
            match state {
                StepResult::Done => break true,
                StepResult::More => thread::yield_now(),
                StepResult::Busy | StepResult::Locked => {
                    thread::sleep(VALIDATION_BACKUP_RETRY_DELAY);
                }
                _ => {
                    return Err(ExistingStoreValidationError::Unsafe {
                        path: source_database.to_path_buf(),
                        detail: "coherent SQLite backup returned an unsupported state".to_owned(),
                    });
                }
            }
        };
        drop(backup);
        if completed {
            return Ok(snapshot);
        }
        thread::sleep(VALIDATION_BACKUP_RETRY_DELAY);
    }
}

fn is_transient_backup_error(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn ensure_validation_active(
    source_database: &Path,
    cancellation: &CancellationToken,
    deadline: Instant,
) -> std::result::Result<(), ExistingStoreValidationError> {
    if let Some(reason) = validation_stop_reason(cancellation, deadline) {
        return Err(validation_stopped_error(source_database, reason, None));
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum ValidationStopReason {
    Cancelled,
    DeadlineElapsed,
}

fn validation_stop_reason(
    cancellation: &CancellationToken,
    deadline: Instant,
) -> Option<ValidationStopReason> {
    if cancellation.is_cancelled() {
        Some(ValidationStopReason::Cancelled)
    } else if Instant::now() >= deadline {
        Some(ValidationStopReason::DeadlineElapsed)
    } else {
        None
    }
}

fn validation_stopped_error(
    source_database: &Path,
    reason: ValidationStopReason,
    phase: Option<&str>,
) -> ExistingStoreValidationError {
    let reason = match reason {
        ValidationStopReason::Cancelled => "was cancelled",
        ValidationStopReason::DeadlineElapsed => "deadline elapsed",
    };
    let phase = phase.map_or_else(String::new, |phase| format!(" during {phase}"));
    ExistingStoreValidationError::Unsafe {
        path: source_database.to_path_buf(),
        detail: format!("SQLite store validation {reason}{phase}"),
    }
}

fn interrupted_inspection_error(
    source_database: &Path,
    cancellation: &CancellationToken,
    deadline: Instant,
    source: &rusqlite::Error,
) -> Option<ExistingStoreValidationError> {
    if source.sqlite_error_code() != Some(ErrorCode::OperationInterrupted) {
        return None;
    }
    Some(match validation_stop_reason(cancellation, deadline) {
        Some(reason) => validation_stopped_error(
            source_database,
            reason,
            Some("post-backup SQLite inspection"),
        ),
        None => ExistingStoreValidationError::Unsafe {
            path: source_database.to_path_buf(),
            detail: "post-backup SQLite inspection was interrupted unexpectedly".to_owned(),
        },
    })
}

fn map_corrupt_inspection_error(
    source_database: &Path,
    cancellation: &CancellationToken,
    deadline: Instant,
    source: rusqlite::Error,
) -> ExistingStoreValidationError {
    interrupted_inspection_error(source_database, cancellation, deadline, &source).unwrap_or_else(
        || ExistingStoreValidationError::Corrupt {
            path: source_database.to_path_buf(),
            detail: source.to_string(),
        },
    )
}

fn map_unrecognized_inspection_error(
    source_database: &Path,
    cancellation: &CancellationToken,
    deadline: Instant,
    source: rusqlite::Error,
) -> ExistingStoreValidationError {
    interrupted_inspection_error(source_database, cancellation, deadline, &source).unwrap_or_else(
        || ExistingStoreValidationError::Unrecognized {
            path: source_database.to_path_buf(),
            detail: source.to_string(),
        },
    )
}

#[cfg(test)]
fn sqlite_sidecar(database: &Path, suffix: &str) -> PathBuf {
    let mut path = database.as_os_str().to_os_string();
    path.push(suffix);
    PathBuf::from(path)
}

fn table_exists(connection: &Connection, table: &str) -> Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?)",
        [table],
        |row| row.get(0),
    )
}

type MigrationFn = for<'connection> fn(&Transaction<'connection>) -> Result<()>;

#[derive(Clone, Copy, Debug)]
pub struct Migration {
    pub id: u32,
    pub name: &'static str,
    apply: MigrationFn,
}

pub const MIGRATIONS: &[Migration] = &[
    Migration::new(1, "OrchestrationEvents", migration_001),
    Migration::new(2, "OrchestrationCommandReceipts", migration_002),
    Migration::new(3, "CheckpointDiffBlobs", migration_003),
    Migration::new(4, "ProviderSessionRuntime", migration_004),
    Migration::new(5, "Projections", migration_005),
    Migration::new(
        6,
        "ProjectionThreadSessionRuntimeModeColumns",
        migration_006,
    ),
    Migration::new(7, "ProjectionThreadMessageAttachments", migration_007),
    Migration::new(8, "ProjectionThreadActivitySequence", migration_008),
    Migration::new(9, "ProviderSessionRuntimeMode", migration_009),
    Migration::new(10, "ProjectionThreadsRuntimeMode", migration_010),
    Migration::new(11, "OrchestrationThreadCreatedRuntimeMode", migration_011),
    Migration::new(12, "ProjectionThreadsInteractionMode", migration_012),
    Migration::new(13, "ProjectionThreadProposedPlans", migration_013),
    Migration::new(
        14,
        "ProjectionThreadProposedPlanImplementation",
        migration_014,
    ),
    Migration::new(15, "ProjectionTurnsSourceProposedPlan", migration_015),
    Migration::new(16, "CanonicalizeModelSelections", migration_016),
    Migration::new(17, "ProjectionThreadsArchivedAt", migration_017),
    Migration::new(18, "ProjectionThreadsArchivedAtIndex", migration_018),
    Migration::new(19, "ProjectionSnapshotLookupIndexes", migration_019),
    Migration::new(20, "AuthAccessManagement", migration_020),
    Migration::new(21, "AuthSessionClientMetadata", migration_021),
    Migration::new(22, "AuthSessionLastConnectedAt", migration_022),
    Migration::new(23, "ProjectionThreadShellSummary", migration_023),
    Migration::new(24, "BackfillProjectionThreadShellSummary", migration_024),
    Migration::new(
        25,
        "CleanupInvalidProjectionPendingApprovals",
        migration_025,
    ),
    Migration::new(26, "CanonicalizeModelSelectionOptions", migration_026),
    Migration::new(27, "ProviderSessionRuntimeInstanceId", migration_027),
    Migration::new(28, "ProjectionThreadSessionInstanceId", migration_028),
    Migration::new(29, "ProjectionThreadDetailOrderingIndexes", migration_029),
    Migration::new(30, "ProjectionThreadShellArchiveIndexes", migration_030),
    Migration::new(31, "AuthAuthorizationScopes", migration_031),
    Migration::new(32, "AuthPairingProofKeyThumbprint", migration_032),
    Migration::new(33, "ProjectionThreadsKind", migration_033),
    Migration::new(34, "ActivityProjection", migration_034),
    Migration::new(35, "ActivityJournalEventKeyNamespace", migration_035),
    Migration::new(36, "ActivityEventIdempotencyLedger", migration_036),
    Migration::new(37, "ActivityEntryRetentionOwners", migration_037),
    Migration::new(38, "ActivityRecordRetentionCounts", migration_038),
    Migration::new(39, "DurableProviderTurnDelivery", migration_039),
    Migration::new(40, "ProjectionProjectWorktreeDiscovery", migration_040),
    Migration::new(41, "ProjectionProjectWorktreeRepositoryKey", migration_041),
    Migration::new(42, "ProjectWorktreeRepositoryPins", migration_042),
    Migration::new(43, "DurableWorktreeRemovalReceipts", migration_043),
    Migration::new(44, "ProjectionThreadSessionErrorClass", migration_044),
    Migration::new(45, "ProjectionThreadUnresolvedDelivery", migration_045),
    Migration::new(46, "AuthPairingReach", migration_046),
    Migration::new(47, "AuthPairingOfferIdempotency", migration_047),
    Migration::new(48, "AuthAuthorityRevision", migration_048),
    Migration::new(49, "AuthPairingDeliveryState", migration_049),
    Migration::new(50, "QueuedTurnDeliveries", migration_050),
    Migration::new(51, "TurnDeliveryFailureReason", migration_051),
    Migration::new(52, "ProjectRepositoryIdentity", migration_052),
    Migration::new(53, "PullRequestSnapshots", migration_053),
    Migration::new(54, "ProjectionThreadHostThread", migration_054),
    Migration::new(55, "ProjectionThreadReasoning", migration_055),
    Migration::new(56, "ThreadCompactions", migration_056),
    Migration::new(57, "ProjectionThreadAgentStatus", migration_057),
    Migration::new(58, "McpClientAccessAndRequests", migration_058),
    Migration::new(59, "McpToolOutcomes", migration_059),
    Migration::new(60, "McpActorAttribution", migration_060),
    Migration::new(61, "Webhooks", migration_061),
    Migration::new(62, "McpOAuth", migration_062),
    Migration::new(63, "ProjectionTurnCheckpointDiffAvailable", migration_063),
    Migration::new(64, "ThreadHistoryWindow", migration_064),
    Migration::new(65, "ProviderTurnOutboxClaimedOnce", migration_065),
    Migration::new(66, "WebhookBearerSecret", migration_066),
    Migration::new(67, "ProjectionThreadSideChat", migration_067),
    Migration::new(68, "WebhookStatusKinds", migration_068),
    Migration::new(69, "ProjectionThreadMessagesQueuedIndex", migration_069),
    Migration::new(70, "McpNamedClients", migration_070),
    Migration::new(71, "McpNamedClientTakeOver", migration_071),
    Migration::new(72, "WorktreeCreationRecords", migration_072),
    Migration::new(73, "ProjectCodeReviewPrompt", migration_073),
    Migration::new(74, "ProjectionThreadCodeReview", migration_074),
    Migration::new(75, "SendRequests", migration_075),
    Migration::new(76, "AgentMessages", migration_076),
    Migration::new(77, "UserInputActivityPartialIndex", migration_077),
    Migration::new(78, "ProjectionThreadSessionLastErrorReason", migration_078),
    Migration::new(79, "AuthSessionRenewalBinding", migration_079),
    Migration::new(80, "ProjectionPendingApprovalsCompositeKey", migration_080),
];

impl Migration {
    const fn new(id: u32, name: &'static str, apply: MigrationFn) -> Self {
        Self { id, name, apply }
    }
}

/// Inspects all migrations that have not been recorded by this database.
///
/// This function is deliberately read-only. In particular, a database without an Effect
/// migration ledger is reported as needing every migration without creating that ledger.
pub fn pending_migrations(connection: &Connection) -> Result<Vec<Migration>> {
    pending_migrations_through(connection, None)
}

fn pending_migrations_through(
    connection: &Connection,
    through_id: Option<u32>,
) -> Result<Vec<Migration>> {
    let ledger_exists = table_exists(connection, "effect_sql_migrations")?;
    let latest_id = if ledger_exists {
        connection
            .query_row(
                "SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id DESC LIMIT 1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0)
    } else {
        0
    };
    Ok(MIGRATIONS
        .iter()
        .copied()
        .filter(|migration| {
            i64::from(migration.id) > latest_id
                && through_id.is_none_or(|through_id| migration.id <= through_id)
        })
        .collect())
}

/// Applies an already inspected migration suffix transactionally.
///
/// Ledger rows and migration bodies share one transaction, so a failed body leaves neither
/// schema nor ledger changes behind. The suffix is rechecked against the live ledger to retain
/// the former concurrent-run behavior for direct callers that do not own the store-operation
/// lock.
pub fn apply_migrations(
    connection: &mut Connection,
    pending: &[Migration],
) -> Result<Vec<Migration>> {
    if pending.is_empty() {
        return Ok(Vec::new());
    }
    connection.execute_batch(MIGRATIONS_TABLE_SQL)?;

    let transaction = connection.transaction()?;
    let latest_id = transaction
        .query_row(
            "SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id DESC LIMIT 1",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .unwrap_or(0);
    let required = pending
        .iter()
        .copied()
        .filter(|migration| i64::from(migration.id) > latest_id)
        .collect::<Vec<_>>();

    if required.is_empty() {
        transaction.commit()?;
        return Ok(required);
    }

    if let Err(error) = insert_ledger_rows(&transaction, &required) {
        if error.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) {
            transaction.rollback()?;
            return Ok(Vec::new());
        }
        return Err(error);
    }

    for migration in &required {
        (migration.apply)(&transaction)?;
    }

    transaction.commit()?;
    Ok(required)
}

/// Runs pending migrations through `through_id`, or all migrations when it is `None`.
pub fn run_migrations(
    connection: &mut Connection,
    through_id: Option<u32>,
) -> Result<Vec<Migration>> {
    let pending = pending_migrations_through(connection, through_id)?;
    apply_migrations(connection, &pending)
}

fn insert_ledger_rows(transaction: &Transaction<'_>, migrations: &[Migration]) -> Result<()> {
    let placeholders = std::iter::repeat_n("(?, ?)", migrations.len())
        .collect::<Vec<_>>()
        .join(", ");
    let sql =
        format!("INSERT INTO effect_sql_migrations (migration_id, name) VALUES {placeholders}");
    let values = migrations
        .iter()
        .flat_map(|migration| {
            [
                Value::Integer(i64::from(migration.id)),
                Value::Text(migration.name.to_owned()),
            ]
        })
        .collect::<Vec<_>>();
    transaction.execute(&sql, params_from_iter(values))?;
    Ok(())
}

fn table_has_column(transaction: &Transaction<'_>, table: &str, column: &str) -> Result<bool> {
    let mut statement = transaction.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(1)? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn migration_001(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS orchestration_events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          aggregate_kind TEXT NOT NULL,
          stream_id TEXT NOT NULL,
          stream_version INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          command_id TEXT,
          causation_event_id TEXT,
          correlation_id TEXT,
          actor_kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          metadata_json TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_orch_events_stream_version
        ON orchestration_events(aggregate_kind, stream_id, stream_version);

        CREATE INDEX IF NOT EXISTS idx_orch_events_stream_sequence
        ON orchestration_events(aggregate_kind, stream_id, sequence);

        CREATE INDEX IF NOT EXISTS idx_orch_events_command_id
        ON orchestration_events(command_id);

        CREATE INDEX IF NOT EXISTS idx_orch_events_correlation_id
        ON orchestration_events(correlation_id);
        "#,
    )
}

fn migration_002(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS orchestration_command_receipts (
          command_id TEXT PRIMARY KEY,
          aggregate_kind TEXT NOT NULL,
          aggregate_id TEXT NOT NULL,
          accepted_at TEXT NOT NULL,
          result_sequence INTEGER NOT NULL,
          status TEXT NOT NULL,
          error TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_orch_command_receipts_aggregate
        ON orchestration_command_receipts(aggregate_kind, aggregate_id);

        CREATE INDEX IF NOT EXISTS idx_orch_command_receipts_sequence
        ON orchestration_command_receipts(result_sequence);
        "#,
    )
}

fn migration_003(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS checkpoint_diff_blobs (
          thread_id TEXT NOT NULL,
          from_turn_count INTEGER NOT NULL,
          to_turn_count INTEGER NOT NULL,
          diff TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (thread_id, from_turn_count, to_turn_count)
        );

        CREATE INDEX IF NOT EXISTS idx_checkpoint_diff_blobs_thread_to_turn
        ON checkpoint_diff_blobs(thread_id, to_turn_count);
        "#,
    )
}

fn migration_004(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS provider_session_runtime (
          thread_id TEXT PRIMARY KEY,
          provider_name TEXT NOT NULL,
          adapter_key TEXT NOT NULL,
          runtime_mode TEXT NOT NULL DEFAULT 'full-access',
          status TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          resume_cursor_json TEXT,
          runtime_payload_json TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_provider_session_runtime_status
        ON provider_session_runtime(status);

        CREATE INDEX IF NOT EXISTS idx_provider_session_runtime_provider
        ON provider_session_runtime(provider_name);
        "#,
    )
}

fn migration_005(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS projection_projects (
          project_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          default_model TEXT,
          scripts_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          model TEXT NOT NULL,
          branch TEXT,
          worktree_path TEXT,
          latest_turn_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS projection_thread_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          is_streaming INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projection_thread_activities (
          activity_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          tone TEXT NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projection_thread_sessions (
          thread_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          provider_name TEXT,
          provider_session_id TEXT,
          provider_thread_id TEXT,
          active_turn_id TEXT,
          last_error TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projection_turns (
          row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          pending_message_id TEXT,
          assistant_message_id TEXT,
          state TEXT NOT NULL,
          requested_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          checkpoint_turn_count INTEGER,
          checkpoint_ref TEXT,
          checkpoint_status TEXT,
          checkpoint_files_json TEXT NOT NULL,
          UNIQUE (thread_id, turn_id),
          UNIQUE (thread_id, checkpoint_turn_count)
        );

        CREATE TABLE IF NOT EXISTS projection_pending_approvals (
          request_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          status TEXT NOT NULL,
          decision TEXT,
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );

        CREATE TABLE IF NOT EXISTS projection_state (
          projector TEXT PRIMARY KEY,
          last_applied_sequence INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_projection_projects_updated_at
        ON projection_projects(updated_at);

        CREATE INDEX IF NOT EXISTS idx_projection_threads_project_id
        ON projection_threads(project_id);

        CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_thread_created
        ON projection_thread_messages(thread_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_thread_created
        ON projection_thread_activities(thread_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_projection_thread_sessions_provider_session
        ON projection_thread_sessions(provider_session_id);

        CREATE INDEX IF NOT EXISTS idx_projection_turns_thread_requested
        ON projection_turns(thread_id, requested_at);

        CREATE INDEX IF NOT EXISTS idx_projection_turns_thread_checkpoint_completed
        ON projection_turns(thread_id, checkpoint_turn_count, completed_at);

        CREATE INDEX IF NOT EXISTS idx_projection_pending_approvals_thread_status
        ON projection_pending_approvals(thread_id, status);
        "#,
    )
}

fn migration_006(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_thread_sessions
        ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'full-access';

        UPDATE projection_thread_sessions
        SET runtime_mode = 'full-access'
        WHERE runtime_mode IS NULL;
        "#,
    )
}

fn migration_007(transaction: &Transaction<'_>) -> Result<()> {
    transaction
        .execute_batch("ALTER TABLE projection_thread_messages ADD COLUMN attachments_json TEXT")
}

fn migration_008(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_thread_activities ADD COLUMN sequence INTEGER;

        CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_thread_sequence
        ON projection_thread_activities(thread_id, sequence);
        "#,
    )
}

fn migration_009(_transaction: &Transaction<'_>) -> Result<()> {
    Ok(())
}

fn migration_010(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_threads
        ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'full-access';

        UPDATE projection_threads
        SET runtime_mode = 'full-access'
        WHERE runtime_mode IS NULL;
        "#,
    )
}

fn migration_011(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
        WHERE event_type = 'thread.created'
          AND json_type(payload_json, '$.runtimeMode') IS NULL;
        "#,
    )
}

fn migration_012(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_threads
        ADD COLUMN interaction_mode TEXT NOT NULL DEFAULT 'default';
        "#,
    )
}

fn migration_013(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS projection_thread_proposed_plans (
          plan_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          plan_markdown TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_projection_thread_proposed_plans_thread_created
        ON projection_thread_proposed_plans(thread_id, created_at);
        "#,
    )
}

fn migration_014(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_thread_proposed_plans ADD COLUMN implemented_at TEXT;
        ALTER TABLE projection_thread_proposed_plans ADD COLUMN implementation_thread_id TEXT;
        "#,
    )
}

fn migration_015(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_turns ADD COLUMN source_proposed_plan_thread_id TEXT;
        ALTER TABLE projection_turns ADD COLUMN source_proposed_plan_id TEXT;
        "#,
    )
}

fn migration_016(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_projects
        ADD COLUMN default_model_selection_json TEXT;

        UPDATE projection_projects
        SET default_model_selection_json = CASE
          WHEN default_model IS NULL THEN NULL
          ELSE json_object(
            'provider',
            CASE
              WHEN lower(default_model) LIKE '%claude%' THEN 'claudeAgent'
              ELSE 'codex'
            END,
            'model',
            default_model
          )
        END
        WHERE default_model_selection_json IS NULL;

        ALTER TABLE projection_threads
        ADD COLUMN model_selection_json TEXT;

        UPDATE projection_threads
        SET model_selection_json = json_object(
          'provider',
          COALESCE(
            (
              SELECT provider_name
              FROM projection_thread_sessions
              WHERE projection_thread_sessions.thread_id = projection_threads.thread_id
            ),
            CASE
              WHEN lower(model) LIKE '%claude%' THEN 'claudeAgent'
              ELSE 'codex'
            END,
            'codex'
          ),
          'model',
          model
        )
        WHERE model_selection_json IS NULL;

        ALTER TABLE projection_projects
        DROP COLUMN default_model;

        ALTER TABLE projection_threads
        DROP COLUMN model;

        UPDATE orchestration_events
        SET payload_json = CASE
          WHEN json_type(payload_json, '$.defaultModel') = 'null' THEN json_remove(
            json_set(payload_json, '$.defaultModelSelection', json('null')),
            '$.defaultProvider',
            '$.defaultModel',
            '$.defaultModelOptions'
          )
          ELSE json_remove(
            json_set(
              payload_json,
              '$.defaultModelSelection',
              json_patch(
                json_object(
                  'provider',
                  CASE
                    WHEN json_extract(payload_json, '$.defaultProvider') IS NOT NULL
                    THEN json_extract(payload_json, '$.defaultProvider')
                    WHEN lower(json_extract(payload_json, '$.defaultModel')) LIKE '%claude%'
                    THEN 'claudeAgent'
                    ELSE 'codex'
                  END,
                  'model',
                  json_extract(payload_json, '$.defaultModel')
                ),
                CASE
                  WHEN json_type(payload_json, '$.defaultModelOptions') IS NULL THEN '{}'
                  WHEN json_type(payload_json, '$.defaultModelOptions.codex') IS NOT NULL
                    OR json_type(payload_json, '$.defaultModelOptions.claudeAgent') IS NOT NULL
                  THEN CASE
                    WHEN (
                      CASE
                        WHEN json_extract(payload_json, '$.defaultProvider') IS NOT NULL
                        THEN json_extract(payload_json, '$.defaultProvider')
                        WHEN lower(json_extract(payload_json, '$.defaultModel')) LIKE '%claude%'
                        THEN 'claudeAgent'
                        ELSE 'codex'
                      END
                    ) = 'claudeAgent'
                    THEN CASE
                      WHEN json_type(payload_json, '$.defaultModelOptions.claudeAgent') IS NOT NULL
                      THEN json_object(
                        'options',
                        json(json_extract(payload_json, '$.defaultModelOptions.claudeAgent'))
                      )
                      WHEN json_type(payload_json, '$.defaultModelOptions.codex') IS NOT NULL
                      THEN json_object(
                        'options',
                        json(json_extract(payload_json, '$.defaultModelOptions.codex'))
                      )
                      ELSE '{}'
                    END
                    ELSE CASE
                      WHEN json_type(payload_json, '$.defaultModelOptions.codex') IS NOT NULL
                      THEN json_object(
                        'options',
                        json(json_extract(payload_json, '$.defaultModelOptions.codex'))
                      )
                      WHEN json_type(payload_json, '$.defaultModelOptions.claudeAgent') IS NOT NULL
                      THEN json_object(
                        'options',
                        json(json_extract(payload_json, '$.defaultModelOptions.claudeAgent'))
                      )
                      ELSE '{}'
                    END
                  END
                  ELSE json_object(
                    'options',
                    json(json_extract(payload_json, '$.defaultModelOptions'))
                  )
                END
              )
            ),
            '$.defaultProvider',
            '$.defaultModel',
            '$.defaultModelOptions'
          )
        END
        WHERE event_type IN ('project.created', 'project.meta-updated')
          AND json_type(payload_json, '$.defaultModelSelection') IS NULL
          AND json_type(payload_json, '$.defaultModel') IS NOT NULL;

        UPDATE orchestration_events
        SET payload_json = json_remove(
          json_set(
            payload_json,
            '$.modelSelection',
            json_patch(
              json_object(
                'provider',
                CASE
                  WHEN json_extract(payload_json, '$.provider') IS NOT NULL
                  THEN json_extract(payload_json, '$.provider')
                  WHEN lower(json_extract(payload_json, '$.model')) LIKE '%claude%'
                  THEN 'claudeAgent'
                  ELSE 'codex'
                END,
                'model',
                json_extract(payload_json, '$.model')
              ),
              CASE
                WHEN json_type(payload_json, '$.modelOptions') IS NULL THEN '{}'
                WHEN json_type(payload_json, '$.modelOptions.codex') IS NOT NULL
                  OR json_type(payload_json, '$.modelOptions.claudeAgent') IS NOT NULL
                THEN CASE
                  WHEN (
                    CASE
                      WHEN json_extract(payload_json, '$.provider') IS NOT NULL
                      THEN json_extract(payload_json, '$.provider')
                      WHEN lower(json_extract(payload_json, '$.model')) LIKE '%claude%'
                      THEN 'claudeAgent'
                      ELSE 'codex'
                    END
                  ) = 'claudeAgent'
                  THEN CASE
                    WHEN json_type(payload_json, '$.modelOptions.claudeAgent') IS NOT NULL
                    THEN json_object(
                      'options',
                      json(json_extract(payload_json, '$.modelOptions.claudeAgent'))
                    )
                    WHEN json_type(payload_json, '$.modelOptions.codex') IS NOT NULL
                    THEN json_object(
                      'options',
                      json(json_extract(payload_json, '$.modelOptions.codex'))
                    )
                    ELSE '{}'
                  END
                  ELSE CASE
                    WHEN json_type(payload_json, '$.modelOptions.codex') IS NOT NULL
                    THEN json_object(
                      'options',
                      json(json_extract(payload_json, '$.modelOptions.codex'))
                    )
                    WHEN json_type(payload_json, '$.modelOptions.claudeAgent') IS NOT NULL
                    THEN json_object(
                      'options',
                      json(json_extract(payload_json, '$.modelOptions.claudeAgent'))
                    )
                    ELSE '{}'
                  END
                END
                ELSE json_object('options', json(json_extract(payload_json, '$.modelOptions')))
              END
            )
          ),
          '$.provider',
          '$.model',
          '$.modelOptions'
        )
        WHERE event_type IN ('thread.created', 'thread.meta-updated', 'thread.turn-start-requested')
          AND json_type(payload_json, '$.modelSelection') IS NULL
          AND json_type(payload_json, '$.model') IS NOT NULL;

        UPDATE orchestration_events
        SET payload_json = json_set(
          payload_json,
          '$.modelSelection',
          json(json_object('provider', 'codex', 'model', 'gpt-5.4'))
        )
        WHERE event_type = 'thread.created'
          AND json_type(payload_json, '$.modelSelection') IS NULL
          AND json_type(payload_json, '$.model') IS NULL;
        "#,
    )
}

fn migration_017(transaction: &Transaction<'_>) -> Result<()> {
    if table_has_column(transaction, "projection_threads", "archived_at")? {
        return Ok(());
    }
    transaction.execute_batch("ALTER TABLE projection_threads ADD COLUMN archived_at TEXT")
}

fn migration_018(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_projection_threads_project_archived_at
        ON projection_threads(project_id, archived_at);
        "#,
    )
}

fn migration_019(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_projection_projects_workspace_root_deleted_at
        ON projection_projects(workspace_root, deleted_at);

        CREATE INDEX IF NOT EXISTS idx_projection_threads_project_deleted_created
        ON projection_threads(project_id, deleted_at, created_at);
        "#,
    )
}

fn migration_020(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS auth_pairing_links (
          id TEXT PRIMARY KEY,
          credential TEXT NOT NULL UNIQUE,
          method TEXT NOT NULL,
          role TEXT NOT NULL,
          subject TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          revoked_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_auth_pairing_links_active
        ON auth_pairing_links(revoked_at, consumed_at, expires_at);

        CREATE TABLE IF NOT EXISTS auth_sessions (
          session_id TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          role TEXT NOT NULL,
          method TEXT NOT NULL,
          issued_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          revoked_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_auth_sessions_active
        ON auth_sessions(revoked_at, expires_at, issued_at);
        "#,
    )
}

fn migration_021(transaction: &Transaction<'_>) -> Result<()> {
    if !table_has_column(transaction, "auth_pairing_links", "label")? {
        transaction.execute_batch("ALTER TABLE auth_pairing_links ADD COLUMN label TEXT")?;
    }

    for (column, definition) in [
        ("client_label", "client_label TEXT"),
        ("client_ip_address", "client_ip_address TEXT"),
        ("client_user_agent", "client_user_agent TEXT"),
        (
            "client_device_type",
            "client_device_type TEXT NOT NULL DEFAULT 'unknown'",
        ),
        ("client_os", "client_os TEXT"),
        ("client_browser", "client_browser TEXT"),
    ] {
        if !table_has_column(transaction, "auth_sessions", column)? {
            transaction.execute_batch(&format!(
                "ALTER TABLE auth_sessions ADD COLUMN {definition}"
            ))?;
        }
    }

    Ok(())
}

fn migration_022(transaction: &Transaction<'_>) -> Result<()> {
    if table_has_column(transaction, "auth_sessions", "last_connected_at")? {
        return Ok(());
    }
    transaction.execute_batch("ALTER TABLE auth_sessions ADD COLUMN last_connected_at TEXT")
}

fn migration_023(transaction: &Transaction<'_>) -> Result<()> {
    let _ = transaction
        .execute_batch("ALTER TABLE projection_threads ADD COLUMN latest_user_message_at TEXT");
    let _ = transaction.execute_batch(
        "ALTER TABLE projection_threads \
         ADD COLUMN pending_approval_count INTEGER NOT NULL DEFAULT 0",
    );
    let _ = transaction.execute_batch(
        "ALTER TABLE projection_threads \
         ADD COLUMN pending_user_input_count INTEGER NOT NULL DEFAULT 0",
    );
    let _ = transaction.execute_batch(
        "ALTER TABLE projection_threads \
         ADD COLUMN has_actionable_proposed_plan INTEGER NOT NULL DEFAULT 0",
    );
    Ok(())
}

fn migration_024(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        INSERT OR IGNORE INTO projection_pending_approvals (
          request_id,
          thread_id,
          turn_id,
          status,
          decision,
          created_at,
          resolved_at
        )
        SELECT
          requested.request_id,
          requested.thread_id,
          requested.turn_id,
          'pending',
          NULL,
          requested.created_at,
          NULL
        FROM (
          SELECT
            json_extract(payload_json, '$.requestId') AS request_id,
            thread_id,
            turn_id,
            created_at,
            ROW_NUMBER() OVER (
              PARTITION BY json_extract(payload_json, '$.requestId')
              ORDER BY created_at ASC, activity_id ASC
            ) AS row_number
          FROM projection_thread_activities
          WHERE kind = 'approval.requested'
            AND json_extract(payload_json, '$.requestId') IS NOT NULL
        ) AS requested
        WHERE requested.row_number = 1;

        WITH latest_resolutions AS (
          SELECT
            resolved.request_id,
            resolved.resolved_at,
            resolved.decision
          FROM (
            SELECT
              json_extract(payload_json, '$.requestId') AS request_id,
              created_at AS resolved_at,
              CASE
                WHEN json_extract(payload_json, '$.decision') IN (
                  'accept',
                  'acceptForSession',
                  'decline',
                  'cancel'
                )
                THEN json_extract(payload_json, '$.decision')
                ELSE NULL
              END AS decision,
              ROW_NUMBER() OVER (
                PARTITION BY json_extract(payload_json, '$.requestId')
                ORDER BY created_at DESC, activity_id DESC
              ) AS row_number
            FROM projection_thread_activities
            WHERE kind = 'approval.resolved'
              AND json_extract(payload_json, '$.requestId') IS NOT NULL
          ) AS resolved
          WHERE resolved.row_number = 1
        )
        UPDATE projection_pending_approvals
        SET
          status = 'resolved',
          decision = (
            SELECT latest_resolutions.decision
            FROM latest_resolutions
            WHERE latest_resolutions.request_id = projection_pending_approvals.request_id
          ),
          resolved_at = (
            SELECT latest_resolutions.resolved_at
            FROM latest_resolutions
            WHERE latest_resolutions.request_id = projection_pending_approvals.request_id
          )
        WHERE EXISTS (
          SELECT 1
          FROM latest_resolutions
          WHERE latest_resolutions.request_id = projection_pending_approvals.request_id
        );

        WITH latest_response_events AS (
          SELECT
            response.request_id,
            response.resolved_at,
            response.decision
          FROM (
            SELECT
              json_extract(payload_json, '$.requestId') AS request_id,
              occurred_at AS resolved_at,
              CASE
                WHEN json_extract(payload_json, '$.decision') IN (
                  'accept',
                  'acceptForSession',
                  'decline',
                  'cancel'
                )
                THEN json_extract(payload_json, '$.decision')
                ELSE NULL
              END AS decision,
              ROW_NUMBER() OVER (
                PARTITION BY json_extract(payload_json, '$.requestId')
                ORDER BY occurred_at DESC, sequence DESC
              ) AS row_number
            FROM orchestration_events
            WHERE event_type = 'thread.approval-response-requested'
              AND json_extract(payload_json, '$.requestId') IS NOT NULL
          ) AS response
          WHERE response.row_number = 1
        )
        UPDATE projection_pending_approvals
        SET
          status = 'resolved',
          decision = (
            SELECT latest_response_events.decision
            FROM latest_response_events
            WHERE latest_response_events.request_id = projection_pending_approvals.request_id
          ),
          resolved_at = (
            SELECT latest_response_events.resolved_at
            FROM latest_response_events
            WHERE latest_response_events.request_id = projection_pending_approvals.request_id
          )
        WHERE EXISTS (
          SELECT 1
          FROM latest_response_events
          WHERE latest_response_events.request_id = projection_pending_approvals.request_id
        );

        WITH latest_stale_failures AS (
          SELECT
            failure.request_id,
            failure.resolved_at
          FROM (
            SELECT
              json_extract(payload_json, '$.requestId') AS request_id,
              created_at AS resolved_at,
              ROW_NUMBER() OVER (
                PARTITION BY json_extract(payload_json, '$.requestId')
                ORDER BY created_at DESC, activity_id DESC
              ) AS row_number
            FROM projection_thread_activities
            WHERE kind = 'provider.approval.respond.failed'
              AND json_extract(payload_json, '$.requestId') IS NOT NULL
              AND (
                lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
                  LIKE '%stale pending approval request%'
                OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
                  LIKE '%unknown pending approval request%'
                OR lower(COALESCE(json_extract(payload_json, '$.detail'), ''))
                  LIKE '%unknown pending permission request%'
              )
          ) AS failure
          WHERE failure.row_number = 1
        )
        UPDATE projection_pending_approvals
        SET
          status = 'resolved',
          decision = NULL,
          resolved_at = (
            SELECT latest_stale_failures.resolved_at
            FROM latest_stale_failures
            WHERE latest_stale_failures.request_id = projection_pending_approvals.request_id
          )
        WHERE status = 'pending'
          AND EXISTS (
            SELECT 1
            FROM latest_stale_failures
            WHERE latest_stale_failures.request_id = projection_pending_approvals.request_id
          );

        UPDATE projection_threads
        SET
          latest_user_message_at = (
            SELECT MAX(message.created_at)
            FROM projection_thread_messages AS message
            WHERE message.thread_id = projection_threads.thread_id
              AND message.role = 'user'
          ),
          pending_approval_count = COALESCE((
            SELECT COUNT(*)
            FROM projection_pending_approvals
            WHERE projection_pending_approvals.thread_id = projection_threads.thread_id
              AND projection_pending_approvals.status = 'pending'
          ), 0),
          pending_user_input_count = COALESCE((
            WITH latest_user_input_states AS (
              SELECT
                latest.request_id,
                latest.kind,
                latest.detail
              FROM (
                SELECT
                  json_extract(activity.payload_json, '$.requestId') AS request_id,
                  activity.kind,
                  lower(COALESCE(json_extract(activity.payload_json, '$.detail'), '')) AS detail,
                  ROW_NUMBER() OVER (
                    PARTITION BY json_extract(activity.payload_json, '$.requestId')
                    ORDER BY activity.created_at DESC, activity.activity_id DESC
                  ) AS row_number
                FROM projection_thread_activities AS activity
                WHERE activity.thread_id = projection_threads.thread_id
                  AND json_extract(activity.payload_json, '$.requestId') IS NOT NULL
                  AND activity.kind IN (
                    'user-input.requested',
                    'user-input.resolved',
                    'provider.user-input.respond.failed'
                  )
              ) AS latest
              WHERE latest.row_number = 1
            )
            SELECT COUNT(*)
            FROM latest_user_input_states
            WHERE latest_user_input_states.kind = 'user-input.requested'
              OR (
                latest_user_input_states.kind = 'provider.user-input.respond.failed'
                AND latest_user_input_states.detail NOT LIKE '%stale pending user-input request%'
                AND latest_user_input_states.detail NOT LIKE '%unknown pending user-input request%'
              )
          ), 0),
          has_actionable_proposed_plan = COALESCE((
            SELECT CASE
              WHEN projection_threads.latest_turn_id IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM projection_thread_proposed_plans AS latest_turn_plan_exists
                  WHERE latest_turn_plan_exists.thread_id = projection_threads.thread_id
                    AND latest_turn_plan_exists.turn_id = projection_threads.latest_turn_id
                )
                THEN CASE
                  WHEN (
                    SELECT latest_turn_plan.implemented_at
                    FROM projection_thread_proposed_plans AS latest_turn_plan
                    WHERE latest_turn_plan.thread_id = projection_threads.thread_id
                      AND latest_turn_plan.turn_id = projection_threads.latest_turn_id
                    ORDER BY latest_turn_plan.updated_at DESC, latest_turn_plan.plan_id DESC
                    LIMIT 1
                  ) IS NULL
                    THEN 1
                    ELSE 0
                  END
              WHEN EXISTS (
                SELECT 1
                FROM projection_thread_proposed_plans AS any_plan
                WHERE any_plan.thread_id = projection_threads.thread_id
              )
                THEN CASE
                  WHEN (
                    SELECT latest_plan.implemented_at
                    FROM projection_thread_proposed_plans AS latest_plan
                    WHERE latest_plan.thread_id = projection_threads.thread_id
                    ORDER BY latest_plan.updated_at DESC, latest_plan.plan_id DESC
                    LIMIT 1
                  ) IS NULL
                    THEN 1
                    ELSE 0
                  END
              ELSE 0
            END
          ), 0);
        "#,
    )
}

fn migration_025(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        DELETE FROM projection_pending_approvals
        WHERE NOT EXISTS (
          SELECT 1
          FROM projection_thread_activities AS activity
          WHERE activity.kind = 'approval.requested'
            AND json_extract(activity.payload_json, '$.requestId')
              = projection_pending_approvals.request_id
        );

        UPDATE projection_threads
        SET pending_approval_count = COALESCE((
          SELECT COUNT(*)
          FROM projection_pending_approvals
          WHERE projection_pending_approvals.thread_id = projection_threads.thread_id
            AND projection_pending_approvals.status = 'pending'
        ), 0);
        "#,
    )
}

fn migration_026(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        UPDATE projection_threads
        SET model_selection_json = json_set(
          model_selection_json,
          '$.options',
          (
            SELECT json_group_array(
              json_object(
                'id', key,
                'value',
                CASE type
                  WHEN 'true' THEN json('true')
                  WHEN 'false' THEN json('false')
                  ELSE atom
                END
              )
            )
            FROM json_each(json_extract(model_selection_json, '$.options'))
            WHERE (type = 'text' AND trim(coalesce(atom, '')) != '')
               OR type IN ('true', 'false')
          )
        )
        WHERE model_selection_json IS NOT NULL
          AND json_type(model_selection_json, '$.options') = 'object';

        UPDATE projection_projects
        SET default_model_selection_json = json_set(
          default_model_selection_json,
          '$.options',
          (
            SELECT json_group_array(
              json_object(
                'id', key,
                'value',
                CASE type
                  WHEN 'true' THEN json('true')
                  WHEN 'false' THEN json('false')
                  ELSE atom
                END
              )
            )
            FROM json_each(json_extract(default_model_selection_json, '$.options'))
            WHERE (type = 'text' AND trim(coalesce(atom, '')) != '')
               OR type IN ('true', 'false')
          )
        )
        WHERE default_model_selection_json IS NOT NULL
          AND json_type(default_model_selection_json, '$.options') = 'object';

        UPDATE orchestration_events
        SET payload_json = json_set(
          payload_json,
          '$.modelSelection.options',
          (
            SELECT json_group_array(
              json_object(
                'id', key,
                'value',
                CASE type
                  WHEN 'true' THEN json('true')
                  WHEN 'false' THEN json('false')
                  ELSE atom
                END
              )
            )
            FROM json_each(json_extract(payload_json, '$.modelSelection.options'))
            WHERE (type = 'text' AND trim(coalesce(atom, '')) != '')
               OR type IN ('true', 'false')
          )
        )
        WHERE event_type IN (
          'thread.created',
          'thread.meta-updated',
          'thread.turn-start-requested'
        )
          AND json_type(payload_json, '$.modelSelection.options') = 'object';

        UPDATE orchestration_events
        SET payload_json = json_set(
          payload_json,
          '$.defaultModelSelection.options',
          (
            SELECT json_group_array(
              json_object(
                'id', key,
                'value',
                CASE type
                  WHEN 'true' THEN json('true')
                  WHEN 'false' THEN json('false')
                  ELSE atom
                END
              )
            )
            FROM json_each(json_extract(payload_json, '$.defaultModelSelection.options'))
            WHERE (type = 'text' AND trim(coalesce(atom, '')) != '')
               OR type IN ('true', 'false')
          )
        )
        WHERE event_type IN ('project.created', 'project.meta-updated')
          AND json_type(payload_json, '$.defaultModelSelection.options') = 'object';
        "#,
    )
}

fn migration_027(transaction: &Transaction<'_>) -> Result<()> {
    if !table_has_column(
        transaction,
        "provider_session_runtime",
        "provider_instance_id",
    )? {
        transaction.execute_batch(
            "ALTER TABLE provider_session_runtime ADD COLUMN provider_instance_id TEXT",
        )?;
    }

    transaction.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_provider_session_runtime_instance
        ON provider_session_runtime(provider_instance_id);
        "#,
    )
}

fn migration_028(transaction: &Transaction<'_>) -> Result<()> {
    if !table_has_column(
        transaction,
        "projection_thread_sessions",
        "provider_instance_id",
    )? {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_sessions ADD COLUMN provider_instance_id TEXT",
        )?;
    }

    transaction.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_projection_thread_sessions_instance
        ON projection_thread_sessions(provider_instance_id);
        "#,
    )
}

fn migration_029(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_thread_sequence_created_id
        ON projection_thread_activities(thread_id, sequence, created_at, activity_id);

        CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_thread_created_id
        ON projection_thread_messages(thread_id, created_at, message_id);
        "#,
    )
}

fn migration_030(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_projection_threads_shell_active
        ON projection_threads(deleted_at, archived_at, project_id, created_at, thread_id);

        CREATE INDEX IF NOT EXISTS idx_projection_threads_shell_archived
        ON projection_threads(deleted_at, archived_at, project_id, thread_id);
        "#,
    )
}

fn migration_031(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        DROP TABLE IF EXISTS auth_pairing_links;
        DROP TABLE IF EXISTS auth_sessions;

        CREATE TABLE auth_pairing_links (
          id TEXT PRIMARY KEY,
          credential TEXT NOT NULL UNIQUE,
          method TEXT NOT NULL,
          scopes TEXT NOT NULL,
          subject TEXT NOT NULL,
          label TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          revoked_at TEXT
        );

        CREATE INDEX idx_auth_pairing_links_active
        ON auth_pairing_links(revoked_at, consumed_at, expires_at);

        CREATE TABLE auth_sessions (
          session_id TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          scopes TEXT NOT NULL,
          method TEXT NOT NULL,
          client_label TEXT,
          client_ip_address TEXT,
          client_user_agent TEXT,
          client_device_type TEXT NOT NULL DEFAULT 'unknown',
          client_os TEXT,
          client_browser TEXT,
          issued_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_connected_at TEXT,
          revoked_at TEXT
        );

        CREATE INDEX idx_auth_sessions_active
        ON auth_sessions(revoked_at, expires_at, issued_at);
        "#,
    )
}

fn migration_032(transaction: &Transaction<'_>) -> Result<()> {
    if table_has_column(transaction, "auth_pairing_links", "proof_key_thumbprint")? {
        return Ok(());
    }
    transaction.execute_batch("ALTER TABLE auth_pairing_links ADD COLUMN proof_key_thumbprint TEXT")
}

fn migration_033(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_threads
        ADD COLUMN kind TEXT NOT NULL DEFAULT 'workspace';

        UPDATE projection_threads
        SET kind = 'workspace'
        WHERE kind IS NULL;
        "#,
    )
}

fn migration_034(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE activity_scopes (
          scope_id TEXT PRIMARY KEY NOT NULL,
          source_kind TEXT NOT NULL CHECK(source_kind IN ('thread', 'terminal')),
          thread_id TEXT NOT NULL,
          terminal_id TEXT,
          generation_id TEXT NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK(is_current IN (0, 1)),
          provider_name TEXT NOT NULL,
          provider_instance_id TEXT,
          capabilities_json TEXT NOT NULL,
          observation_state TEXT NOT NULL,
          section_health_json TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX idx_activity_scopes_one_current
          ON activity_scopes(thread_id, source_kind, COALESCE(terminal_id, ''))
          WHERE is_current = 1;
        CREATE INDEX idx_activity_scopes_lookup
          ON activity_scopes(thread_id, source_kind, terminal_id, is_current, updated_at DESC);
        CREATE INDEX idx_activity_scopes_current_terminal_owner
          ON activity_scopes(terminal_id, thread_id)
          WHERE source_kind = 'terminal' AND is_current = 1;

        CREATE TABLE activity_records (
          scope_id TEXT NOT NULL REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          record_kind TEXT NOT NULL CHECK(record_kind IN ('actor', 'workItem')),
          record_id TEXT NOT NULL,
          parent_actor_id TEXT,
          owner_actor_id TEXT,
          status TEXT NOT NULL,
          native_sort_key TEXT NOT NULL,
          summary_json TEXT NOT NULL,
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          terminal_at TEXT,
          PRIMARY KEY(scope_id, record_kind, record_id)
        );
        CREATE INDEX idx_activity_records_roster
          ON activity_records(scope_id, record_kind, status, updated_at DESC, record_id DESC);

        CREATE TABLE activity_entries (
          scope_id TEXT NOT NULL REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          entry_id TEXT NOT NULL,
          owner_kind TEXT NOT NULL CHECK(owner_kind IN ('actor', 'workItem')),
          owner_id TEXT NOT NULL,
          native_sort_key TEXT NOT NULL,
          entry_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(scope_id, entry_id)
        );
        CREATE INDEX idx_activity_entries_detail
          ON activity_entries(scope_id, owner_kind, owner_id, created_at DESC, entry_id DESC);

        CREATE TABLE activity_journal (
          scope_id TEXT NOT NULL REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          native_event_key TEXT NOT NULL,
          delta_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(scope_id, revision),
          UNIQUE(scope_id, native_event_key)
        );
        "#,
    )
}

fn migration_035(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        ALTER TABLE activity_journal RENAME TO activity_journal_v34;

        CREATE TABLE activity_journal (
          scope_id TEXT NOT NULL REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          event_key_namespace TEXT NOT NULL
            CHECK(event_key_namespace IN ('legacy', 'canonical')),
          native_event_key TEXT NOT NULL,
          delta_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(scope_id, revision),
          UNIQUE(scope_id, event_key_namespace, native_event_key)
        );

        INSERT INTO activity_journal (
          scope_id,
          revision,
          event_key_namespace,
          native_event_key,
          delta_json,
          created_at
        )
        SELECT
          scope_id,
          revision,
          'legacy',
          native_event_key,
          delta_json,
          created_at
        FROM activity_journal_v34;

        DROP TABLE activity_journal_v34;
        "#,
    )
}

fn migration_036(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE activity_event_idempotency (
          scope_id TEXT NOT NULL REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          native_event_key TEXT NOT NULL,
          revision INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(scope_id, native_event_key)
        );
        CREATE INDEX idx_activity_event_idempotency_retention
          ON activity_event_idempotency(scope_id, revision ASC);

        INSERT OR IGNORE INTO activity_event_idempotency (
          scope_id, native_event_key, revision, created_at
        )
        SELECT scope_id, native_event_key, revision, created_at
        FROM activity_journal
        WHERE event_key_namespace = 'canonical';
        "#,
    )
}

fn migration_037(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE activity_entry_owners (
          scope_id TEXT NOT NULL REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          owner_kind TEXT NOT NULL CHECK(owner_kind IN ('actor', 'workItem')),
          owner_id TEXT NOT NULL,
          entry_count INTEGER NOT NULL CHECK(entry_count >= 0),
          PRIMARY KEY(scope_id, owner_kind, owner_id)
        );
        CREATE INDEX idx_activity_entry_owners_retention
          ON activity_entry_owners(scope_id, entry_count DESC, owner_kind, owner_id);

        INSERT INTO activity_entry_owners (scope_id, owner_kind, owner_id, entry_count)
        SELECT scope_id, owner_kind, owner_id, COUNT(*)
        FROM activity_entries
        GROUP BY scope_id, owner_kind, owner_id;
        "#,
    )
}

fn migration_038(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE activity_record_retention_counts (
          scope_id TEXT PRIMARY KEY REFERENCES activity_scopes(scope_id) ON DELETE CASCADE,
          record_count INTEGER NOT NULL CHECK(record_count >= 0)
        );
        CREATE INDEX idx_activity_records_retention_candidates
          ON activity_records(scope_id, terminal_at ASC, updated_at ASC, record_kind, record_id)
          WHERE status IN ('completed', 'failed', 'cancelled', 'interrupted');

        INSERT INTO activity_record_retention_counts (scope_id, record_count)
        SELECT scope_id, COUNT(*)
        FROM activity_records
        GROUP BY scope_id;
        "#,
    )
}

fn migration_039(transaction: &Transaction<'_>) -> Result<()> {
    if !table_has_column(transaction, "orchestration_command_receipts", "command_id")? {
        return Ok(());
    }

    transaction.execute_batch(
        r#"
        ALTER TABLE orchestration_command_receipts ADD COLUMN payload_digest TEXT;

        CREATE TABLE provider_turn_outbox (
          command_id TEXT PRIMARY KEY
            REFERENCES orchestration_command_receipts(command_id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          provider_instance_id TEXT NOT NULL,
          provider_kind TEXT NOT NULL,
          provider_session_id TEXT,
          delivery_key TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending', 'sending', 'delivered', 'uncertain', 'dismissed', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_provider_turn_outbox_thread_state
          ON provider_turn_outbox(thread_id, state, created_at, command_id);
        CREATE UNIQUE INDEX idx_provider_turn_outbox_message
          ON provider_turn_outbox(message_id);

        CREATE TABLE orchestration_attachment_refs (
          command_id TEXT NOT NULL
            REFERENCES orchestration_command_receipts(command_id) ON DELETE CASCADE,
          attachment_id TEXT NOT NULL,
          content_digest TEXT,
          size_bytes INTEGER NOT NULL,
          PRIMARY KEY (command_id, attachment_id)
        );
        CREATE INDEX idx_orchestration_attachment_refs_attachment
          ON orchestration_attachment_refs(attachment_id);

        ALTER TABLE projection_thread_messages ADD COLUMN delivery_state TEXT;
        ALTER TABLE projection_thread_messages ADD COLUMN delivery_provider TEXT;
        ALTER TABLE projection_thread_messages ADD COLUMN delivery_detail TEXT;
        "#,
    )?;

    let legacy_refs: Vec<(String, String, i64)> = {
        let mut statement = transaction.prepare(
            "SELECT command_id, payload_json FROM orchestration_events
             WHERE event_type = 'thread.message-sent' AND command_id IS NOT NULL
               AND json_extract(payload_json, '$.role') = 'user'",
        )?;
        let mut rows = statement.query([])?;
        let mut refs = Vec::new();
        while let Some(row) = rows.next()? {
            let command_id: String = row.get(0)?;
            let payload_json: String = row.get(1)?;
            let payload: serde_json::Value =
                serde_json::from_str(&payload_json).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?;
            let Some(attachments) = payload.get("attachments") else {
                continue;
            };
            if attachments.is_null() {
                continue;
            }
            let attachments = attachments.as_array().ok_or_else(|| {
                rusqlite::Error::InvalidParameterName(
                    "legacy thread.message-sent attachments must be an array".to_owned(),
                )
            })?;
            for attachment in attachments {
                let attachment_id = attachment
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| {
                        rusqlite::Error::InvalidParameterName(
                            "legacy attachment is missing string id".to_owned(),
                        )
                    })?;
                let size_bytes = attachment
                    .get("sizeBytes")
                    .and_then(serde_json::Value::as_i64)
                    .filter(|size| *size >= 0)
                    .ok_or_else(|| {
                        rusqlite::Error::InvalidParameterName(
                            "legacy attachment is missing non-negative integer sizeBytes"
                                .to_owned(),
                        )
                    })?;
                refs.push((command_id.clone(), attachment_id.to_owned(), size_bytes));
            }
        }
        refs
    };

    for (command_id, attachment_id, size_bytes) in legacy_refs {
        transaction.execute(
            "INSERT OR IGNORE INTO orchestration_attachment_refs \
             (command_id, attachment_id, content_digest, size_bytes) VALUES (?, ?, NULL, ?)",
            rusqlite::params![command_id, attachment_id, size_bytes],
        )?;
    }
    Ok(())
}

fn migration_040(transaction: &Transaction<'_>) -> Result<()> {
    if !table_has_column(transaction, "projection_projects", "project_id")?
        || table_has_column(
            transaction,
            "projection_projects",
            "worktree_discovery_json",
        )?
    {
        return Ok(());
    }
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_projects
        ADD COLUMN worktree_discovery_json TEXT NOT NULL
        DEFAULT '{"visibility":"hidden","initialPromptDismissedAt":null,"baselinePaths":[]}';
        "#,
    )
}

fn migration_041(transaction: &Transaction<'_>) -> Result<()> {
    if !table_has_column(transaction, "projection_projects", "project_id")?
        || table_has_column(
            transaction,
            "projection_projects",
            "worktree_repository_key",
        )?
    {
        return Ok(());
    }
    transaction.execute_batch(
        r#"
        ALTER TABLE projection_projects
        ADD COLUMN worktree_repository_key TEXT;
        "#,
    )
}

fn migration_042(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS project_worktree_repository_pins (
          project_id TEXT PRIMARY KEY NOT NULL,
          repository_key TEXT NOT NULL
        );
        "#,
    )?;
    if table_has_column(
        transaction,
        "projection_projects",
        "worktree_repository_key",
    )? {
        transaction.execute_batch(
            r#"
            INSERT OR IGNORE INTO project_worktree_repository_pins (project_id, repository_key)
            SELECT project_id, worktree_repository_key
            FROM projection_projects
            WHERE worktree_repository_key IS NOT NULL;
            "#,
        )?;
    }
    Ok(())
}

fn migration_043(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE worktree_removal_receipts (
          owner_thread_id TEXT PRIMARY KEY,
          project_cwd TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          identity_nonce TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('prepared', 'removed')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_worktree_removal_receipts_path
          ON worktree_removal_receipts(project_cwd, worktree_path, state);
        "#,
    )
}

fn migration_044(transaction: &Transaction<'_>) -> Result<()> {
    // `last_error` alone cannot say who reported the failure: it carries both a
    // provider's own message and BiBCode's restart notice. The class travels
    // beside it so the UI can attribute the error instead of guessing.
    // Guarded the same way as migration 028: a database restored from a
    // trusted-ledger path may not carry this rebuildable projection table, and
    // an unconditional ALTER would fail the whole migration.
    if table_exists(transaction, "projection_thread_sessions")?
        && !table_has_column(
            transaction,
            "projection_thread_sessions",
            "last_error_class",
        )?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_sessions ADD COLUMN last_error_class TEXT",
        )?;
    }
    Ok(())
}

fn migration_045(transaction: &Transaction<'_>) -> Result<()> {
    // A delivery the provider refused, or one whose fate is unknown, was only
    // visible inside the open chat. Deriving it onto the thread shell lets the
    // sidebar show it, and because it is recomputed from the outbox on every
    // delivery transition it clears itself on retry, dismissal or success.
    // Guarded like 044: a trusted-ledger restore may not carry this rebuildable
    // projection table.
    if table_exists(transaction, "projection_threads")? {
        if !table_has_column(
            transaction,
            "projection_threads",
            "unresolved_delivery_state",
        )? {
            transaction.execute_batch(
                "ALTER TABLE projection_threads ADD COLUMN unresolved_delivery_state TEXT",
            )?;
        }
        if !table_has_column(
            transaction,
            "projection_threads",
            "unresolved_delivery_detail",
        )? {
            transaction.execute_batch(
                "ALTER TABLE projection_threads ADD COLUMN unresolved_delivery_detail TEXT",
            )?;
        }
    }
    Ok(())
}

fn migration_046(transaction: &Transaction<'_>) -> Result<()> {
    for table in ["auth_pairing_links", "auth_sessions"] {
        if !table_exists(transaction, table)? {
            continue;
        }
        for (column, definition) in [("reach", "reach TEXT"), ("off_host", "off_host INTEGER")] {
            if !table_has_column(transaction, table, column)? {
                transaction
                    .execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {definition}"))?;
            }
        }
    }
    Ok(())
}

fn migration_047(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS auth_pairing_offer_idempotency (
            principal_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            input_fingerprint TEXT NOT NULL,
            pairing_id TEXT,
            result_json TEXT,
            expires_at TEXT NOT NULL,
            cancelled_at TEXT,
            PRIMARY KEY (principal_id, idempotency_key),
            FOREIGN KEY (pairing_id) REFERENCES auth_pairing_links(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auth_pairing_offer_idempotency_expiry
            ON auth_pairing_offer_idempotency(expires_at);",
    )?;
    Ok(())
}

fn migration_048(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS auth_authority_state (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
            revision INTEGER NOT NULL CHECK (revision >= 0)
        );
        INSERT OR IGNORE INTO auth_authority_state (singleton, revision) VALUES (1, 0);",
    )?;
    Ok(())
}

fn migration_049(transaction: &Transaction<'_>) -> Result<()> {
    if table_exists(transaction, "auth_sessions")?
        && !table_has_column(transaction, "auth_sessions", "delivery_state")?
    {
        transaction.execute_batch(
            "ALTER TABLE auth_sessions
             ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'active';",
        )?;
    }
    Ok(())
}

fn migration_050(transaction: &Transaction<'_>) -> Result<()> {
    if !table_exists(transaction, "provider_turn_outbox")? {
        return Ok(());
    }
    transaction.execute_batch(
        "CREATE TABLE provider_turn_outbox_queued (
           command_id TEXT PRIMARY KEY REFERENCES orchestration_command_receipts(command_id) ON DELETE CASCADE,
           thread_id TEXT NOT NULL,
           message_id TEXT NOT NULL,
           provider_instance_id TEXT NOT NULL,
           provider_kind TEXT NOT NULL,
           provider_session_id TEXT,
           delivery_key TEXT NOT NULL,
           payload_json TEXT NOT NULL,
           state TEXT NOT NULL CHECK(state IN ('queued', 'pending', 'sending', 'delivered', 'uncertain', 'dismissed', 'failed')),
           attempts INTEGER NOT NULL DEFAULT 0,
           last_error TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           mode TEXT NOT NULL DEFAULT 'start' CHECK(mode IN ('start', 'steer')),
           held INTEGER NOT NULL DEFAULT 0
         );
         INSERT INTO provider_turn_outbox_queued
           (command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at)
           SELECT command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at FROM provider_turn_outbox;
         DROP TABLE provider_turn_outbox;
         ALTER TABLE provider_turn_outbox_queued RENAME TO provider_turn_outbox;
         CREATE INDEX idx_provider_turn_outbox_thread_state ON provider_turn_outbox(thread_id, state, created_at, command_id);
         CREATE UNIQUE INDEX idx_provider_turn_outbox_message ON provider_turn_outbox(message_id);
         ALTER TABLE projection_thread_messages ADD COLUMN delivery_mode TEXT;
         ALTER TABLE projection_thread_messages ADD COLUMN delivery_held INTEGER;",
    )?;
    Ok(())
}

fn migration_051(transaction: &Transaction<'_>) -> Result<()> {
    if table_exists(transaction, "provider_turn_outbox")?
        && !table_has_column(transaction, "provider_turn_outbox", "failure_reason")?
    {
        transaction
            .execute_batch("ALTER TABLE provider_turn_outbox ADD COLUMN failure_reason TEXT;")?;
    }
    if table_exists(transaction, "projection_thread_messages")?
        && !table_has_column(transaction, "projection_thread_messages", "delivery_reason")?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_messages ADD COLUMN delivery_reason TEXT;",
        )?;
    }
    if table_exists(transaction, "projection_thread_messages")?
        && !table_has_column(
            transaction,
            "projection_thread_messages",
            "delivery_provider_instance_id",
        )?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_messages ADD COLUMN delivery_provider_instance_id TEXT;",
        )?;
    }
    Ok(())
}

fn migration_052(transaction: &Transaction<'_>) -> Result<()> {
    if table_exists(transaction, "projection_projects")?
        && !table_has_column(
            transaction,
            "projection_projects",
            "repository_identity_json",
        )?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_projects ADD COLUMN repository_identity_json TEXT;",
        )?;
    }
    Ok(())
}

fn migration_053(transaction: &Transaction<'_>) -> Result<()> {
    transaction.execute_batch(
        r#"
        CREATE TABLE pull_request_snapshots (
          host TEXT NOT NULL,
          project TEXT NOT NULL,
          kind TEXT NOT NULL,
          key TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          payload BLOB NOT NULL,
          observed_at_ms INTEGER NOT NULL,
          generation INTEGER NOT NULL,
          PRIMARY KEY (host, project, kind, key)
        );
        "#,
    )
}

fn migration_054(transaction: &Transaction<'_>) -> Result<()> {
    // A panel thread records its host thread so every client can open it as a
    // tab under that host. Guarded like 045: a trusted-ledger restore may not
    // carry this rebuildable projection table.
    if table_exists(transaction, "projection_threads")?
        && !table_has_column(transaction, "projection_threads", "host_thread_id")?
    {
        transaction
            .execute_batch("ALTER TABLE projection_threads ADD COLUMN host_thread_id TEXT;")?;
    }
    Ok(())
}

fn migration_055(transaction: &Transaction<'_>) -> Result<()> {
    // Provider reasoning (Claude thinking, Codex reasoning summaries) has its own table, so no
    // message query, handoff or turn pointer can pick it up as assistant text (#173). The
    // partial index serves the sweeps that settle rows a provider left streaming.
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS projection_thread_reasoning (
          reasoning_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          text TEXT NOT NULL,
          is_streaming INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_projection_thread_reasoning_thread_created
        ON projection_thread_reasoning(thread_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_projection_thread_reasoning_streaming
        ON projection_thread_reasoning(thread_id) WHERE is_streaming = 1;
        "#,
    )
}

fn migration_056(transaction: &Transaction<'_>) -> Result<()> {
    // The durable record of each conversation compaction: the source of truth for an unsettled
    // one, which holds the thread's deliveries, as the outbox is for the queue. A failed message
    // is recovered at most once, and a guarded delivery compacted at most once.
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS thread_compactions (
          compaction_id TEXT PRIMARY KEY NOT NULL,
          thread_id TEXT NOT NULL,
          trigger TEXT NOT NULL,
          state TEXT NOT NULL,
          stop_requested INTEGER NOT NULL DEFAULT 0,
          provider_instance_id TEXT NOT NULL,
          provider_kind TEXT NOT NULL,
          conversation_id TEXT,
          turn_id TEXT,
          failed_message_id TEXT UNIQUE,
          guarded_delivery_command_id TEXT UNIQUE,
          resend_message_id TEXT,
          detail TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_thread_compactions_thread_state
          ON thread_compactions(thread_id, state);
        "#,
    )?;
    // Guarded like 054: a trusted-ledger restore may not carry these rebuildable projections.
    if table_exists(transaction, "projection_thread_messages")?
        && !table_has_column(
            transaction,
            "projection_thread_messages",
            "resend_of_message_id",
        )?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_messages ADD COLUMN resend_of_message_id TEXT;",
        )?;
    }
    if table_exists(transaction, "projection_threads")?
        && !table_has_column(transaction, "projection_threads", "compaction_json")?
    {
        transaction
            .execute_batch("ALTER TABLE projection_threads ADD COLUMN compaction_json TEXT;")?;
    }
    Ok(())
}

fn migration_057(transaction: &Transaction<'_>) -> Result<()> {
    // The left panel's agent status (#187): when the provider last showed progress on a thread,
    // and its pending-question count, which earlier builds reset to 0 on every thread event.
    if !table_exists(transaction, "projection_threads")? {
        return Ok(());
    }
    if !table_has_column(transaction, "projection_threads", "last_activity_at")? {
        transaction
            .execute_batch("ALTER TABLE projection_threads ADD COLUMN last_activity_at TEXT;")?;
    }
    if table_exists(transaction, "orchestration_events")? {
        // Existing threads age from their latest provider event, so a long-silent one reads
        // stale at once instead of fresh for another 30 minutes.
        transaction.execute_batch(
            "UPDATE projection_threads SET last_activity_at = (
               SELECT MAX(event.occurred_at) FROM orchestration_events AS event
                WHERE event.aggregate_kind = 'thread'
                  AND event.stream_id = projection_threads.thread_id
                  AND event.actor_kind = 'provider'
             ) WHERE last_activity_at IS NULL;",
        )?;
    }
    // Startup then expires the recounted questions and approvals that no live session holds
    // (`OrchestrationEngine::expire_requests_of_settled_sessions`), as ordinary activities.
    if table_exists(transaction, "projection_thread_activities")? {
        let open =
            super::repositories::open_user_input_requests_sql("projection_threads.thread_id");
        transaction.execute_batch(&format!(
            "UPDATE projection_threads SET pending_user_input_count = (SELECT COUNT(*) FROM ({open}));"
        ))?;
    }
    Ok(())
}

fn migration_058(transaction: &Transaction<'_>) -> Result<()> {
    // Outside agents over MCP (#139): the access ceiling an `mcp-client` pairing link carries
    // into its session, and the first commands of each retryable tool call, so a retry
    // dispatches the same payloads and command admission replays them by receipt.
    for table in ["auth_pairing_links", "auth_sessions"] {
        if table_exists(transaction, table)? && !table_has_column(transaction, table, "mcp_access")?
        {
            transaction
                .execute_batch(&format!("ALTER TABLE {table} ADD COLUMN mcp_access TEXT;"))?;
        }
    }
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS mcp_tool_requests (
           session_id TEXT NOT NULL,
           client_request_id TEXT NOT NULL,
           tool TEXT NOT NULL,
           arguments_digest TEXT NOT NULL,
           commands_json TEXT NOT NULL,
           created_at TEXT NOT NULL,
           PRIMARY KEY (session_id, client_request_id)
         );
         CREATE INDEX IF NOT EXISTS idx_mcp_tool_requests_created_at
           ON mcp_tool_requests(created_at);",
    )?;
    Ok(())
}

fn migration_059(transaction: &Transaction<'_>) -> Result<()> {
    // Recorded outcomes for MCP tools whose RPCs carry no command receipt (#139, C4). A
    // slice-1 row reads as `commands` and keeps its receipt replay; a recorded call's row goes
    // `running`, then `done`, `failed` or `unknown`, with the bounded tool result.
    if table_exists(transaction, "mcp_tool_requests")? {
        if !table_has_column(transaction, "mcp_tool_requests", "state")? {
            transaction.execute_batch(
                "ALTER TABLE mcp_tool_requests ADD COLUMN state TEXT NOT NULL DEFAULT 'commands';",
            )?;
        }
        if !table_has_column(transaction, "mcp_tool_requests", "outcome_json")? {
            transaction
                .execute_batch("ALTER TABLE mcp_tool_requests ADD COLUMN outcome_json TEXT;")?;
        }
    }
    Ok(())
}

fn migration_060(transaction: &Transaction<'_>) -> Result<()> {
    // Who acted (#139, slice X1): the outside agent behind a user message, a message's source
    // thread (a panel's provenance), and the agent and purpose behind a thread it created; the
    // session's access before a person took it over, so Hand back restores exactly that; and
    // one content-free row per mutating MCP tool call.
    for (table, column) in [
        ("projection_thread_messages", "actor_json"),
        ("projection_thread_messages", "source_thread_id"),
        ("projection_threads", "requester_json"),
        ("auth_sessions", "mcp_access_hand_back"),
    ] {
        if table_exists(transaction, table)? && !table_has_column(transaction, table, column)? {
            transaction.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} TEXT;"))?;
        }
    }
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS mcp_activity (
           activity_id INTEGER PRIMARY KEY AUTOINCREMENT,
           occurred_at TEXT NOT NULL,
           session_id TEXT NOT NULL,
           label TEXT,
           tool TEXT NOT NULL,
           thread_id TEXT,
           outcome TEXT NOT NULL,
           target_json TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_mcp_activity_occurred_at
           ON mcp_activity(occurred_at);",
    )?;
    // The running turns an agent started, which keep it active and which Stop interrupts:
    // only running turns are indexed, so the lookup reads those and nothing else.
    if table_exists(transaction, "projection_turns")? {
        transaction.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_projection_turns_running
               ON projection_turns(thread_id, turn_id) WHERE state = 'running';",
        )?;
    }
    // `changes_since` (slice X3) maps a session update by the thread's previous one; this
    // seeks it directly instead of walking every event between the two. Partial, so only
    // session updates pay for it on write. A database that already ran 60 just lacks it.
    if table_exists(transaction, "orchestration_events")? {
        transaction.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_orch_events_thread_session_updates
               ON orchestration_events(aggregate_kind, stream_id, event_type, sequence)
               WHERE event_type = 'thread.session-set';",
        )?;
    }
    Ok(())
}

fn migration_061(transaction: &Transaction<'_>) -> Result<()> {
    // Outbound webhooks (#139, slice X8): each endpoint (its secret lives in the secret store,
    // never here), the durable delivery queue and log, and the dispatcher's positions in its
    // sources (the change feed's cursor and the last findings delivered).
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS webhook_endpoints (
           endpoint_id TEXT PRIMARY KEY NOT NULL,
           name TEXT NOT NULL,
           url TEXT NOT NULL,
           enabled INTEGER NOT NULL DEFAULT 1,
           event_types_json TEXT NOT NULL,
           project_id TEXT,
           paired_session_id TEXT,
           consecutive_failures INTEGER NOT NULL DEFAULT 0,
           disabled_reason TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           revision INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS webhook_deliveries (
           sequence INTEGER PRIMARY KEY AUTOINCREMENT,
           delivery_id TEXT NOT NULL UNIQUE,
           endpoint_id TEXT NOT NULL,
           event_id TEXT NOT NULL,
           event_type TEXT NOT NULL,
           body TEXT NOT NULL,
           state TEXT NOT NULL,
           attempts INTEGER NOT NULL DEFAULT 0,
           next_attempt_ms INTEGER NOT NULL,
           last_status INTEGER,
           last_error TEXT,
           latency_ms INTEGER,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           endpoint_revision INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
           ON webhook_deliveries(state, next_attempt_ms);
         CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint
           ON webhook_deliveries(endpoint_id, sequence);
         CREATE TABLE IF NOT EXISTS webhook_state (
           key TEXT PRIMARY KEY NOT NULL,
           value TEXT NOT NULL
         );",
    )?;
    ensure_webhook_revisions(transaction)
}

fn migration_062(transaction: &Transaction<'_>) -> Result<()> {
    // Remote Streamable HTTP with MCP OAuth (#139, slice R): dynamically registered public
    // clients, the pending authorizations a person approves in BiBCode (codes and the status
    // cookie are stored only as hashes), the single-use refresh tokens of each grant, and the
    // resource (`<origin>/mcp`) an OAuth session is bound to. Its own times are epoch
    // milliseconds, so expiry and pruning compare numbers.
    if table_exists(transaction, "auth_sessions")?
        && !table_has_column(transaction, "auth_sessions", "mcp_resource")?
    {
        transaction.execute_batch("ALTER TABLE auth_sessions ADD COLUMN mcp_resource TEXT;")?;
    }
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
           client_id TEXT PRIMARY KEY NOT NULL,
           client_name TEXT NOT NULL,
           redirect_uris_json TEXT NOT NULL,
           source_key TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           approved_at INTEGER,
           last_used_at INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_mcp_oauth_clients_source
           ON mcp_oauth_clients(source_key, created_at);
         CREATE TABLE IF NOT EXISTS mcp_oauth_authorizations (
           id TEXT PRIMARY KEY NOT NULL,
           user_code TEXT NOT NULL UNIQUE,
           client_id TEXT NOT NULL,
           redirect_uri TEXT NOT NULL,
           code_challenge TEXT NOT NULL,
           state TEXT,
           resource TEXT NOT NULL,
           scopes TEXT NOT NULL,
           origin TEXT NOT NULL,
           source_key TEXT NOT NULL,
           status_cookie_hash TEXT NOT NULL,
           status TEXT NOT NULL,
           approved_access TEXT,
           approved_scopes TEXT,
           code_hash TEXT UNIQUE,
           code_expires_at INTEGER,
           session_id TEXT,
           created_at INTEGER NOT NULL,
           expires_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_mcp_oauth_authorizations_status
           ON mcp_oauth_authorizations(status, created_at);
         CREATE TABLE IF NOT EXISTS mcp_oauth_refresh_tokens (
           token_hash TEXT PRIMARY KEY NOT NULL,
           session_id TEXT NOT NULL,
           client_id TEXT NOT NULL,
           issued_at INTEGER NOT NULL,
           used_at INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_mcp_oauth_refresh_tokens_session
           ON mcp_oauth_refresh_tokens(session_id);",
    )?;
    Ok(())
}

fn migration_063(transaction: &Transaction<'_>) -> Result<()> {
    // Turn checkpoints (#235): `ready` means a turn's end state was captured, so it can be
    // reverted to. Whether its one-turn diff can be read is stored apart: it needs a trusted
    // baseline, ref 0 or the ref of a `ready` turn before it. Before this, a capture refused only
    // an `error` predecessor, so a `ready` turn after a `missing` one may hold a diff read against
    // a leftover ref (#236) or a late baseline (#234). Those diffs are distrusted, never guessed
    // at; turn 1 reads ref 0 and keeps its diff.
    if !table_exists(transaction, "projection_turns")? {
        return Ok(());
    }
    if !table_has_column(transaction, "projection_turns", "checkpoint_diff_available")? {
        transaction.execute_batch(
            "ALTER TABLE projection_turns
               ADD COLUMN checkpoint_diff_available INTEGER NOT NULL DEFAULT 1;",
        )?;
    }
    transaction.execute_batch(
        "UPDATE projection_turns AS t
           SET checkpoint_diff_available = 0, checkpoint_files_json = '[]'
         WHERE t.checkpoint_status = 'ready'
           AND t.checkpoint_turn_count >= 2
           AND NOT EXISTS (
             SELECT 1 FROM projection_turns p
              WHERE p.thread_id = t.thread_id
                AND p.checkpoint_turn_count = t.checkpoint_turn_count - 1
                AND p.checkpoint_status = 'ready'
           );",
    )?;
    Ok(())
}

fn migration_064(transaction: &Transaction<'_>) -> Result<()> {
    // The thread history window (#226). `written_sequence` is the sequence of the event that
    // last wrote a history row, so a window opened at a sequence can tell the rows written after
    // it; a rowid can't, because SQLite reuses a deleted top rowid and a rebuild renumbers them.
    // `history_epoch` is the sequence of the thread's last revert, the only deletion of settled
    // rows. Existing rows get 0: written before any window opened. Guarded like 044: a
    // trusted-ledger restore may not carry these rebuildable projections.
    for table in [
        "projection_thread_messages",
        "projection_thread_activities",
        "projection_thread_reasoning",
        "projection_thread_proposed_plans",
    ] {
        if table_exists(transaction, table)?
            && !table_has_column(transaction, table, "written_sequence")?
        {
            transaction.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN written_sequence INTEGER NOT NULL DEFAULT 0;"
            ))?;
        }
    }
    if table_exists(transaction, "projection_threads")?
        && !table_has_column(transaction, "projection_threads", "history_epoch")?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_threads ADD COLUMN history_epoch INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    Ok(())
}

fn migration_065(transaction: &Transaction<'_>) -> Result<()> {
    // A first turn's checkpoint baseline (#261) is captured only before the turn is ever claimed:
    // once claimed, the provider may have edited the checkout. `attempts` cannot tell, since a
    // manual retry resets it, so a claim also sets `claimed_once`, which nothing clears. A row
    // from before this column may have been claimed and retried, so every existing row counts as
    // claimed: its first turn gets no late baseline, and so no diff, rather than a wrong one.
    if !table_exists(transaction, "provider_turn_outbox")? {
        return Ok(());
    }
    if !table_has_column(transaction, "provider_turn_outbox", "claimed_once")? {
        transaction.execute_batch(
            "ALTER TABLE provider_turn_outbox
               ADD COLUMN claimed_once INTEGER NOT NULL DEFAULT 0;
             UPDATE provider_turn_outbox SET claimed_once = 1;",
        )?;
    }
    Ok(())
}

fn migration_066(transaction: &Transaction<'_>) -> Result<()> {
    // A webhook endpoint's bearer token (#271): the secret-store name of the file that holds
    // the current token, or NULL. The URL and the token are named in one row, so one commit
    // changes both and a destination is never paired with another destination's token.
    if table_exists(transaction, "webhook_endpoints")?
        && !table_has_column(transaction, "webhook_endpoints", "bearer_secret")?
    {
        transaction
            .execute_batch("ALTER TABLE webhook_endpoints ADD COLUMN bearer_secret TEXT;")?;
    }
    Ok(())
}

fn migration_067(transaction: &Transaction<'_>) -> Result<()> {
    // A side chat is a chat panel that starts with its host's messages (#265). Guarded like
    // 054: a trusted-ledger restore may not carry this rebuildable projection table.
    if table_exists(transaction, "projection_threads")?
        && !table_has_column(transaction, "projection_threads", "side_chat")?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_threads ADD COLUMN side_chat INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    Ok(())
}

fn migration_068(transaction: &Transaction<'_>) -> Result<()> {
    // An endpoint's `thread.status_changed` filter (#271): a JSON list of the feed kinds it
    // gets, or NULL for all of them, as every endpoint before it.
    if table_exists(transaction, "webhook_endpoints")?
        && !table_has_column(transaction, "webhook_endpoints", "status_kinds_json")?
    {
        transaction
            .execute_batch("ALTER TABLE webhook_endpoints ADD COLUMN status_kinds_json TEXT;")?;
    }
    Ok(())
}

fn migration_069(transaction: &Transaction<'_>) -> Result<()> {
    // The threads with a queued message, which every shell subscription reads (#303): a
    // partial index holds only the queued rows, so the lookup no longer scans every message
    // of a long history.
    if table_exists(transaction, "projection_thread_messages")?
        && table_has_column(transaction, "projection_thread_messages", "delivery_state")?
    {
        transaction.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_projection_thread_messages_queued
            ON projection_thread_messages(thread_id)
            WHERE delivery_state = 'queued';
            "#,
        )?;
    }
    Ok(())
}

fn migration_070(transaction: &Transaction<'_>) -> Result<()> {
    // Named MCP clients (#280): a durable, non-secret identity `bibcode mcp --client <name>`
    // opts into. Its links and sessions carry its id; existing rows stay unnamed.
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS mcp_named_clients (
          client_id  TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_named_clients_live_name
          ON mcp_named_clients(name) WHERE revoked_at IS NULL;
        "#,
    )?;
    for table in ["auth_pairing_links", "auth_sessions"] {
        if table_exists(transaction, table)?
            && !table_has_column(transaction, table, "mcp_named_client_id")?
        {
            transaction.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN mcp_named_client_id TEXT"
            ))?;
        }
    }
    if table_exists(transaction, "auth_sessions")? {
        transaction.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_auth_sessions_mcp_named_client
               ON auth_sessions(mcp_named_client_id) WHERE mcp_named_client_id IS NOT NULL;",
        )?;
    }
    Ok(())
}

fn migration_071(transaction: &Transaction<'_>) -> Result<()> {
    // Take over of a named MCP client (#324): set while a person has taken the identity over,
    // so each later run starts read-only until Hand back.
    if table_exists(transaction, "mcp_named_clients")?
        && !table_has_column(transaction, "mcp_named_clients", "taken_over_at")?
    {
        transaction.execute_batch("ALTER TABLE mcp_named_clients ADD COLUMN taken_over_at TEXT")?;
    }
    Ok(())
}

fn migration_073(transaction: &Transaction<'_>) -> Result<()> {
    // A project's own review prompt (#293); "" falls through to the user's prompt. Guarded like
    // 052: a trusted-ledger restore may not carry this rebuildable projection table.
    if table_exists(transaction, "projection_projects")?
        && !table_has_column(transaction, "projection_projects", "code_review_prompt")?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_projects ADD COLUMN code_review_prompt TEXT NOT NULL DEFAULT '';",
        )?;
    }
    Ok(())
}

fn migration_076(transaction: &Transaction<'_>) -> Result<()> {
    // One row per agent message. `send_request_id` holds a `send_requests.request_id` by value
    // (no foreign key); the delivery pair names the recipient's current queue entry and is
    // replaced when a held message is queued again. Guarded so a rolled-back ledger reruns it.
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS agent_messages (
          message_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          sender_address TEXT NOT NULL,
          sender_kind TEXT NOT NULL CHECK (sender_kind IN ('agent', 'person')),
          recipient_address TEXT NOT NULL,
          in_reply_to TEXT,
          hop INTEGER NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('accepted', 'queued', 'held', 'delivered', 'consumed', 'completed', 'cancelled', 'failed')),
          reason TEXT,
          accepted_at TEXT NOT NULL,
          sender_runtime_mode TEXT,
          recipient_terminal_generation TEXT,
          send_request_id TEXT,
          client_request_id TEXT,
          delivery_command_id TEXT,
          delivery_message_id TEXT,
          updated_at TEXT NOT NULL,
          recipient_turn_id TEXT,
          sender_terminal_generation TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_agent_messages_recipient_status
          ON agent_messages (recipient_address, status, accepted_at, message_id);
        CREATE INDEX IF NOT EXISTS idx_agent_messages_sender
          ON agent_messages (sender_address, accepted_at);
        CREATE INDEX IF NOT EXISTS idx_agent_messages_conversation
          ON agent_messages (conversation_id);
        CREATE INDEX IF NOT EXISTS idx_agent_messages_reply
          ON agent_messages (in_reply_to);
        CREATE INDEX IF NOT EXISTS idx_agent_messages_delivery_command
          ON agent_messages (delivery_command_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_client_request
          ON agent_messages (sender_address, COALESCE(sender_terminal_generation, ''), client_request_id)
          WHERE client_request_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_agent_messages_terminal_pending
          ON agent_messages (status, recipient_address, recipient_terminal_generation)
          WHERE recipient_terminal_generation IS NOT NULL AND (status IN ('accepted', 'queued', 'held', 'delivered') OR (status = 'consumed' AND reason IS NULL));
        "#,
    )?;
    Ok(())
}

fn migration_077(transaction: &Transaction<'_>) -> Result<()> {
    // Partial indexes for user-input lifecycle activities so startup `SELECT DISTINCT thread_id`
    // and per-thread open-question lookups avoid scanning ordinary activity history.
    if table_exists(transaction, "projection_thread_activities")? {
        transaction.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_user_input_thread
               ON projection_thread_activities (thread_id, sequence DESC, created_at DESC, activity_id DESC)
              WHERE kind IN ('user-input.requested', 'user-input.resolved', 'user-input.expired', 'provider.user-input.respond.failed');
             CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_user_input_requested
               ON projection_thread_activities (thread_id)
              WHERE kind = 'user-input.requested';",
        )?;
    }
    Ok(())
}

fn migration_078(transaction: &Transaction<'_>) -> Result<()> {
    // Sanitized failure reason beside `last_error_class` (for example `line_too_long`) so
    // surfaces explain why a transport failed without parsing prose. Guarded like migration 044:
    // a trusted-ledger restore may not carry this rebuildable projection table.
    if table_exists(transaction, "projection_thread_sessions")?
        && !table_has_column(
            transaction,
            "projection_thread_sessions",
            "last_error_reason",
        )?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_sessions ADD COLUMN last_error_reason TEXT",
        )?;
    }
    Ok(())
}

fn migration_079(transaction: &Transaction<'_>) -> Result<()> {
    if table_exists(transaction, "auth_sessions")? {
        if !table_has_column(transaction, "auth_sessions", "renews_session_id")? {
            transaction
                .execute_batch("ALTER TABLE auth_sessions ADD COLUMN renews_session_id TEXT;")?;
        }
        transaction.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_auth_sessions_renews_session_id
               ON auth_sessions(renews_session_id)
              WHERE renews_session_id IS NOT NULL;
             CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_sessions_pending_renewal
               ON auth_sessions(renews_session_id)
              WHERE delivery_state = 'pending-pairing'
                AND renews_session_id IS NOT NULL
                AND revoked_at IS NULL;",
        )?;
    }
    Ok(())
}

fn migration_080(transaction: &Transaction<'_>) -> Result<()> {
    if !table_exists(transaction, "projection_pending_approvals")? {
        return Ok(());
    }
    transaction.execute_batch(
        r#"
        CREATE TABLE projection_pending_approvals_v2 (
          request_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          turn_id TEXT,
          status TEXT NOT NULL,
          decision TEXT,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          PRIMARY KEY (thread_id, request_id)
        );
        INSERT OR IGNORE INTO projection_pending_approvals_v2 (
          request_id, thread_id, turn_id, status, decision, created_at, resolved_at
        )
        SELECT request_id, thread_id, turn_id, status, decision, created_at, resolved_at
        FROM projection_pending_approvals;
        "#,
    )?;

    if table_exists(transaction, "orchestration_events")? {
        let mut statement = transaction.prepare(
            "SELECT stream_id, payload_json, metadata_json, occurred_at
             FROM orchestration_events
             WHERE aggregate_kind = 'thread'
               AND event_type = 'thread.activity-appended'
               AND json_extract(payload_json, '$.activity.kind') IN (
                 'approval.requested',
                 'approval.resolved',
                 'approval.expired',
                 'provider.approval.respond.failed',
                 'user-input.requested',
                 'user-input.resolved',
                 'user-input.expired',
                 'provider.user-input.respond.failed'
               )
             ORDER BY sequence ASC",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);

        let has_activities = table_exists(transaction, "projection_thread_activities")?;
        for (stream_id, payload_json, metadata_json, occurred_at) in rows {
            let Ok(payload) = serde_json::from_str::<serde_json::Value>(&payload_json) else {
                continue;
            };
            let metadata = serde_json::from_str::<serde_json::Value>(&metadata_json)
                .unwrap_or(serde_json::Value::Null);
            let Some(activity) = payload.get("activity") else {
                continue;
            };
            let Some(kind) = activity.get("kind").and_then(serde_json::Value::as_str) else {
                continue;
            };
            let thread_id = payload
                .get("threadId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(&stream_id);
            let payload_request_id = activity
                .pointer("/payload/requestId")
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty());
            let metadata_request_id = metadata
                .get("requestId")
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty());
            let Some(request_id) = payload_request_id.or(metadata_request_id) else {
                continue;
            };
            let created_at = activity
                .get("createdAt")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(&occurred_at);
            let turn_id = activity.get("turnId").and_then(serde_json::Value::as_str);

            if has_activities
                && let Some(activity_id) = activity.get("id").and_then(serde_json::Value::as_str)
                && let Some(existing_json) = transaction
                    .query_row(
                        "SELECT payload_json FROM projection_thread_activities WHERE activity_id = ?1",
                        [activity_id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
            {
                let mut merged = serde_json::from_str::<serde_json::Value>(&existing_json)
                    .unwrap_or_else(|_| serde_json::json!({}));
                if crate::persistence::merge_pending_request_activity_metadata(
                    &mut merged,
                    &metadata,
                ) && let Ok(serialized) = serde_json::to_string(&merged)
                {
                    transaction.execute(
                        "UPDATE projection_thread_activities SET payload_json = ?1 WHERE activity_id = ?2",
                        rusqlite::params![serialized, activity_id],
                    )?;
                }
            }

            match kind {
                "approval.requested" => {
                    transaction.execute(
                        "INSERT INTO projection_pending_approvals_v2 (
                           request_id, thread_id, turn_id, status, decision, created_at, resolved_at
                         ) VALUES (?1, ?2, ?3, 'pending', NULL, ?4, NULL)
                         ON CONFLICT (thread_id, request_id) DO UPDATE SET
                           turn_id = excluded.turn_id,
                           status = 'pending',
                           decision = NULL,
                           created_at = excluded.created_at,
                           resolved_at = NULL",
                        rusqlite::params![request_id, thread_id, turn_id, created_at],
                    )?;
                }
                "approval.resolved" => {
                    let decision = activity
                        .pointer("/payload/decision")
                        .and_then(serde_json::Value::as_str);
                    transaction.execute(
                        "INSERT INTO projection_pending_approvals_v2 (
                           request_id, thread_id, turn_id, status, decision, created_at, resolved_at
                         ) VALUES (?1, ?2, ?3, 'resolved', ?4, ?5, ?5)
                         ON CONFLICT (thread_id, request_id) DO UPDATE SET
                           turn_id = COALESCE(projection_pending_approvals_v2.turn_id, excluded.turn_id),
                           status = 'resolved',
                           decision = excluded.decision,
                           resolved_at = excluded.resolved_at",
                        rusqlite::params![request_id, thread_id, turn_id, decision, created_at],
                    )?;
                }
                "approval.expired" => {
                    transaction.execute(
                        "UPDATE projection_pending_approvals_v2
                         SET status = 'expired', resolved_at = ?1
                         WHERE thread_id = ?2 AND request_id = ?3 AND status = 'pending'",
                        rusqlite::params![created_at, thread_id, request_id],
                    )?;
                }
                "provider.approval.respond.failed" => {
                    let is_stale = activity
                        .pointer("/payload/detail")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(crate::persistence::is_stale_pending_request_failure_detail);
                    if is_stale {
                        transaction.execute(
                            "UPDATE projection_pending_approvals_v2
                             SET status = 'resolved', decision = COALESCE('stale', decision), resolved_at = ?1
                             WHERE thread_id = ?2 AND request_id = ?3 AND status = 'pending'",
                            rusqlite::params![created_at, thread_id, request_id],
                        )?;
                    }
                }
                _ => {}
            }
        }
    }

    transaction.execute_batch(
        r#"
        DROP TABLE projection_pending_approvals;
        ALTER TABLE projection_pending_approvals_v2 RENAME TO projection_pending_approvals;
        CREATE INDEX IF NOT EXISTS idx_projection_pending_approvals_thread_status
        ON projection_pending_approvals(thread_id, status);
        "#,
    )?;

    if table_exists(transaction, "projection_threads")?
        && table_has_column(transaction, "projection_threads", "pending_approval_count")?
    {
        transaction.execute_batch(
            r#"
            UPDATE projection_threads
            SET pending_approval_count = COALESCE((
              SELECT COUNT(*)
              FROM projection_pending_approvals
              WHERE projection_pending_approvals.thread_id = projection_threads.thread_id
                AND projection_pending_approvals.status = 'pending'
            ), 0);
            "#,
        )?;
    }
    if table_exists(transaction, "projection_threads")?
        && table_has_column(
            transaction,
            "projection_threads",
            "pending_user_input_count",
        )?
        && table_exists(transaction, "projection_thread_activities")?
    {
        let open = crate::persistence::open_blocking_user_input_requests_sql(
            "projection_threads.thread_id",
        );
        transaction.execute_batch(&format!(
            "UPDATE projection_threads
             SET pending_user_input_count = (SELECT COUNT(*) FROM ({open}));"
        ))?;
    }
    if table_exists(transaction, "orchestration_command_receipts")?
        && table_exists(transaction, "orchestration_events")?
    {
        // Pre-upgrade reply receipts wrote `status = 'accepted'` before provider routing, so a
        // failed pre-upgrade approval/question reply could replay as `answered: true` after
        // upgrade. Keep a legacy reply receipt as `'accepted'` ONLY when an unambiguous matching
        // resolution (`approval.resolved` / `user-input.resolved`) followed it in the same
        // opening (no reopening, no earlier resolution, no provider respond failure, matching
        // approval decision, and no competing reply attempt for that opening); reclassify all
        // unconfirmed or ambiguous legacy reply receipts as `provider_failed` (#451, #456).
        let legacy_uncertain_error = serde_json::json!({
            "_tag": "OrchestrationDispatchCommandError",
            "message": "Pre-upgrade provider delivery for this request was not confirmed. Refresh and retry if the request is still open."
        })
        .to_string();
        transaction.execute(
            r#"
            UPDATE orchestration_command_receipts
            SET status = 'provider_failed', error = ?1
            WHERE status = 'accepted'
              AND EXISTS (
                SELECT 1
                FROM orchestration_events AS req
                WHERE req.command_id = orchestration_command_receipts.command_id
                  AND req.event_type IN (
                    'thread.approval-response-requested',
                    'thread.user-input-response-requested'
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM orchestration_events AS res
                    WHERE res.aggregate_kind = 'thread'
                      AND res.stream_id = req.stream_id
                      AND res.sequence > req.sequence
                      AND res.event_type = 'thread.activity-appended'
                      AND json_extract(res.payload_json, '$.activity.kind') = CASE req.event_type
                        WHEN 'thread.approval-response-requested' THEN 'approval.resolved'
                        ELSE 'user-input.resolved'
                      END
                      AND COALESCE(
                        NULLIF(json_extract(res.payload_json, '$.activity.payload.requestId'), ''),
                        json_extract(res.metadata_json, '$.requestId')
                      ) = COALESCE(
                        NULLIF(json_extract(req.payload_json, '$.requestId'), ''),
                        json_extract(req.metadata_json, '$.requestId')
                      )
                      AND (
                        (
                          req.event_type = 'thread.approval-response-requested'
                          AND NULLIF(json_extract(res.payload_json, '$.activity.payload.decision'), '') IS NOT NULL
                          AND json_extract(res.payload_json, '$.activity.payload.decision')
                              = json_extract(req.payload_json, '$.decision')
                        )
                        OR (
                          req.event_type = 'thread.user-input-response-requested'
                          AND json_extract(res.payload_json, '$.activity.payload.answers') IS NOT NULL
                          AND json(json_extract(res.payload_json, '$.activity.payload.answers'))
                              = json(COALESCE(json_extract(req.payload_json, '$.answers'), '{}'))
                          AND (
                            json(json_extract(res.payload_json, '$.activity.payload.answers')) != '{}'
                            OR NULLIF(json_extract(res.payload_json, '$.activity.payload.disposition'), '') IS NOT NULL
                          )
                          AND COALESCE(
                            NULLIF(json_extract(res.payload_json, '$.activity.payload.disposition'), ''),
                            'answered'
                          ) = COALESCE(
                            NULLIF(json_extract(req.payload_json, '$.disposition'), ''),
                            'answered'
                          )
                        )
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_events AS prev_close
                        WHERE prev_close.aggregate_kind = 'thread'
                          AND prev_close.stream_id = req.stream_id
                          AND prev_close.sequence < req.sequence
                          AND prev_close.event_type = 'thread.activity-appended'
                          AND json_extract(prev_close.payload_json, '$.activity.kind') IN (
                            CASE req.event_type
                              WHEN 'thread.approval-response-requested' THEN 'approval.resolved'
                              ELSE 'user-input.resolved'
                            END,
                            CASE req.event_type
                              WHEN 'thread.approval-response-requested' THEN 'approval.expired'
                              ELSE 'user-input.expired'
                            END
                          )
                          AND COALESCE(
                            NULLIF(json_extract(prev_close.payload_json, '$.activity.payload.requestId'), ''),
                            json_extract(prev_close.metadata_json, '$.requestId')
                          ) = COALESCE(
                            NULLIF(json_extract(req.payload_json, '$.requestId'), ''),
                            json_extract(req.metadata_json, '$.requestId')
                          )
                          AND NOT EXISTS (
                            SELECT 1
                            FROM orchestration_events AS reopened
                            WHERE reopened.aggregate_kind = 'thread'
                              AND reopened.stream_id = req.stream_id
                              AND reopened.sequence > prev_close.sequence
                              AND reopened.sequence < req.sequence
                              AND reopened.event_type = 'thread.activity-appended'
                              AND json_extract(reopened.payload_json, '$.activity.kind') = CASE req.event_type
                                WHEN 'thread.approval-response-requested' THEN 'approval.requested'
                                ELSE 'user-input.requested'
                              END
                              AND COALESCE(
                                NULLIF(json_extract(reopened.payload_json, '$.activity.payload.requestId'), ''),
                                json_extract(reopened.metadata_json, '$.requestId')
                              ) = COALESCE(
                                NULLIF(json_extract(req.payload_json, '$.requestId'), ''),
                                json_extract(req.metadata_json, '$.requestId')
                              )
                          )
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_events AS mid
                        WHERE mid.aggregate_kind = 'thread'
                          AND mid.stream_id = req.stream_id
                          AND mid.sequence > req.sequence
                          AND mid.sequence < res.sequence
                          AND mid.event_type = 'thread.activity-appended'
                          AND json_extract(mid.payload_json, '$.activity.kind') IN (
                            CASE req.event_type
                              WHEN 'thread.approval-response-requested' THEN 'approval.requested'
                              ELSE 'user-input.requested'
                            END,
                            CASE req.event_type
                              WHEN 'thread.approval-response-requested' THEN 'approval.resolved'
                              ELSE 'user-input.resolved'
                            END,
                            CASE req.event_type
                              WHEN 'thread.approval-response-requested' THEN 'approval.expired'
                              ELSE 'user-input.expired'
                            END,
                            CASE req.event_type
                              WHEN 'thread.approval-response-requested' THEN 'provider.approval.respond.failed'
                              ELSE 'provider.user-input.respond.failed'
                            END
                          )
                          AND COALESCE(
                            NULLIF(json_extract(mid.payload_json, '$.activity.payload.requestId'), ''),
                            json_extract(mid.metadata_json, '$.requestId')
                          ) = COALESCE(
                            NULLIF(json_extract(req.payload_json, '$.requestId'), ''),
                            json_extract(req.metadata_json, '$.requestId')
                          )
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_events AS other
                        WHERE other.aggregate_kind = 'thread'
                          AND other.stream_id = req.stream_id
                          AND other.event_type = req.event_type
                          AND other.sequence != req.sequence
                          AND other.sequence < res.sequence
                          AND COALESCE(
                            NULLIF(json_extract(other.payload_json, '$.requestId'), ''),
                            json_extract(other.metadata_json, '$.requestId')
                          ) = COALESCE(
                            NULLIF(json_extract(req.payload_json, '$.requestId'), ''),
                            json_extract(req.metadata_json, '$.requestId')
                          )
                          AND other.sequence > COALESCE((
                            SELECT MAX(boundary.sequence)
                            FROM orchestration_events AS boundary
                            WHERE boundary.aggregate_kind = 'thread'
                              AND boundary.stream_id = req.stream_id
                              AND boundary.sequence < res.sequence
                              AND boundary.event_type = 'thread.activity-appended'
                              AND json_extract(boundary.payload_json, '$.activity.kind') IN (
                                CASE req.event_type
                                  WHEN 'thread.approval-response-requested' THEN 'approval.requested'
                                  ELSE 'user-input.requested'
                                END,
                                CASE req.event_type
                                  WHEN 'thread.approval-response-requested' THEN 'approval.resolved'
                                  ELSE 'user-input.resolved'
                                END,
                                CASE req.event_type
                                  WHEN 'thread.approval-response-requested' THEN 'approval.expired'
                                  ELSE 'user-input.expired'
                                END
                              )
                              AND COALESCE(
                                NULLIF(json_extract(boundary.payload_json, '$.activity.payload.requestId'), ''),
                                json_extract(boundary.metadata_json, '$.requestId')
                              ) = COALESCE(
                                NULLIF(json_extract(req.payload_json, '$.requestId'), ''),
                                json_extract(req.metadata_json, '$.requestId')
                              )
                          ), 0)
                      )
                  )
              )
            "#,
            [legacy_uncertain_error],
        )?;
    }
    Ok(())
}

fn migration_075(transaction: &Transaction<'_>) -> Result<()> {
    // A person's request to an agent: one row per request id. It keeps the sizes of the note
    // and attachments, never their text, and only the target's answer text. Guarded like the
    // migrations before it: a ledger rolled back below 75 runs it again.
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS send_requests (
          request_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          source_address TEXT NOT NULL,
          source_thread_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('review', 'second-opinion', 'hand-off', 'take-over', 'message')),
          target_address TEXT NOT NULL,
          target_thread_id TEXT NOT NULL,
          taken_over_address TEXT,
          args_digest TEXT NOT NULL,
          note_chars INTEGER NOT NULL,
          attachment_chars INTEGER NOT NULL,
          target_message_id TEXT,
          command_id TEXT,
          runtime_mode TEXT NOT NULL,
          interaction_mode TEXT NOT NULL,
          answering_turn_id TEXT,
          answer_message_id TEXT,
          answer_text TEXT,
          answer_truncated INTEGER NOT NULL DEFAULT 0,
          terminal_generation INTEGER,
          state TEXT NOT NULL CHECK (state IN ('queued', 'waiting', 'delivered', 'read', 'answered', 'not_answered', 'cancelled')),
          reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          dismissed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_send_requests_source_thread
          ON send_requests (source_thread_id, dismissed_at);
        CREATE INDEX IF NOT EXISTS idx_send_requests_target_message
          ON send_requests (target_thread_id, target_message_id);
        CREATE INDEX IF NOT EXISTS idx_send_requests_open_target
          ON send_requests (target_thread_id)
          WHERE state IN ('queued', 'waiting', 'delivered', 'read');
        "#,
    )?;
    // The provenance of a person's send on its message. Guarded like 074: a trusted-ledger
    // restore may not carry this rebuildable projection table.
    if table_exists(transaction, "projection_thread_messages")?
        && !table_has_column(
            transaction,
            "projection_thread_messages",
            "person_send_json",
        )?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_thread_messages ADD COLUMN person_send_json TEXT;",
        )?;
    }
    Ok(())
}

fn migration_074(transaction: &Transaction<'_>) -> Result<()> {
    // A chat panel started as a code review (#293), kept like `side_chat`. Guarded like 067: a
    // trusted-ledger restore may not carry this rebuildable projection table.
    if table_exists(transaction, "projection_threads")?
        && !table_has_column(transaction, "projection_threads", "code_review")?
    {
        transaction.execute_batch(
            "ALTER TABLE projection_threads ADD COLUMN code_review INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    Ok(())
}

fn migration_072(transaction: &Transaction<'_>) -> Result<()> {
    // The worktrees BiBCode created (#344): the orphan audit warns only for a leftover with
    // worktree evidence, and a record ends when its folder is gone. One record per path, and
    // each creation gets a new `record_id`, never reused, so the audit's reap of a record it
    // read cannot delete a later creation's.
    // Guarded like the migrations before it: a ledger rolled back below 72 runs it again.
    transaction.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS worktree_creation_records (
          record_id INTEGER PRIMARY KEY AUTOINCREMENT,
          worktree_path TEXT NOT NULL UNIQUE,
          project_cwd TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        "#,
    )
}

/// The endpoint `revision` and the delivery's `endpoint_revision`, added to migration 61
/// before it was released. A development store that ran the earlier 61 gets them here: the
/// webhook dispatcher calls this once when it starts, and it changes nothing when they exist.
pub(crate) fn ensure_webhook_revisions(transaction: &Transaction<'_>) -> Result<()> {
    for (table, column) in [
        ("webhook_endpoints", "revision"),
        ("webhook_deliveries", "endpoint_revision"),
    ] {
        if table_exists(transaction, table)? && !table_has_column(transaction, table, column)? {
            transaction.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0;"
            ))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        MIGRATIONS, Migration, migration_001, run_migrations, sqlite_sidecar, table_exists,
        validate_existing_bibcode_store, validate_existing_bibcode_store_with_barrier,
        validate_existing_bibcode_store_with_control,
        validate_existing_bibcode_store_with_inspection_control,
    };
    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    type DeliveryColumn = (String, String, i64, Option<String>, i64);

    #[test]
    fn pull_request_snapshots_migration_and_store_enforce_caps_and_generations() {
        use crate::pull_requests::snapshot_store::{Snapshot, SnapshotStore};

        let mut connection = rusqlite::Connection::open_in_memory().unwrap();
        run_migrations(&mut connection, None).unwrap();
        let table_name: String = connection
            .query_row(
                "SELECT name FROM sqlite_master WHERE name = 'pull_request_snapshots'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(table_name, "pull_request_snapshots");

        let store = SnapshotStore::new(&connection);
        let host = "gitlab.example";
        let project = "team/repo";

        let first = Snapshot {
            host: host.into(),
            project: project.into(),
            kind: "detail".into(),
            key: "1".into(),
            fingerprint: "fp-1".into(),
            payload: vec![1; 16_000_000],
            observed_at_ms: 100,
            generation: 1,
        };
        let second = Snapshot {
            host: host.into(),
            project: project.into(),
            kind: "detail".into(),
            key: "2".into(),
            fingerprint: "fp-2".into(),
            payload: vec![2; 16_000_000],
            observed_at_ms: 200,
            generation: 1,
        };
        store.put(first).unwrap();
        store.put(second).unwrap();
        assert_eq!(store.byte_total().unwrap(), 32_000_000);

        let third = Snapshot {
            host: host.into(),
            project: project.into(),
            kind: "detail".into(),
            key: "3".into(),
            fingerprint: "fp-3".into(),
            payload: vec![3; 2_000_000],
            observed_at_ms: 300,
            generation: 1,
        };
        store.put(third).unwrap();
        assert!(
            store.get(host, project, "detail", "1").unwrap().is_none(),
            "oldest observed_at_ms row must be evicted"
        );
        assert!(store.get(host, project, "detail", "2").unwrap().is_some());
        assert!(store.get(host, project, "detail", "3").unwrap().is_some());
        assert!(store.byte_total().unwrap() <= 33_554_432);

        let oversized_files = Snapshot {
            host: host.into(),
            project: project.into(),
            kind: "files".into(),
            key: "4".into(),
            fingerprint: "fp-files".into(),
            payload: vec![4; 1_048_577],
            observed_at_ms: 400,
            generation: 1,
        };
        store.put(oversized_files).unwrap();
        assert!(
            store.get(host, project, "files", "4").unwrap().is_none(),
            "files payloads over 1 MiB must not be stored"
        );

        let newer = Snapshot {
            host: host.into(),
            project: project.into(),
            kind: "timeline".into(),
            key: "5".into(),
            fingerprint: "fp-new".into(),
            payload: b"generation-2".to_vec(),
            observed_at_ms: 500,
            generation: 2,
        };
        store.put(newer).unwrap();
        let stale = Snapshot {
            host: host.into(),
            project: project.into(),
            kind: "timeline".into(),
            key: "5".into(),
            fingerprint: "fp-old".into(),
            payload: b"generation-1".to_vec(),
            observed_at_ms: 600,
            generation: 1,
        };
        store.put(stale).unwrap();
        let stored = store
            .get(host, project, "timeline", "5")
            .unwrap()
            .expect("generation 2 snapshot remains");
        assert_eq!(stored.payload, b"generation-2");
        assert_eq!(stored.generation, 2);
    }

    #[test]
    fn migration_052_adds_nullable_repository_identity_column() {
        let mut connection = rusqlite::Connection::open_in_memory().unwrap();
        run_migrations(&mut connection, None).unwrap();
        connection
            .execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, worktree_discovery_json, created_at, updated_at, deleted_at) VALUES ('p', 'P', '/repo', NULL, '[]', '{}', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z', NULL)",
                [],
            )
            .unwrap();
        let value: Option<String> = connection
            .query_row(
                "SELECT repository_identity_json FROM projection_projects WHERE project_id = 'p'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(value, None);
    }

    #[test]
    fn migration_057_recounts_questions_and_backfills_provider_progress() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(56))?;
        connection.execute_batch(
            "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('t', 'p', 'T', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z', NULL, NULL);
             INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('quiet', 'p', 'Q', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z', NULL, NULL);
             INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('ask', 't', NULL, 'info', 'user-input.requested', 'Q', '{\"requestId\":\"q1\"}', 1, '2026-10-08T00:01:00Z');
             INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('ask-2', 't', NULL, 'info', 'user-input.requested', 'Q', '{\"requestId\":\"q2\"}', 2, '2026-10-08T00:02:00Z');
             INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('answer-2', 't', NULL, 'info', 'user-input.resolved', 'A', '{\"requestId\":\"q2\"}', 3, '2026-10-08T00:03:00Z');
             INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json) VALUES ('e1', 'thread', 't', 1, 'thread.activity-appended', '2026-10-08T00:01:00Z', 'provider:1', NULL, NULL, 'provider', '{}', '{}');
             INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json) VALUES ('e2', 'thread', 't', 2, 'thread.meta-updated', '2026-10-08T00:09:00Z', 'client', NULL, NULL, 'client', '{}', '{}');",
        )?;

        run_migrations(&mut connection, Some(57))?;

        let read = |thread: &str| {
            connection.query_row(
                "SELECT pending_user_input_count, last_activity_at FROM projection_threads WHERE thread_id = ?",
                [thread],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
            )
        };
        // Only the unanswered question counts; the client rename is not provider progress.
        assert_eq!(read("t")?, (1, Some("2026-10-08T00:01:00Z".to_owned())));
        assert_eq!(read("quiet")?, (0, None));
        Ok(())
    }

    #[test]
    fn migration_054_adds_nullable_host_thread_column() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(53))?;
        connection.execute(
            "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('t', 'p', 'T', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z', NULL, NULL)",
            [],
        )?;

        let applied = run_migrations(&mut connection, Some(54))?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [54]
        );
        let value = connection.query_row(
            "SELECT host_thread_id FROM projection_threads WHERE thread_id = 't'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )?;
        assert_eq!(value, None);
        Ok(())
    }

    #[test]
    fn migration_059_keeps_slice_one_rows_replayable_and_records_outcomes() -> rusqlite::Result<()>
    {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(58))?;
        connection.execute(
            "INSERT INTO mcp_tool_requests (session_id, client_request_id, tool, arguments_digest, commands_json, created_at) VALUES ('s', 'k', 'start_thread', 'd', '[]', '2026-10-30T00:00:00Z')",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79,
                80
            ]
        );
        let (state, outcome) = connection.query_row(
            "SELECT state, outcome_json FROM mcp_tool_requests WHERE client_request_id = 'k'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )?;
        assert_eq!((state.as_str(), outcome), ("commands", None));
        connection.execute(
            "INSERT INTO mcp_tool_requests (session_id, client_request_id, tool, arguments_digest, commands_json, created_at, state, outcome_json) VALUES ('s', 'push', 'git_push', 'd', '{}', '2026-10-30T00:00:00Z', 'done', '{}')",
            [],
        )?;
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_059(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_065_counts_every_existing_delivery_as_claimed() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(64))?;
        connection.execute_batch(
            "PRAGMA foreign_keys = OFF;
             INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, delivery_key, payload_json, state, attempts, created_at, updated_at) VALUES ('retried', 't', 'm', 'codex', 'codex', 'k', '{}', 'pending', 0, '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z');",
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        let claimed: i64 = connection.query_row(
            "SELECT claimed_once FROM provider_turn_outbox WHERE command_id = 'retried'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(claimed, 1);
        connection.execute(
            "INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, delivery_key, payload_json, state, created_at, updated_at) VALUES ('new', 't', 'm2', 'codex', 'codex', 'k2', '{}', 'pending', '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z')",
            [],
        )?;
        let claimed: i64 = connection.query_row(
            "SELECT claimed_once FROM provider_turn_outbox WHERE command_id = 'new'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(claimed, 0);
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_065(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_061_adds_the_webhook_tables() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(60))?;
        assert!(!table_exists(&connection, "webhook_endpoints")?);
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        connection.execute(
            "INSERT INTO webhook_endpoints (endpoint_id, name, url, enabled, event_types_json, created_at, updated_at) VALUES ('w', 'CI', 'https://example.com/hook', 1, '[]', '2026-10-31T00:00:00Z', '2026-10-31T00:00:00Z')",
            [],
        )?;
        connection.execute(
            "INSERT INTO webhook_deliveries (delivery_id, endpoint_id, event_id, event_type, body, state, next_attempt_ms, created_at, updated_at) VALUES ('d', 'w', 'e', 'webhook.test', '{}', 'pending', 0, '2026-10-31T00:00:00Z', '2026-10-31T00:00:00Z')",
            [],
        )?;
        connection.execute(
            "INSERT INTO webhook_state (key, value) VALUES ('feed', 'v1.0.0')",
            [],
        )?;
        let revisions: (i64, i64) = connection.query_row(
            "SELECT (SELECT revision FROM webhook_endpoints WHERE endpoint_id = 'w'), \
                    (SELECT endpoint_revision FROM webhook_deliveries WHERE delivery_id = 'd')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(revisions, (0, 0));
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_061(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_066_adds_a_null_bearer_secret_to_existing_endpoints() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(65))?;
        connection.execute(
            "INSERT INTO webhook_endpoints (endpoint_id, name, url, enabled, event_types_json, created_at, updated_at) VALUES ('w', 'CI', 'https://example.com/hook', 1, '[]', '2026-10-31T00:00:00Z', '2026-10-31T00:00:00Z')",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let bearer: Option<String> = connection.query_row(
            "SELECT bearer_secret FROM webhook_endpoints WHERE endpoint_id = 'w'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(bearer, None);
        let transaction = connection.transaction()?;
        super::migration_066(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_069_indexes_only_queued_messages_for_the_queued_thread_lookup()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(68))?;
        connection.execute_batch(
            "INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at, delivery_state) VALUES ('queued', 't1', 'user', 'a', 0, '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z', 'queued');
             INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at) VALUES ('sent', 't2', 'user', 'b', 0, '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z');",
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let index_sql: String = connection.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_projection_thread_messages_queued'",
            [],
            |row| row.get(0),
        )?;
        assert!(
            index_sql.contains("WHERE delivery_state = 'queued'"),
            "{index_sql}"
        );
        // The shell's queued-thread lookup, as `shell_live_thread_ids` runs it.
        let lookup = "SELECT DISTINCT thread_id FROM projection_thread_messages WHERE delivery_state = 'queued'";
        let mut plan = connection.prepare(&format!("EXPLAIN QUERY PLAN {lookup}"))?;
        let details = plan
            .query_map([], |row| row.get::<_, String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(
            details
                .iter()
                .any(|detail| detail.contains("idx_projection_thread_messages_queued")),
            "{details:?}"
        );
        let threads = connection
            .prepare(lookup)?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(threads, ["t1"]);
        Ok(())
    }

    #[test]
    fn migration_70_adds_named_clients_and_nullable_link_columns() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(69))?;
        connection.execute_batch(
            "INSERT INTO auth_pairing_links (id, credential, method, scopes, subject, created_at, expires_at) VALUES ('l', 'c', 'one-time-token', '[]', 'mcp-client', '2026-11-07T00:00:00Z', '2026-11-07T00:01:00Z');
             INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at) VALUES ('s', 'mcp-client', '[]', 'bearer-access-token', '2026-11-07T00:00:00Z', '2026-11-08T00:00:00Z');",
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let unnamed: (Option<String>, Option<String>) = connection.query_row(
            "SELECT (SELECT mcp_named_client_id FROM auth_pairing_links WHERE id = 'l'), (SELECT mcp_named_client_id FROM auth_sessions WHERE session_id = 's')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(unnamed, (None, None), "existing rows stay unnamed");
        connection.execute(
            "INSERT INTO mcp_named_clients (client_id, name, created_at) VALUES ('nc_1', 'a', '2026-11-07T00:00:00Z')",
            [],
        )?;
        assert!(
            connection
                .execute(
                    "INSERT INTO mcp_named_clients (client_id, name, created_at) VALUES ('nc_2', 'a', '2026-11-07T00:00:00Z')",
                    [],
                )
                .is_err(),
            "one live identity per name"
        );
        connection.execute(
            "UPDATE mcp_named_clients SET revoked_at = '2026-11-07T00:00:01Z' WHERE client_id = 'nc_1'",
            [],
        )?;
        connection.execute(
            "INSERT INTO mcp_named_clients (client_id, name, created_at) VALUES ('nc_2', 'a', '2026-11-07T00:00:02Z')",
            [],
        )?;
        let transaction = connection.transaction()?;
        super::migration_070(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_71_adds_taken_over_at_to_named_clients() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(70))?;
        connection.execute(
            "INSERT INTO mcp_named_clients (client_id, name, created_at) VALUES ('nc_1', 'a', '2026-11-07T00:00:00Z')",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [71, 72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let taken_over: Option<String> = connection.query_row(
            "SELECT taken_over_at FROM mcp_named_clients WHERE client_id = 'nc_1'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(taken_over, None, "an existing identity is not taken over");
        let transaction = connection.transaction()?;
        super::migration_071(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_73_adds_code_review_prompt_defaulting_empty() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(72))?;
        connection.execute(
            "INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, worktree_discovery_json, created_at, updated_at, deleted_at) VALUES ('p', 'P', '/repo', NULL, '[]', '{}', '2026-11-11T00:00:00Z', '2026-11-11T00:00:00Z', NULL)",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [73, 74, 75, 76, 77, 78, 79, 80]
        );
        let prompt: String = connection.query_row(
            "SELECT code_review_prompt FROM projection_projects WHERE project_id = 'p'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(prompt, "");
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_073(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_74_adds_code_review_defaulting_false() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(73))?;
        connection.execute(
            "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('t', 'p', 'T', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-11-11T00:00:00Z', '2026-11-11T00:00:00Z', NULL, NULL)",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [74, 75, 76, 77, 78, 79, 80]
        );
        let code_review: i64 = connection.query_row(
            "SELECT code_review FROM projection_threads WHERE thread_id = 't'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(code_review, 0);
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_074(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_75_creates_send_requests_and_the_message_provenance_column() -> rusqlite::Result<()>
    {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(74))?;
        connection.execute_batch(
            "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('t', 'p', 'T', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z', NULL, NULL);
             INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at) VALUES ('m', 't', 'user', 'hi', 0, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z');",
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [75, 76, 77, 78, 79, 80]
        );
        let columns = connection
            .prepare("PRAGMA table_info(send_requests)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            columns,
            [
                "request_id",
                "project_id",
                "source_address",
                "source_thread_id",
                "action",
                "target_address",
                "target_thread_id",
                "taken_over_address",
                "args_digest",
                "note_chars",
                "attachment_chars",
                "target_message_id",
                "command_id",
                "runtime_mode",
                "interaction_mode",
                "answering_turn_id",
                "answer_message_id",
                "answer_text",
                "answer_truncated",
                "terminal_generation",
                "state",
                "reason",
                "created_at",
                "updated_at",
                "dismissed_at",
            ]
        );
        for forbidden in ["text", "note", "body", "attachments"] {
            assert!(
                !columns.iter().any(|column| column == forbidden),
                "send_requests must not store {forbidden}"
            );
        }
        let person_send: Option<String> = connection.query_row(
            "SELECT person_send_json FROM projection_thread_messages WHERE message_id = 'm'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(person_send, None);
        let bogus = connection.execute(
            "INSERT INTO send_requests (request_id, project_id, source_address, source_thread_id, action, target_address, target_thread_id, args_digest, note_chars, attachment_chars, runtime_mode, interaction_mode, state, created_at, updated_at) \
             VALUES ('r', 'p', 'thread:t', 't', 'review', 'thread:u', 'u', 'd', 0, 0, 'full-access', 'default', 'bogus', '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
            [],
        );
        assert!(bogus.is_err(), "a state outside SendState is refused");
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_075(&transaction)?;
        transaction.commit()?;
        let again = connection
            .prepare("PRAGMA table_info(send_requests)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(again, columns);
        Ok(())
    }

    #[test]
    fn migration_77_indexes_user_input_activities_for_startup_recovery() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(76))?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [77, 78, 79, 80]
        );
        let index_sql: String = connection.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_projection_thread_activities_user_input_thread'",
            [],
            |row| row.get(0),
        )?;
        assert!(
            index_sql.contains("user-input.requested")
                && index_sql.contains("user-input.resolved")
                && index_sql.contains("user-input.expired"),
            "unexpected partial index sql: {index_sql}"
        );
        Ok(())
    }

    #[test]
    fn migration_76_creates_agent_messages_with_its_indexes() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(75))?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [76, 77, 78, 79, 80]
        );
        let columns = connection
            .prepare("PRAGMA table_info(agent_messages)")?
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            columns
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            [
                "message_id",
                "conversation_id",
                "sender_address",
                "sender_kind",
                "recipient_address",
                "in_reply_to",
                "hop",
                "text",
                "status",
                "reason",
                "accepted_at",
                "sender_runtime_mode",
                "recipient_terminal_generation",
                "send_request_id",
                "client_request_id",
                "delivery_command_id",
                "delivery_message_id",
                "updated_at",
                "recipient_turn_id",
                "sender_terminal_generation",
            ]
        );
        assert_eq!(
            columns
                .iter()
                .filter(|(_, primary_key)| *primary_key > 0)
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            ["message_id"]
        );
        let insert = |connection: &rusqlite::Connection,
                      message_id: &str,
                      sender_kind: &str,
                      status: &str,
                      client_request_id: Option<&str>| {
            connection.execute(
                "INSERT INTO agent_messages (message_id, conversation_id, sender_address, sender_kind, recipient_address, hop, text, status, accepted_at, client_request_id, updated_at) \
                 VALUES (?1, 'c', 'thread:a', ?2, 'thread:b', 1, 'hi', ?3, '2026-11-14T00:00:00Z', ?4, '2026-11-14T00:00:00Z')",
                rusqlite::params![message_id, sender_kind, status, client_request_id],
            )
        };
        insert(&connection, "m1", "agent", "accepted", Some("r1"))?;
        assert!(
            insert(&connection, "m2", "agent", "accepted", Some("r1")).is_err(),
            "a sender's client request id is unique"
        );
        insert(&connection, "m3", "agent", "accepted", None)?;
        insert(&connection, "m4", "person", "queued", None)?;
        assert!(
            insert(&connection, "m5", "agent", "bogus", None).is_err(),
            "a status outside the eight names is refused"
        );
        assert!(
            insert(&connection, "m6", "robot", "accepted", None).is_err(),
            "a sender kind outside agent and person is refused"
        );
        let indexes = |connection: &rusqlite::Connection| {
            connection
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_messages' AND name LIKE 'idx_%' ORDER BY name",
                )?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        };
        let before = indexes(&connection)?;
        assert_eq!(
            before,
            [
                "idx_agent_messages_client_request",
                "idx_agent_messages_conversation",
                "idx_agent_messages_delivery_command",
                "idx_agent_messages_recipient_status",
                "idx_agent_messages_reply",
                "idx_agent_messages_sender",
                "idx_agent_messages_terminal_pending",
            ]
        );
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_076(&transaction)?;
        transaction.commit()?;
        assert_eq!(indexes(&connection)?, before);
        let count: i64 =
            connection.query_row("SELECT COUNT(*) FROM agent_messages", [], |row| row.get(0))?;
        assert_eq!(count, 3);
        Ok(())
    }

    #[test]
    fn migration_72_adds_worktree_creation_records() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(71))?;
        connection.execute(
            "INSERT INTO worktree_removal_receipts (owner_thread_id, project_cwd, worktree_path, identity_nonce, state, created_at, updated_at) \
             VALUES ('thread-1', '/repo', '/worktrees/a', 'nonce', 'prepared', '2026-11-09T00:00:00Z', '2026-11-09T00:00:00Z')",
            [],
        )?;
        assert!(!table_exists(&connection, "worktree_creation_records")?);
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let columns = connection
            .prepare("PRAGMA table_info(worktree_creation_records)")?
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(3)?,
                    row.get::<_, i64>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            columns,
            [
                ("record_id".to_owned(), false, 1),
                ("worktree_path".to_owned(), true, 0),
                ("project_cwd".to_owned(), true, 0),
                ("created_at".to_owned(), true, 0),
            ],
            "a record id, and three required columns"
        );
        let receipts: i64 = connection.query_row(
            "SELECT COUNT(*) FROM worktree_removal_receipts",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(receipts, 1, "existing rows are kept");
        let insert = "INSERT INTO worktree_creation_records (project_cwd, worktree_path, created_at) VALUES (?, ?, '2026-11-09T00:00:00Z')";
        connection.execute(insert, ["/repo", "/worktrees/a"])?;
        connection.execute(insert, ["/repo", "/worktrees/b"])?;
        assert!(
            connection
                .execute(insert, ["/other", "/worktrees/a"])
                .is_err(),
            "one record per worktree path, whatever the project"
        );
        // A ledger rolled back below 72 runs it again over the existing table.
        let transaction = connection.transaction()?;
        super::migration_072(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_068_adds_a_null_status_filter_to_existing_endpoints() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(67))?;
        connection.execute(
            "INSERT INTO webhook_endpoints (endpoint_id, name, url, enabled, event_types_json, created_at, updated_at) VALUES ('w', 'CI', 'https://example.com/hook', 1, '[]', '2026-10-31T00:00:00Z', '2026-10-31T00:00:00Z')",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let kinds: Option<String> = connection.query_row(
            "SELECT status_kinds_json FROM webhook_endpoints WHERE endpoint_id = 'w'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(kinds, None, "an existing endpoint keeps getting every kind");
        let transaction = connection.transaction()?;
        super::migration_068(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_067_adds_the_side_chat_column_defaulting_false() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(66))?;
        connection.execute(
            "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('t', 'p', 'T', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z', NULL, NULL)",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80]
        );
        let side_chat: i64 = connection.query_row(
            "SELECT side_chat FROM projection_threads WHERE thread_id = 't'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(side_chat, 0);
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_067(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_062_adds_the_oauth_tables_and_the_session_resource() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(61))?;
        assert!(!table_exists(&connection, "mcp_oauth_clients")?);
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        for table in [
            "mcp_oauth_clients",
            "mcp_oauth_authorizations",
            "mcp_oauth_refresh_tokens",
        ] {
            assert!(table_exists(&connection, table)?, "{table}");
        }
        connection.prepare("SELECT mcp_resource FROM auth_sessions LIMIT 0")?;
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_062(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn a_store_that_ran_the_earlier_061_gains_the_revisions() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, None)?;
        // The shape of the first, unreleased 61.
        connection.execute_batch(
            "ALTER TABLE webhook_endpoints DROP COLUMN revision; \
             ALTER TABLE webhook_deliveries DROP COLUMN endpoint_revision;",
        )?;
        connection.execute(
            "INSERT INTO webhook_endpoints (endpoint_id, name, url, enabled, event_types_json, created_at, updated_at) VALUES ('w', 'CI', 'https://example.com/hook', 1, '[]', 't', 't')",
            [],
        )?;
        let transaction = connection.transaction()?;
        super::ensure_webhook_revisions(&transaction)?;
        super::ensure_webhook_revisions(&transaction)?;
        transaction.commit()?;
        let revision: i64 = connection.query_row(
            "SELECT revision FROM webhook_endpoints WHERE endpoint_id = 'w'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(revision, 0);
        connection.prepare("SELECT endpoint_revision FROM webhook_deliveries LIMIT 0")?;
        Ok(())
    }

    #[test]
    fn migration_060_adds_attribution_columns_and_the_activity_log() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(59))?;
        assert!(!table_exists(&connection, "mcp_activity")?);
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        for (table, column) in [
            ("projection_thread_messages", "actor_json"),
            ("projection_thread_messages", "source_thread_id"),
            ("projection_threads", "requester_json"),
            ("auth_sessions", "mcp_access_hand_back"),
        ] {
            assert!(
                connection
                    .prepare(&format!("SELECT {column} FROM {table} LIMIT 0"))
                    .is_ok(),
                "{table}.{column}"
            );
        }
        connection.execute(
            "INSERT INTO mcp_activity (occurred_at, session_id, label, tool, thread_id, outcome, target_json) VALUES ('2026-10-30T00:00:00Z', 's', 'Claude Code', 'git_commit', 't', 'success', '{}')",
            [],
        )?;
        let session_index: i64 = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_orch_events_thread_session_updates'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(session_index, 1, "the session update index (slice X3)");
        // Running it again changes nothing.
        let transaction = connection.transaction()?;
        super::migration_060(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn migration_055_adds_the_reasoning_projection_and_its_indexes() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(54))?;
        assert!(!table_exists(&connection, "projection_thread_reasoning")?);

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
                76, 77, 78, 79, 80
            ]
        );
        connection.execute(
            "INSERT INTO projection_thread_reasoning (reasoning_id, thread_id, turn_id, text, is_streaming, created_at, updated_at) VALUES ('r', 't', NULL, 'A thought', 1, '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z')",
            [],
        )?;
        let (text, streaming) = connection.query_row(
            "SELECT text, is_streaming FROM projection_thread_reasoning WHERE reasoning_id = 'r'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
        )?;
        assert_eq!((text.as_str(), streaming), ("A thought", true));
        let indexes = connection
            .prepare(
                "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'projection_thread_reasoning' AND sql IS NOT NULL ORDER BY name",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            indexes,
            [
                "idx_projection_thread_reasoning_streaming",
                "idx_projection_thread_reasoning_thread_created",
            ]
        );
        Ok(())
    }

    #[test]
    fn history_window_columns_default_existing_rows_to_zero() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(62))?;
        connection.execute_batch(
            "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at) VALUES ('t', 'p', 'T', '{}', 'full-access', 'default', NULL, NULL, NULL, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', NULL, NULL);
             INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at) VALUES ('m', 't', 'user', 'hi', 0, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');
             INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at) VALUES ('a', 't', NULL, 'info', 'k', 's', '{}', 1, '2026-11-01T00:00:00Z');
             INSERT INTO projection_thread_reasoning (reasoning_id, thread_id, turn_id, text, is_streaming, created_at, updated_at) VALUES ('r', 't', NULL, 'x', 0, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');
             INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, created_at, updated_at) VALUES ('pl', 't', NULL, 'x', NULL, NULL, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');",
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(applied.last().map(|migration| migration.id), Some(80));
        for table in [
            "projection_thread_messages",
            "projection_thread_activities",
            "projection_thread_reasoning",
            "projection_thread_proposed_plans",
        ] {
            let written = connection.query_row(
                &format!("SELECT written_sequence FROM {table}"),
                [],
                |row| row.get::<_, i64>(0),
            )?;
            assert_eq!(written, 0, "{table}");
        }
        let epoch = connection.query_row(
            "SELECT history_epoch FROM projection_threads WHERE thread_id = 't'",
            [],
            |row| row.get::<_, i64>(0),
        )?;
        assert_eq!(epoch, 0);
        Ok(())
    }

    #[test]
    fn thread_compactions_migration_adds_the_table_and_nullable_projection_columns()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(55))?;
        connection.execute(
            "INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at) VALUES ('m', 't', 'user', 'kept', 0, '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z')",
            [],
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(applied.first().map(|migration| migration.id), Some(56));
        let resend_of = connection.query_row(
            "SELECT resend_of_message_id FROM projection_thread_messages WHERE message_id = 'm'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )?;
        assert_eq!(resend_of, None);
        let compaction_column = connection.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('projection_threads') WHERE name = 'compaction_json'",
            [],
            |row| row.get::<_, i64>(0),
        )?;
        assert_eq!(compaction_column, 1);
        connection.execute(
            "INSERT INTO thread_compactions (compaction_id, thread_id, trigger, state, provider_instance_id, provider_kind, failed_message_id, created_at, updated_at) VALUES ('c1', 't', 'contextRecovery', 'requested', 'claude', 'claudeAgent', 'm', 'now', 'now')",
            [],
        )?;
        let duplicate = connection.execute(
            "INSERT INTO thread_compactions (compaction_id, thread_id, trigger, state, provider_instance_id, provider_kind, failed_message_id, created_at, updated_at) VALUES ('c2', 't', 'contextRecovery', 'requested', 'claude', 'claudeAgent', 'm', 'now', 'now')",
            [],
        );
        assert!(duplicate.is_err(), "a failed message is recovered once");
        let stop_requested = connection.query_row(
            "SELECT stop_requested FROM thread_compactions WHERE compaction_id = 'c1'",
            [],
            |row| row.get::<_, i64>(0),
        )?;
        assert_eq!(stop_requested, 0);
        Ok(())
    }

    #[test]
    fn validation_of_a_wal_store_preserves_persistent_source_entries_and_bytes() {
        let root = TempDir::new().expect("temporary validation root");
        let database = root.path().join("state.sqlite");
        let mut connection = rusqlite::Connection::open(&database).expect("fixture database");
        run_migrations(&mut connection, None).expect("fixture migrations");
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .expect("WAL fixture");
        connection
            .pragma_update(None, "wal_autocheckpoint", 0)
            .expect("disable fixture checkpoint");
        connection
            .execute(
                "INSERT INTO projection_projects (
                   project_id, title, workspace_root, default_model_selection_json,
                   scripts_json, created_at, updated_at, deleted_at
                 ) VALUES ('validation-project', 'Validation project', '/tmp/validation', NULL,
                           '{}', '2026-08-10T00:00:00Z', '2026-08-10T00:00:00Z', NULL)",
                [],
            )
            .expect("uncheckpointed fixture write");
        let before = persistent_directory_snapshot(root.path());

        validate_existing_bibcode_store(&database, &CancellationToken::new())
            .expect("valid WAL store");

        assert_eq!(persistent_directory_snapshot(root.path()), before);

        let crash_root = TempDir::new().expect("temporary crash-left validation root");
        let crash_database = crash_root.path().join("state.sqlite");
        std::fs::copy(&database, &crash_database).expect("copy stable main database fixture");
        std::fs::copy(
            sqlite_sidecar(&database, "-wal"),
            sqlite_sidecar(&crash_database, "-wal"),
        )
        .expect("copy stable WAL fixture");
        let without_shared_memory = persistent_directory_snapshot(crash_root.path());

        validate_existing_bibcode_store(&crash_database, &CancellationToken::new())
            .expect("valid crash-left WAL store without source SHM");

        assert_eq!(
            persistent_directory_snapshot(crash_root.path()),
            without_shared_memory
        );
        let entries = directory_entry_names(crash_root.path());
        assert!(entries.contains(&std::ffi::OsString::from("state.sqlite")));
        assert!(entries.contains(&std::ffi::OsString::from("state.sqlite-wal")));
        assert!(
            entries.iter().all(|entry| {
                entry == "state.sqlite"
                    || entry == "state.sqlite-wal"
                    || entry == "state.sqlite-shm"
            }),
            "validation may create only SQLite's volatile SHM coordination entry: {entries:?}"
        );
    }

    #[test]
    fn validation_remains_coherent_when_wal_is_checkpointed_after_source_open() {
        let root = TempDir::new().expect("temporary validation root");
        let database = root.path().join("state.sqlite");
        let mut writer = rusqlite::Connection::open(&database).expect("fixture database");
        writer
            .pragma_update(None, "journal_mode", "WAL")
            .expect("WAL fixture");
        writer
            .pragma_update(None, "wal_autocheckpoint", 0)
            .expect("disable fixture checkpoint");
        run_migrations(&mut writer, None).expect("fixture migrations remain in WAL");
        assert!(
            sqlite_sidecar(&database, "-wal")
                .metadata()
                .expect("fixture WAL")
                .len()
                > 0
        );

        validate_existing_bibcode_store_with_barrier(&database, &CancellationToken::new(), || {
            let checkpoint = writer
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .expect("checkpoint fixture WAL");
            assert_eq!(checkpoint.0, 0, "checkpoint was not blocked");
            Ok(())
        })
        .expect("valid store must remain recognizable across checkpoint reset");
    }

    #[test]
    fn validation_yields_between_positive_page_batches_for_a_live_checkpoint() {
        let root = TempDir::new().expect("temporary validation root");
        let database = root.path().join("state.sqlite");
        let mut writer = rusqlite::Connection::open(&database).expect("fixture database");
        writer
            .pragma_update(None, "page_size", 512)
            .expect("small fixture page size");
        writer
            .pragma_update(None, "journal_mode", "WAL")
            .expect("WAL fixture");
        writer
            .pragma_update(None, "wal_autocheckpoint", 0)
            .expect("disable fixture checkpoint");
        run_migrations(&mut writer, None).expect("fixture migrations");
        writer
            .execute_batch(
                "CREATE TABLE validation_backup_padding (payload BLOB NOT NULL);
                 INSERT INTO validation_backup_padding (payload) VALUES (zeroblob(262144));
                 PRAGMA wal_checkpoint(TRUNCATE);",
            )
            .expect("multi-batch fixture");

        let mut steps = Vec::new();
        let mut checkpoint_between_batches = false;
        validate_existing_bibcode_store_with_control(
            &database,
            &CancellationToken::new(),
            std::time::Duration::from_secs(1),
            || Ok(()),
            |state, progress| {
                steps.push((state, progress.remaining, progress.pagecount));
                if steps.len() == 1 {
                    assert_eq!(state, rusqlite::backup::StepResult::More);
                    assert!(progress.remaining > 0);
                    writer
                        .execute(
                            "UPDATE validation_backup_padding SET payload = zeroblob(262144)",
                            [],
                        )
                        .expect("commit between backup batches");
                    let busy = writer
                        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                            row.get::<_, i64>(0)
                        })
                        .expect("checkpoint between backup batches");
                    assert_eq!(busy, 0, "backup batch retained the source lock");
                    checkpoint_between_batches = true;
                }
                Ok(())
            },
        )
        .expect("valid store remains coherent across batched backup");

        assert!(checkpoint_between_batches);
        assert!(
            steps.len() > 1,
            "validation must use multiple bounded steps"
        );
        assert_eq!(
            steps.last().map(|step| step.0),
            Some(rusqlite::backup::StepResult::Done)
        );
    }

    #[test]
    fn validation_busy_exhaustion_is_bounded_and_preserves_the_store() {
        let root = TempDir::new().expect("temporary validation root");
        let database = root.path().join("state.sqlite");
        let mut writer = rusqlite::Connection::open(&database).expect("fixture database");
        run_migrations(&mut writer, None).expect("fixture migrations");
        writer
            .execute_batch("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;")
            .expect("hold exclusive source lock");
        let before = persistent_directory_snapshot(root.path());
        let marker = root.path().join("environment-id");

        let started = std::time::Instant::now();
        let error = validate_existing_bibcode_store_with_control(
            &database,
            &CancellationToken::new(),
            std::time::Duration::from_millis(15),
            || Ok(()),
            |_, _| Ok(()),
        )
        .expect_err("exclusive source lock must exhaust the validation bound");

        assert!(matches!(
            error,
            super::ExistingStoreValidationError::Unsafe { .. }
        ));
        assert!(
            error.to_string().contains("deadline"),
            "deadline exhaustion must remain typed and diagnostic: {error}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_millis(250),
            "test-configured validation bound must not fall back to five seconds"
        );
        assert_eq!(persistent_directory_snapshot(root.path()), before);
        assert!(!marker.exists(), "validation never publishes a marker");
        writer
            .execute_batch("ROLLBACK")
            .expect("release fixture lock");
    }

    #[test]
    fn validation_deadline_interrupts_post_backup_inspection_without_mutation() {
        let root = TempDir::new().expect("temporary validation root");
        let database = root.path().join("state.sqlite");
        let marker = root.path().join("environment-id");
        let marker_bytes = b"b6b9080d-0544-4d79-9904-e265c6c1a8fd\n";
        std::fs::write(&marker, marker_bytes).expect("fixture marker");
        let mut connection = rusqlite::Connection::open(&database).expect("fixture database");
        run_migrations(&mut connection, None).expect("fixture migrations");
        drop(connection);
        let before = persistent_directory_snapshot(root.path());
        let entered_inspection = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let progress_entered = entered_inspection.clone();

        let started = std::time::Instant::now();
        let error = validate_existing_bibcode_store_with_inspection_control(
            &database,
            &CancellationToken::new(),
            std::time::Duration::from_millis(250),
            || Ok(()),
            |_, _| Ok(()),
            move || {
                progress_entered.store(true, std::sync::atomic::Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(300));
            },
        )
        .expect_err("post-backup inspection must observe the absolute deadline");

        assert!(entered_inspection.load(std::sync::atomic::Ordering::SeqCst));
        assert!(matches!(
            error,
            super::ExistingStoreValidationError::Unsafe { .. }
        ));
        let error_text = error.to_string();
        assert!(
            error_text.contains("deadline") && error_text.contains("post-backup SQLite inspection"),
            "deadline interruption remains typed and diagnostic: {error}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(persistent_directory_snapshot(root.path()), before);
        assert_eq!(std::fs::read(marker).expect("marker remains"), marker_bytes);
    }

    #[test]
    fn validation_never_materializes_store_bytes_in_global_temp() {
        let root = TempDir::new().expect("temporary validation root");
        let database = root.path().join("state.sqlite");
        let mut connection = rusqlite::Connection::open(&database).expect("fixture database");
        run_migrations(&mut connection, None).expect("fixture migrations");
        drop(connection);
        let artifacts_before = validation_artifacts();

        let error = validate_existing_bibcode_store_with_barrier(
            &database,
            &CancellationToken::new(),
            || {
                if validation_artifacts() != artifacts_before {
                    return Err(super::ExistingStoreValidationError::Unsafe {
                        path: database.clone(),
                        detail: "validation materialized store bytes in global temp".to_owned(),
                    });
                }
                Err(super::ExistingStoreValidationError::Unsafe {
                    path: database.clone(),
                    detail: "forced validation cancellation".to_owned(),
                })
            },
        )
        .expect_err("forced validation cancellation");

        assert!(
            error.to_string().contains("forced validation cancellation"),
            "validation must reach the forced in-memory cancellation seam: {error}"
        );
        assert_eq!(validation_artifacts(), artifacts_before);
    }

    fn persistent_directory_snapshot(path: &std::path::Path) -> Vec<(std::ffi::OsString, Vec<u8>)> {
        let mut entries = std::fs::read_dir(path)
            .expect("snapshot directory")
            .filter_map(|entry| {
                let entry = entry.expect("snapshot entry");
                if entry.file_name().to_string_lossy().ends_with("-shm") {
                    return None;
                }
                let file_type = entry.file_type().expect("snapshot entry type");
                let bytes = if file_type.is_file() {
                    std::fs::read(entry.path()).expect("snapshot entry bytes")
                } else {
                    Vec::new()
                };
                Some((entry.file_name(), bytes))
            })
            .collect::<Vec<_>>();
        entries.sort_by(|left, right| left.0.cmp(&right.0));
        entries
    }

    fn directory_entry_names(path: &std::path::Path) -> Vec<std::ffi::OsString> {
        let mut entries = std::fs::read_dir(path)
            .expect("snapshot directory")
            .map(|entry| entry.expect("snapshot entry").file_name())
            .collect::<Vec<_>>();
        entries.sort();
        entries
    }

    fn validation_artifacts() -> Vec<std::ffi::OsString> {
        let mut entries = std::fs::read_dir(std::env::temp_dir())
            .expect("global temporary directory")
            .filter_map(|entry| {
                let name = entry.ok()?.file_name();
                name.to_string_lossy()
                    .starts_with("bibcode-store-validation-")
                    .then_some(name)
            })
            .collect::<Vec<_>>();
        entries.sort();
        entries
    }

    fn assert_delivery_schema(connection: &rusqlite::Connection) -> rusqlite::Result<()> {
        let columns = |table: &str| -> rusqlite::Result<Vec<DeliveryColumn>> {
            connection
                .prepare(&format!("PRAGMA table_info({table})"))?
                .query_map([], |row| {
                    Ok((
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })?
                .collect()
        };
        assert_eq!(
            columns("orchestration_command_receipts")?
                .into_iter()
                .find(|column| column.0 == "payload_digest"),
            Some(("payload_digest".to_owned(), "TEXT".to_owned(), 0, None, 0))
        );
        for name in [
            "delivery_state",
            "delivery_provider",
            "delivery_detail",
            "delivery_reason",
            "delivery_provider_instance_id",
        ] {
            assert_eq!(
                columns("projection_thread_messages")?
                    .into_iter()
                    .find(|column| column.0 == name),
                Some((name.to_owned(), "TEXT".to_owned(), 0, None, 0))
            );
        }
        assert_eq!(
            columns("provider_turn_outbox")?,
            vec![
                ("command_id".to_owned(), "TEXT".to_owned(), 0, None, 1),
                ("thread_id".to_owned(), "TEXT".to_owned(), 1, None, 0),
                ("message_id".to_owned(), "TEXT".to_owned(), 1, None, 0),
                (
                    "provider_instance_id".to_owned(),
                    "TEXT".to_owned(),
                    1,
                    None,
                    0
                ),
                ("provider_kind".to_owned(), "TEXT".to_owned(), 1, None, 0),
                (
                    "provider_session_id".to_owned(),
                    "TEXT".to_owned(),
                    0,
                    None,
                    0
                ),
                ("delivery_key".to_owned(), "TEXT".to_owned(), 1, None, 0),
                ("payload_json".to_owned(), "TEXT".to_owned(), 1, None, 0),
                ("state".to_owned(), "TEXT".to_owned(), 1, None, 0),
                (
                    "attempts".to_owned(),
                    "INTEGER".to_owned(),
                    1,
                    Some("0".to_owned()),
                    0
                ),
                ("last_error".to_owned(), "TEXT".to_owned(), 0, None, 0),
                ("created_at".to_owned(), "TEXT".to_owned(), 1, None, 0),
                ("updated_at".to_owned(), "TEXT".to_owned(), 1, None, 0),
                (
                    "mode".to_owned(),
                    "TEXT".to_owned(),
                    1,
                    Some("'start'".to_owned()),
                    0
                ),
                (
                    "held".to_owned(),
                    "INTEGER".to_owned(),
                    1,
                    Some("0".to_owned()),
                    0
                ),
                ("failure_reason".to_owned(), "TEXT".to_owned(), 0, None, 0),
                (
                    "claimed_once".to_owned(),
                    "INTEGER".to_owned(),
                    1,
                    Some("0".to_owned()),
                    0
                ),
            ]
        );
        assert_eq!(
            columns("orchestration_attachment_refs")?,
            vec![
                ("command_id".to_owned(), "TEXT".to_owned(), 1, None, 1),
                ("attachment_id".to_owned(), "TEXT".to_owned(), 1, None, 2),
                ("content_digest".to_owned(), "TEXT".to_owned(), 0, None, 0),
                ("size_bytes".to_owned(), "INTEGER".to_owned(), 1, None, 0)
            ]
        );
        for (table, expected_columns) in [
            (
                "provider_turn_outbox",
                vec![
                    "command_id",
                    "thread_id",
                    "message_id",
                    "provider_instance_id",
                    "provider_kind",
                    "provider_session_id",
                    "delivery_key",
                    "payload_json",
                    "state",
                    "attempts",
                    "last_error",
                    "created_at",
                    "updated_at",
                    "mode",
                    "held",
                    "failure_reason",
                    "claimed_once",
                ],
            ),
            (
                "orchestration_attachment_refs",
                vec![
                    "command_id",
                    "attachment_id",
                    "content_digest",
                    "size_bytes",
                ],
            ),
        ] {
            let columns = connection
                .prepare(&format!("PRAGMA table_info({table})"))?
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(columns, expected_columns);
        }
        for table in ["provider_turn_outbox", "orchestration_attachment_refs"] {
            let foreign_keys = connection
                .prepare(&format!("PRAGMA foreign_key_list({table})"))?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(6)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(
                foreign_keys,
                vec![(
                    "orchestration_command_receipts".to_owned(),
                    "command_id".to_owned(),
                    "command_id".to_owned(),
                    "CASCADE".to_owned()
                )]
            );
        }
        for (index, columns, unique) in [
            (
                "idx_provider_turn_outbox_thread_state",
                vec!["thread_id", "state", "created_at", "command_id"],
                0_i64,
            ),
            (
                "idx_provider_turn_outbox_message",
                vec!["message_id"],
                1_i64,
            ),
            (
                "idx_orchestration_attachment_refs_attachment",
                vec!["attachment_id"],
                0_i64,
            ),
        ] {
            let index_meta = connection.query_row(
                &format!(
                    "SELECT name, [unique] FROM pragma_index_list('{}') WHERE name = ?",
                    if index.starts_with("idx_orchestration") {
                        "orchestration_attachment_refs"
                    } else {
                        "provider_turn_outbox"
                    }
                ),
                [index],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )?;
            assert_eq!(index_meta, (index.to_owned(), unique));
            let actual = connection
                .prepare(&format!("PRAGMA index_info({index})"))?
                .query_map([], |row| row.get::<_, String>(2))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(actual, columns);
        }
        connection.execute(
            "INSERT OR IGNORE INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status) VALUES ('schema-invalid-command', 'thread', 'thread-1', '2026-08-01T00:00:00Z', 0, 'accepted')",
            [],
        )?;
        assert!(connection.execute(
            "INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, delivery_key, payload_json, state, created_at, updated_at) VALUES ('schema-invalid-command', 'thread-1', 'schema-invalid-message', 'codex', 'codex', 'key', '{}', 'not-a-state', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z')",
            [],
        ).is_err());
        Ok(())
    }

    #[test]
    fn migration_50_preserves_deliveries_and_accepts_queued_modes() -> rusqlite::Result<()> {
        for upgrade in [false, true] {
            let mut connection = rusqlite::Connection::open_in_memory()?;
            connection.execute_batch("PRAGMA foreign_keys = ON")?;
            run_migrations(&mut connection, if upgrade { Some(49) } else { None })?;
            connection.execute_batch(
                r#"INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
                 VALUES ('queue-command', 'thread', 'queue-thread', 'created', 7, 'accepted');
                 INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at)
                 VALUES ('queue-command', 'queue-thread', 'queue-message', 'instance', 'codex', 'session', 'delivery-key', '{"text":"preserved"}', 'pending', 3, 'detail', 'created', 'updated');"#,
            )?;
            run_migrations(&mut connection, None)?;
            let stored = connection.query_row(
                "SELECT json_array(command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at, mode, held) FROM provider_turn_outbox",
                [], |row| row.get::<_, String>(0),
            )?;
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&stored).unwrap(),
                serde_json::json!([
                    "queue-command",
                    "queue-thread",
                    "queue-message",
                    "instance",
                    "codex",
                    "session",
                    "delivery-key",
                    "{\"text\":\"preserved\"}",
                    "pending",
                    3,
                    "detail",
                    "created",
                    "updated",
                    "start",
                    0
                ])
            );
            connection.execute(
                "UPDATE provider_turn_outbox SET state = 'queued', mode = 'steer', held = 1",
                [],
            )?;
            assert!(
                connection
                    .execute("UPDATE provider_turn_outbox SET mode = 'x'", [])
                    .is_err()
            );
            assert!(
                connection
                    .execute("UPDATE provider_turn_outbox SET state = 'x'", [])
                    .is_err()
            );
            for index in [
                "idx_provider_turn_outbox_thread_state",
                "idx_provider_turn_outbox_message",
            ] {
                assert!(connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?)",
                    [index],
                    |row| row.get::<_, bool>(0)
                )?);
            }
            connection.execute(
                "DELETE FROM orchestration_command_receipts WHERE command_id = 'queue-command'",
                [],
            )?;
            assert_eq!(
                connection.query_row("SELECT COUNT(*) FROM provider_turn_outbox", [], |row| row
                    .get::<_, i64>(0))?,
                0
            );
        }
        Ok(())
    }

    #[test]
    fn migration_51_preserves_old_deliveries_without_failure_reasons() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(50))?;
        connection.execute_batch(
            "INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
             VALUES ('failed-command', 'thread', 'thread-1', 'created', 7, 'accepted');
             INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at)
             VALUES ('failed-command', 'thread-1', 'message-1', 'codex', 'codex', 'key', '{}', 'failed', 1, 'refused', 'created', 'updated');
             INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at, delivery_state, delivery_provider, delivery_detail, delivery_mode, delivery_held)
             VALUES ('message-1', 'thread-1', 'user', 'preserved', 0, 'created', 'updated', 'failed', 'codex', 'refused', 'start', 0);",
        )?;

        run_migrations(&mut connection, None)?;
        for (table, column) in [
            ("provider_turn_outbox", "failure_reason"),
            ("projection_thread_messages", "delivery_reason"),
            (
                "projection_thread_messages",
                "delivery_provider_instance_id",
            ),
        ] {
            let reason =
                connection.query_row(&format!("SELECT {column} FROM {table}"), [], |row| {
                    row.get::<_, Option<String>>(0)
                })?;
            assert_eq!(reason, None);
            let column = connection.query_row(
                &format!("SELECT type, [notnull], dflt_value FROM pragma_table_info('{table}') WHERE name = ?"),
                [column],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, Option<String>>(2)?)),
            )?;
            assert_eq!(column, ("TEXT".to_owned(), 0, None));
        }
        assert_eq!(
            connection.query_row(
                "SELECT state, last_error FROM provider_turn_outbox",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?,
            ("failed".to_owned(), "refused".to_owned())
        );
        assert_eq!(connection.query_row(
            "SELECT text, delivery_state, delivery_detail, delivery_mode, delivery_held FROM projection_thread_messages", [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, bool>(4)?)),
        )?, ("preserved".to_owned(), "failed".to_owned(), "refused".to_owned(), "start".to_owned(), false));
        assert!(run_migrations(&mut connection, None)?.is_empty());
        let transaction = connection.transaction()?;
        super::migration_051(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    #[test]
    fn exposes_all_ordered_migration_metadata() {
        let ids = MIGRATIONS
            .iter()
            .map(|migration| migration.id)
            .collect::<Vec<_>>();

        assert_eq!(ids, (1..=80).collect::<Vec<_>>());
        assert_eq!(MIGRATIONS[0].name, "OrchestrationEvents");
        assert_eq!(MIGRATIONS[33].name, "ActivityProjection");
        assert_eq!(MIGRATIONS[34].name, "ActivityJournalEventKeyNamespace");
        assert_eq!(MIGRATIONS[35].name, "ActivityEventIdempotencyLedger");
        assert_eq!(MIGRATIONS[36].name, "ActivityEntryRetentionOwners");
        assert_eq!(MIGRATIONS[37].name, "ActivityRecordRetentionCounts");
        assert_eq!(MIGRATIONS[38].name, "DurableProviderTurnDelivery");
        assert_eq!(MIGRATIONS[39].name, "ProjectionProjectWorktreeDiscovery");
        assert_eq!(
            MIGRATIONS[40].name,
            "ProjectionProjectWorktreeRepositoryKey"
        );
        assert_eq!(MIGRATIONS[41].name, "ProjectWorktreeRepositoryPins");
        assert_eq!(MIGRATIONS[42].name, "DurableWorktreeRemovalReceipts");
        assert_eq!(MIGRATIONS[43].name, "ProjectionThreadSessionErrorClass");
        assert_eq!(MIGRATIONS[75].name, "AgentMessages");
        assert_eq!(MIGRATIONS[76].name, "UserInputActivityPartialIndex");
        assert_eq!(MIGRATIONS[44].name, "ProjectionThreadUnresolvedDelivery");
        assert_eq!(MIGRATIONS[47].name, "AuthAuthorityRevision");
        assert_eq!(MIGRATIONS[48].name, "AuthPairingDeliveryState");
        assert_eq!(MIGRATIONS[45].name, "AuthPairingReach");
        assert_eq!(MIGRATIONS[46].name, "AuthPairingOfferIdempotency");
        assert_eq!(MIGRATIONS[52].name, "PullRequestSnapshots");
        assert_eq!(MIGRATIONS[53].name, "ProjectionThreadHostThread");
        assert_eq!(MIGRATIONS[54].name, "ProjectionThreadReasoning");
        assert_eq!(MIGRATIONS[55].name, "ThreadCompactions");
        assert_eq!(MIGRATIONS[62].name, "ProjectionTurnCheckpointDiffAvailable");
        assert_eq!(MIGRATIONS[63].name, "ThreadHistoryWindow");

        let migration = Migration::new(99, "RuntimeFixture", migration_001);
        assert_eq!(migration.id, 99);
        assert_eq!(migration.name, "RuntimeFixture");
    }

    #[test]
    fn migration_49_adds_active_pairing_delivery_state() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(48))?;
        connection.execute(
            "INSERT INTO auth_sessions (
               session_id, subject, scopes, method, client_device_type, issued_at, expires_at
             ) VALUES ('legacy-session', 'legacy-user', '[]', 'bearer-access-token', 'desktop',
               '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')",
            [],
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| (migration.id, migration.name))
                .collect::<Vec<_>>(),
            vec![
                (49, "AuthPairingDeliveryState"),
                (50, "QueuedTurnDeliveries"),
                (51, "TurnDeliveryFailureReason"),
                (52, "ProjectRepositoryIdentity"),
                (53, "PullRequestSnapshots"),
                (54, "ProjectionThreadHostThread"),
                (55, "ProjectionThreadReasoning"),
                (56, "ThreadCompactions"),
                (57, "ProjectionThreadAgentStatus"),
                (58, "McpClientAccessAndRequests"),
                (59, "McpToolOutcomes"),
                (60, "McpActorAttribution"),
                (61, "Webhooks"),
                (62, "McpOAuth"),
                (63, "ProjectionTurnCheckpointDiffAvailable"),
                (64, "ThreadHistoryWindow"),
                (65, "ProviderTurnOutboxClaimedOnce"),
                (66, "WebhookBearerSecret"),
                (67, "ProjectionThreadSideChat"),
                (68, "WebhookStatusKinds"),
                (69, "ProjectionThreadMessagesQueuedIndex"),
                (70, "McpNamedClients"),
                (71, "McpNamedClientTakeOver"),
                (72, "WorktreeCreationRecords"),
                (73, "ProjectCodeReviewPrompt"),
                (74, "ProjectionThreadCodeReview"),
                (75, "SendRequests"),
                (76, "AgentMessages"),
                (77, "UserInputActivityPartialIndex"),
                (78, "ProjectionThreadSessionLastErrorReason"),
                (79, "AuthSessionRenewalBinding"),
                (80, "ProjectionPendingApprovalsCompositeKey"),
            ],
        );
        assert_eq!(
            connection.query_row(
                "SELECT delivery_state FROM auth_sessions WHERE session_id = 'legacy-session'",
                [],
                |row| row.get::<_, String>(0),
            )?,
            "active",
        );
        Ok(())
    }

    /// Before migration 63 a capture refused only an `error` predecessor, so a `ready` turn
    /// after a `missing` one may hold a diff read against a leftover ref. The migration distrusts
    /// every `ready` turn whose predecessor is not `ready`; turn 1 (ref 0) and turns after a
    /// `ready` one keep their diffs.
    #[test]
    fn the_diff_flag_migration_distrusts_a_ready_turn_after_an_untrusted_predecessor()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(62))?;
        let files = r#"[{"path":"a.rs","kind":"modified","additions":1,"deletions":1}]"#;
        for (thread, turn_count, status) in [
            ("legacy", 1, "ready"),
            ("legacy", 2, "ready"),
            ("legacy", 3, "missing"),
            ("legacy", 4, "ready"),
            ("control", 1, "ready"),
            ("control", 2, "ready"),
        ] {
            connection.execute(
                "INSERT INTO projection_turns (
                   thread_id, turn_id, state, requested_at, checkpoint_turn_count,
                   checkpoint_ref, checkpoint_status, checkpoint_files_json
                 ) VALUES (?1, ?2, 'completed', '2026-10-01T00:00:00Z', ?3, ?2, ?4, ?5)",
                rusqlite::params![
                    thread,
                    format!("turn-{turn_count}"),
                    turn_count,
                    status,
                    if status == "ready" { files } else { "[]" },
                ],
            )?;
        }

        run_migrations(&mut connection, None)?;

        let row = |thread: &str, turn_count: i64| {
            connection.query_row(
                "SELECT checkpoint_diff_available, checkpoint_files_json FROM projection_turns
                 WHERE thread_id = ?1 AND checkpoint_turn_count = ?2",
                rusqlite::params![thread, turn_count],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
        };
        assert_eq!(row("legacy", 4)?, (0, "[]".to_owned()));
        for (thread, turn_count) in [("legacy", 1), ("legacy", 2), ("control", 1), ("control", 2)] {
            assert_eq!(
                row(thread, turn_count)?,
                (1, files.to_owned()),
                "{thread} {turn_count}"
            );
        }
        Ok(())
    }

    #[test]
    fn activity_journal_key_namespace_migration_preserves_legacy_identity_domain()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(34))?;
        connection.execute(
            "INSERT INTO activity_scopes (
               scope_id, source_kind, thread_id, generation_id, provider_name,
               capabilities_json, observation_state, section_health_json, created_at, updated_at
             ) VALUES (
               'scope:legacy', 'thread', 'legacy', 'legacy', 'codex',
               '{}', 'live', '{}', '2026-07-22T12:00:00Z', '2026-07-22T12:00:00Z'
             )",
            [],
        )?;
        connection.execute(
            "INSERT INTO activity_journal (
               scope_id, revision, native_event_key, delta_json, created_at
             ) VALUES ('scope:legacy', 1, 'activity:v2:alias', '{}', '2026-07-22T12:00:00Z')",
            [],
        )?;

        run_migrations(&mut connection, None)?;

        let namespace = connection.query_row(
            "SELECT event_key_namespace FROM activity_journal
             WHERE scope_id = 'scope:legacy' AND revision = 1",
            [],
            |row| row.get::<_, String>(0),
        )?;
        assert_eq!(namespace, "legacy");
        connection.execute(
            "INSERT INTO activity_journal (
               scope_id, revision, event_key_namespace, native_event_key, delta_json, created_at
             ) VALUES (
               'scope:legacy', 2, 'canonical', 'activity:v2:alias', '{}',
               '2026-07-22T12:00:01Z'
             )",
            [],
        )?;
        assert_eq!(
            connection.query_row(
                "SELECT COUNT(*) FROM activity_journal WHERE scope_id = 'scope:legacy'",
                [],
                |row| row.get::<_, i64>(0),
            )?,
            2
        );
        Ok(())
    }

    #[test]
    fn terminal_ownership_lookup_uses_terminal_first_index() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, None)?;

        let plan = connection.query_row(
            "EXPLAIN QUERY PLAN
             SELECT 1 FROM activity_scopes
             WHERE source_kind = 'terminal' AND terminal_id = ?
               AND thread_id <> ? AND is_current = 1
             LIMIT 1",
            rusqlite::params!["terminal:shared", "thread:current"],
            |row| row.get::<_, String>(3),
        )?;

        assert!(
            plan.contains("idx_activity_scopes_current_terminal_owner"),
            "unexpected query plan: {plan}"
        );
        Ok(())
    }

    #[test]
    fn migrates_fresh_database_and_resumes_from_a_cutoff() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;

        let first = run_migrations(&mut connection, Some(16))?;
        assert_eq!(first.len(), 16);
        assert_eq!(first[0].id, 1);
        assert_eq!(first[15].id, 16);

        let second = run_migrations(&mut connection, None)?;
        assert_eq!(second.len(), 64);
        assert_eq!(second[0].id, 17);
        assert_eq!(second[35].id, 52);
        assert_eq!(second[36].id, 53);
        assert_eq!(second[37].id, 54);
        assert_eq!(second[38].id, 55);
        assert_eq!(second[39].id, 56);
        assert_eq!(second[40].id, 57);
        assert_eq!(second[41].id, 58);
        assert_eq!(second[42].id, 59);
        assert_eq!(second[43].id, 60);
        assert_eq!(second[44].id, 61);

        let third = run_migrations(&mut connection, None)?;
        assert!(third.is_empty());

        let application_table_count = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master \
             WHERE type = 'table' \
               AND name NOT IN ('effect_sql_migrations', 'sqlite_sequence')",
            [],
            |row| row.get::<_, u32>(0),
        )?;
        assert_eq!(application_table_count, 43);
        assert_delivery_schema(&connection)?;

        Ok(())
    }

    #[test]
    fn migration_39_adds_delivery_storage_and_backfills_attachment_references()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(38))?;
        connection.execute(
            "INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status) VALUES ('command-1', 'thread', 'thread-1', '2026-08-01T00:00:00Z', 1, 'accepted')",
            [],
        )?;
        connection.execute(
            "INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rusqlite::params![
                "event-1",
                "thread",
                "thread-1",
                1,
                "thread.message-sent",
                "2026-08-01T00:00:00Z",
                "command-1",
                Option::<String>::None,
                "command-1",
                "client",
                r#"{"threadId":"thread-1","messageId":"message-1","role":"user","text":"ship it","attachments":[{"id":"attachment-1","sizeBytes":3}]}"#,
                "{}",
            ],
        )?;

        run_migrations(&mut connection, None)?;

        let table_exists = |table: &str| -> rusqlite::Result<bool> {
            connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?)",
                [table],
                |row| row.get(0),
            )
        };
        let column_exists = |table: &str, column: &str| -> rusqlite::Result<bool> {
            let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
            let columns = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(columns.iter().any(|candidate| candidate == column))
        };

        for table in ["provider_turn_outbox", "orchestration_attachment_refs"] {
            assert!(table_exists(table)?);
        }
        assert_delivery_schema(&connection)?;
        assert!(column_exists(
            "orchestration_command_receipts",
            "payload_digest"
        )?);
        for column in ["delivery_state", "delivery_provider", "delivery_detail"] {
            assert!(column_exists("projection_thread_messages", column)?);
        }
        assert!(connection.execute(
            "INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, delivery_key, payload_json, state, created_at, updated_at) VALUES ('command-1', 'thread-1', 'invalid-state-message', 'codex', 'codex', 'key', '{}', 'invalid', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z')",
            [],
        ).is_err());
        let reference = connection.query_row(
            "SELECT command_id, attachment_id, content_digest, size_bytes FROM orchestration_attachment_refs",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, i64>(3)?)),
        )?;
        assert_eq!(
            reference,
            ("command-1".to_owned(), "attachment-1".to_owned(), None, 3)
        );

        Ok(())
    }

    #[test]
    fn migration_40_adds_the_default_worktree_discovery_policy_to_existing_projects()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(39))?;
        connection.execute(
            "INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at) VALUES ('project-1', 'Project', 'C:/repo', NULL, '[]', '2026-08-09T00:00:00.000Z', '2026-08-09T00:00:00.000Z', NULL)",
            [],
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60,
                61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        let policy = connection.query_row(
            "SELECT worktree_discovery_json FROM projection_projects WHERE project_id = 'project-1'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        assert_eq!(
            policy,
            r#"{"visibility":"hidden","initialPromptDismissedAt":null,"baselinePaths":[]}"#
        );
        let pin = connection.query_row(
            "SELECT worktree_repository_key FROM projection_projects WHERE project_id = 'project-1'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )?;
        assert_eq!(pin, None);

        Ok(())
    }

    #[test]
    fn migration_41_adds_a_nullable_worktree_repository_identity_pin() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(40))?;
        connection.execute(
            "INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, worktree_discovery_json, created_at, updated_at, deleted_at) VALUES ('project-legacy', 'Legacy', '/repo', NULL, '[]', '{}', '2026-08-09T00:00:00Z', '2026-08-09T00:00:00Z', NULL)",
            [],
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61,
                62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        let pin = connection.query_row(
            "SELECT worktree_repository_key FROM projection_projects WHERE project_id = 'project-legacy'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )?;
        assert_eq!(pin, None);
        Ok(())
    }

    #[test]
    fn migration_42_moves_existing_repository_identity_pins_outside_rebuildable_projections()
    -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(41))?;
        connection.execute(
            "INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, worktree_discovery_json, worktree_repository_key, created_at, updated_at, deleted_at) VALUES ('project-pinned', 'Pinned', '/repo', NULL, '[]', '{}', 'repository-key-a', '2026-08-09T00:00:00Z', '2026-08-09T00:00:00Z', NULL)",
            [],
        )?;

        let applied = run_migrations(&mut connection, None)?;

        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
                63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        let pin = connection.query_row(
            "SELECT repository_key FROM project_worktree_repository_pins WHERE project_id = 'project-pinned'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        assert_eq!(pin, "repository-key-a");
        Ok(())
    }

    #[test]
    fn migration_39_rejects_malformed_legacy_attachment_references() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(38))?;
        connection.execute(
            "INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rusqlite::params!["event-bad", "thread", "thread-1", 1, "thread.message-sent", "2026-08-01T00:00:00Z", "command-bad", Option::<String>::None, "command-bad", "client", r#"{"role":"user","attachments":[{"id":"attachment-bad"}]}"#, "{}"],
        )?;

        assert!(run_migrations(&mut connection, None).is_err());
        assert_eq!(
            connection.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'provider_turn_outbox'",
                [],
                |row| row.get::<_, i64>(0),
            )?,
            0
        );
        Ok(())
    }

    #[test]
    fn migration_43_adds_durable_worktree_removal_receipts() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(42))?;
        assert!(!table_exists(&connection, "worktree_removal_receipts")?);

        run_migrations(&mut connection, None)?;

        assert!(table_exists(&connection, "worktree_removal_receipts")?);
        assert!(
            connection
                .execute(
                    "INSERT INTO worktree_removal_receipts (owner_thread_id, project_cwd, worktree_path, identity_nonce, state, created_at, updated_at) \
                     VALUES ('thread-1', 'C:/repo', 'C:/worktree', 'nonce', 'invalid', '2026-08-14T00:00:00Z', '2026-08-14T00:00:00Z')",
                    [],
                )
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn migration_46_adds_nullable_reach_metadata_to_existing_auth_tables() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(45))?;

        let has_column = |connection: &rusqlite::Connection,
                          table: &str,
                          column: &str|
         -> rusqlite::Result<bool> {
            let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
            let columns = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(columns.iter().any(|candidate| candidate == column))
        };

        for table in ["auth_pairing_links", "auth_sessions"] {
            assert!(!has_column(&connection, table, "reach")?);
            assert!(!has_column(&connection, table, "off_host")?);
        }

        let applied = run_migrations(&mut connection, Some(46))?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [46]
        );
        for table in ["auth_pairing_links", "auth_sessions"] {
            assert!(has_column(&connection, table, "reach")?);
            assert!(has_column(&connection, table, "off_host")?);
        }

        Ok(())
    }

    #[test]
    fn migration_47_adds_the_durable_pairing_offer_ledger() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(46))?;
        assert!(!table_exists(
            &connection,
            "auth_pairing_offer_idempotency"
        )?);

        let applied = run_migrations(&mut connection, Some(47))?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [47]
        );
        assert!(table_exists(&connection, "auth_pairing_offer_idempotency")?);

        let columns = connection
            .prepare("PRAGMA table_info(auth_pairing_offer_idempotency)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            columns,
            [
                "principal_id",
                "idempotency_key",
                "input_fingerprint",
                "pairing_id",
                "result_json",
                "expires_at",
                "cancelled_at",
            ]
        );

        Ok(())
    }

    #[test]
    fn migration_48_adds_the_auth_authority_revision() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(47))?;

        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied
                .iter()
                .map(|migration| migration.id)
                .collect::<Vec<_>>(),
            [
                48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68,
                69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80
            ]
        );
        assert_eq!(
            connection.query_row(
                "SELECT revision FROM auth_authority_state WHERE singleton = 1",
                [],
                |row| row.get::<_, i64>(0),
            )?,
            0
        );
        Ok(())
    }

    #[test]
    fn trusts_an_existing_current_effect_ledger_without_rebuilding_data() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        connection.execute_batch(
            "CREATE TABLE effect_sql_migrations (\
               migration_id integer PRIMARY KEY NOT NULL,\
               created_at datetime NOT NULL DEFAULT current_timestamp,\
               name VARCHAR(255) NOT NULL\
             );\
             INSERT INTO effect_sql_migrations (migration_id, name)\
             VALUES (33, 'ProjectionThreadsKind');\
             CREATE TABLE legacy_user_data (value TEXT NOT NULL);\
             INSERT INTO legacy_user_data (value) VALUES ('keep-me');",
        )?;

        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(applied.len(), 47);
        assert_eq!(applied[0].id, 34);
        assert_eq!(applied[1].id, 35);
        assert_eq!(applied[2].id, 36);
        assert_eq!(applied[3].id, 37);
        assert_eq!(applied[4].id, 38);
        assert_eq!(applied[5].id, 39);
        assert_eq!(applied[6].id, 40);
        assert_eq!(applied[7].id, 41);
        assert_eq!(applied[8].id, 42);
        assert_eq!(applied[9].id, 43);
        assert_eq!(applied[10].id, 44);
        assert_eq!(applied[11].id, 45);
        assert_eq!(applied[12].id, 46);
        assert_eq!(applied[13].id, 47);
        assert_eq!(applied[14].id, 48);
        assert_eq!(applied[15].id, 49);
        assert_eq!(applied[16].id, 50);
        assert_eq!(applied[17].id, 51);
        assert_eq!(applied[18].id, 52);
        assert_eq!(applied[19].id, 53);
        assert_eq!(applied[20].id, 54);
        assert_eq!(applied[21].id, 55);
        assert_eq!(applied[22].id, 56);
        assert_eq!(applied[23].id, 57);
        assert_eq!(applied[24].id, 58);
        assert_eq!(applied[25].id, 59);
        assert_eq!(applied[26].id, 60);
        assert_eq!(applied[27].id, 61);
        let value = connection.query_row("SELECT value FROM legacy_user_data", [], |row| {
            row.get::<_, String>(0)
        })?;
        assert_eq!(value, "keep-me");

        Ok(())
    }

    #[test]
    fn rolls_back_ledger_and_schema_when_a_migration_fails() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(4))?;
        connection.execute_batch("CREATE TABLE projection_projects (dummy TEXT)")?;

        assert!(run_migrations(&mut connection, Some(5)).is_err());

        let latest = connection.query_row(
            "SELECT MAX(migration_id) FROM effect_sql_migrations",
            [],
            |row| row.get::<_, u32>(0),
        )?;
        assert_eq!(latest, 4);

        let created_during_failed_migration = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master \
             WHERE type = 'table' AND name = 'projection_threads'",
            [],
            |row| row.get::<_, u32>(0),
        )?;
        assert_eq!(created_during_failed_migration, 0);

        Ok(())
    }

    #[test]
    fn canonicalizes_legacy_model_options_in_text_json() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(25))?;
        connection.execute(
            "INSERT INTO projection_threads (\
               thread_id, project_id, title, branch, worktree_path, latest_turn_id,\
               created_at, updated_at, deleted_at, runtime_mode, interaction_mode,\
               archived_at, model_selection_json\
             ) VALUES (\
               'thread-1', 'project-1', 'Thread', NULL, NULL, NULL,\
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL,\
               'full-access', 'default', NULL,\
               '{\"provider\":\"codex\",\"model\":\"gpt-5.4\",\"options\":{\"effort\":\"max\",\"fastMode\":false,\"empty\":\"  \",\"count\":2}}'\
             )",
            [],
        )?;

        run_migrations(&mut connection, Some(26))?;

        let selection = connection.query_row(
            "SELECT model_selection_json FROM projection_threads WHERE thread_id = 'thread-1'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        let selection: serde_json::Value = serde_json::from_str(&selection).unwrap();
        assert_eq!(
            selection["options"],
            serde_json::json!([
                { "id": "effort", "value": "max" },
                { "id": "fastMode", "value": false }
            ])
        );

        Ok(())
    }

    #[test]
    fn migration_31_invalidates_role_credentials_and_installs_scope_columns() -> rusqlite::Result<()>
    {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(30))?;
        connection.execute(
            "INSERT INTO auth_sessions (\
               session_id, subject, role, method, issued_at, expires_at\
             ) VALUES ('session-1', 'subject-1', 'admin', 'pairing',\
               '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
            [],
        )?;

        run_migrations(&mut connection, Some(31))?;

        let session_count =
            connection.query_row("SELECT COUNT(*) FROM auth_sessions", [], |row| {
                row.get::<_, u32>(0)
            })?;
        assert_eq!(session_count, 0);

        let columns = connection
            .prepare("PRAGMA table_info(auth_sessions)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(columns.iter().any(|column| column == "scopes"));
        assert!(!columns.iter().any(|column| column == "role"));

        Ok(())
    }

    #[test]
    fn migration_77_partial_index_serves_startup_user_input_query() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, None)?;

        let plan = connection
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT DISTINCT thread_id
                   FROM projection_thread_activities
                  WHERE kind = 'user-input.requested'",
            )?
            .query_map([], |row| row.get::<_, String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .join("\n");
        assert!(
            plan.contains("idx_projection_thread_activities_user_input_requested"),
            "expected startup query to use partial index, got plan:\n{plan}"
        );
        Ok(())
    }

    #[test]
    fn migration_78_adds_last_error_reason_and_handles_missing_projection_table()
    -> rusqlite::Result<()> {
        // 1. Populated pre-78 database upgrades cleanly and preserves existing rows with NULL reason.
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(77))?;
        connection.execute(
            "INSERT INTO projection_thread_sessions (thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, last_error, last_error_class, updated_at) \
             VALUES ('thread-pre78', 'error', 'antigravity', 'antigravity', 'full-access', NULL, 'boom', 'transport_error', '2026-07-16T00:00:00Z')",
            [],
        )?;
        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![78, 79, 80]
        );
        let has_col: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('projection_thread_sessions') WHERE name = 'last_error_reason')",
            [],
            |row| row.get(0),
        )?;
        assert!(has_col);
        let existing_reason: Option<String> = connection.query_row(
            "SELECT last_error_reason FROM projection_thread_sessions WHERE thread_id = 'thread-pre78'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(existing_reason, None);
        connection.execute(
            "UPDATE projection_thread_sessions SET last_error_reason = 'line_too_long' WHERE thread_id = 'thread-pre78'",
            [],
        )?;
        let updated_reason: Option<String> = connection.query_row(
            "SELECT last_error_reason FROM projection_thread_sessions WHERE thread_id = 'thread-pre78'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(updated_reason.as_deref(), Some("line_too_long"));

        // 2. Trusted-ledger restore without projection_thread_sessions succeeds cleanly.
        let mut bare = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut bare, Some(77))?;
        bare.execute_batch("DROP TABLE projection_thread_sessions;")?;
        let applied_bare = run_migrations(&mut bare, None)?;
        assert_eq!(
            applied_bare.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![78, 79, 80]
        );
        Ok(())
    }

    #[test]
    fn migration_79_adds_renews_session_id_and_partial_index() -> rusqlite::Result<()> {
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(78))?;
        connection.execute(
            "INSERT INTO auth_sessions (
               session_id, subject, scopes, method, issued_at, expires_at
             ) VALUES (
               'session-pre79', 'paired-device', '[\"orchestration:read\"]',
               'bearer-access-token', '2026-07-01T00:00:00Z', '2026-07-31T00:00:00Z'
             )",
            [],
        )?;

        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(
            applied.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![79, 80]
        );
        let has_col: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('auth_sessions') WHERE name = 'renews_session_id')",
            [],
            |row| row.get(0),
        )?;
        assert!(has_col);
        let existing_renews: Option<String> = connection.query_row(
            "SELECT renews_session_id FROM auth_sessions WHERE session_id = 'session-pre79'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(existing_renews, None);
        let has_index: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_auth_sessions_renews_session_id')",
            [],
            |row| row.get(0),
        )?;
        assert!(has_index);
        let unique_index_sql: String = connection.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_auth_sessions_pending_renewal'",
            [],
            |row| row.get(0),
        )?;
        assert!(
            unique_index_sql.contains("UNIQUE INDEX")
                && unique_index_sql.contains("pending-pairing")
                && unique_index_sql.contains("renews_session_id IS NOT NULL")
                && unique_index_sql.contains("revoked_at IS NULL"),
            "unexpected unique index sql: {unique_index_sql}"
        );

        let mut bare = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut bare, Some(78))?;
        bare.execute_batch("DROP TABLE auth_sessions;")?;
        let applied_bare = run_migrations(&mut bare, None)?;
        assert_eq!(
            applied_bare.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![79, 80]
        );
        Ok(())
    }

    #[test]
    fn migration_80_rebuilds_pending_approvals_composite_pk_and_recovers_metadata_only_collisions()
    -> rusqlite::Result<()> {
        use rusqlite::params;
        let mut connection = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut connection, Some(79))?;
        let at = "2026-12-04T00:00:00Z";
        for (thread_id, model) in [
            ("thread-a", r#"{"provider":"codex","model":"gpt-5"}"#),
            ("thread-b", r#"{"provider":"claudeAgent","model":"sonnet"}"#),
            ("thread-c", r#"{"provider":"opencode","model":"model"}"#),
        ] {
            connection.execute(
                "INSERT INTO projection_threads (
                   thread_id, project_id, title, model_selection_json, runtime_mode,
                   interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at,
                   deleted_at, pending_approval_count, pending_user_input_count
                 ) VALUES (?1, 'proj-1', ?1, ?2, 'approval-required', 'default', NULL, NULL, NULL, ?3, ?3, NULL, 0, 0)",
                params![thread_id, model, at],
            )?;
        }
        for (seq, thread_id, activity_id) in
            [(1_i64, "thread-a", "act-a"), (2_i64, "thread-b", "act-b")]
        {
            let payload = serde_json::json!({
                "threadId": thread_id,
                "activity": {
                    "id": activity_id,
                    "tone": "approval",
                    "kind": "approval.requested",
                    "summary": "Approval needed",
                    "payload": {},
                    "turnId": "turn-1",
                    "createdAt": at
                }
            })
            .to_string();
            let metadata = serde_json::json!({ "requestId": "req-1" }).to_string();
            connection.execute(
                "INSERT INTO orchestration_events (
                   sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                   occurred_at, command_id, causation_event_id, correlation_id, actor_kind,
                   payload_json, metadata_json
                 ) VALUES (?1, ?2, 'thread', ?3, 1, 'thread.activity-appended', ?4, ?2, NULL, NULL, 'provider', ?5, ?6)",
                params![seq, format!("evt-{seq}"), thread_id, at, payload, metadata],
            )?;
            connection.execute(
                "INSERT INTO projection_thread_activities (
                   activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, written_sequence
                 ) VALUES (?1, ?2, 'turn-1', 'approval', 'approval.requested', 'Approval needed', '{}', ?3, ?4, ?3)",
                params![activity_id, thread_id, seq, at],
            )?;
        }
        connection.execute(
            "INSERT INTO projection_pending_approvals (
               request_id, thread_id, turn_id, status, decision, created_at, resolved_at
             ) VALUES ('req-1', 'thread-a', 'turn-1', 'pending', NULL, ?1, NULL)",
            [at],
        )?;
        let payload_c = serde_json::json!({
            "threadId": "thread-c",
            "activity": {
                "id": "act-c",
                "tone": "approval",
                "kind": "approval.requested",
                "summary": "Approval needed",
                "payload": { "requestId": "req-c", "requestKind": "command" },
                "turnId": "turn-c",
                "createdAt": at
            }
        })
        .to_string();
        connection.execute(
            "INSERT INTO orchestration_events (
               sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
               occurred_at, command_id, causation_event_id, correlation_id, actor_kind,
               payload_json, metadata_json
             ) VALUES (3, 'evt-3', 'thread', 'thread-c', 1, 'thread.activity-appended', ?1, 'evt-3', NULL, NULL, 'provider', ?2, '{}')",
            params![at, payload_c],
        )?;
        connection.execute(
            "INSERT INTO projection_thread_activities (
               activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, written_sequence
             ) VALUES ('act-c', 'thread-c', 'turn-c', 'approval', 'approval.requested', 'Approval needed', '{\"requestId\":\"req-c\",\"requestKind\":\"command\"}', 3, ?1, 3)",
            [at],
        )?;
        connection.execute(
            "INSERT INTO projection_pending_approvals (
               request_id, thread_id, turn_id, status, decision, created_at, resolved_at
             ) VALUES ('req-c', 'thread-c', 'turn-c', 'resolved', 'accept', ?1, ?1)",
            [at],
        )?;
        // Metadata-only user-input question on thread-a must also be backfilled and counted.
        connection.execute(
            "INSERT INTO orchestration_events (
               sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
               occurred_at, command_id, causation_event_id, correlation_id, actor_kind,
               payload_json, metadata_json
             ) VALUES (
               4, 'ev-q-a', 'thread', 'thread-a', 2, 'thread.activity-appended',
               ?1, 'cmd-q-a', NULL, NULL, 'provider',
               '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-q-a\",\"turnId\":\"turn-a\",\"tone\":\"info\",\"kind\":\"user-input.requested\",\"summary\":\"Question\",\"payload\":{\"questions\":[{\"id\":\"k\",\"header\":\"H\",\"question\":\"Q?\",\"options\":[]}]},\"createdAt\":\"2026-12-04T00:00:00Z\"}}',
               '{\"requestId\":\"q-meta-1\"}'
             )",
            [at],
        )?;
        connection.execute(
            "INSERT INTO projection_thread_activities (
               activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, written_sequence
             ) VALUES ('act-q-a', 'thread-a', 'turn-a', 'info', 'user-input.requested', 'Question', '{\"requestId\":null,\"questions\":[{\"id\":\"k\",\"header\":\"H\",\"question\":\"Q?\",\"options\":[]}]}', 2, ?1, 4)",
            [at],
        )?;
        // Non-blocking (isBlocking: false) question on thread-b must count as 0 in pending_user_input_count.
        connection.execute(
            "INSERT INTO projection_thread_activities (
               activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, written_sequence
             ) VALUES ('act-q-nb', 'thread-b', 'turn-1', 'info', 'user-input.requested', 'Optional', '{\"requestId\":\"q-nb\",\"isBlocking\":false,\"questions\":[{\"id\":\"k\",\"header\":\"H\",\"question\":\"Q?\",\"options\":[]}]}', 3, ?1, 5)",
            [at],
        )?;

        // Pre-upgrade reply receipts:
        // - unambiguous confirmed reply (single reply + matching approval.resolved in same opening) stays `accepted`
        // - unconfirmed reply becomes `provider_failed`
        // - competing replies (accept + decline) sharing one approval.resolved(decline) BOTH become `provider_failed`
        // - failed reply on opening 1 before opening 2 reuses the same requestId becomes `provider_failed`,
        //   while opening 2's unambiguous confirmed reply stays `accepted`
        connection.execute(
            "INSERT INTO orchestration_events (
               sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
               command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
             ) VALUES
             (10, 'evt-rep-ok', 'thread', 'thread-a', 10, 'thread.approval-response-requested', ?1, 'cmd-rep-ok', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"confirmed-1\",\"decision\":\"accept\",\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"confirmed-1\"}'),
             (11, 'evt-res-ok', 'thread', 'thread-a', 11, 'thread.activity-appended', ?1, 'cmd-res-ok', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-res-ok\",\"tone\":\"approval\",\"kind\":\"approval.resolved\",\"summary\":\"Approved\",\"payload\":{\"requestId\":\"confirmed-1\",\"decision\":\"accept\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"confirmed-1\"}'),
             (12, 'evt-rep-fail', 'thread', 'thread-a', 12, 'thread.approval-response-requested', ?1, 'cmd-rep-fail', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"failed-1\",\"decision\":\"accept\",\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"failed-1\"}'),
             (20, 'evt-amb-open', 'thread', 'thread-a', 20, 'thread.activity-appended', ?1, 'cmd-amb-open', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-amb-open\",\"tone\":\"approval\",\"kind\":\"approval.requested\",\"summary\":\"Approve\",\"payload\":{\"requestId\":\"amb-1\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"amb-1\"}'),
             (21, 'evt-amb-accept', 'thread', 'thread-a', 21, 'thread.approval-response-requested', ?1, 'cmd-amb-accept', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"amb-1\",\"decision\":\"accept\",\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"amb-1\"}'),
             (22, 'evt-amb-decline', 'thread', 'thread-a', 22, 'thread.approval-response-requested', ?1, 'cmd-amb-decline', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"amb-1\",\"decision\":\"decline\",\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"amb-1\"}'),
             (23, 'evt-amb-res', 'thread', 'thread-a', 23, 'thread.activity-appended', ?1, 'cmd-amb-res', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-amb-res\",\"tone\":\"approval\",\"kind\":\"approval.resolved\",\"summary\":\"Declined\",\"payload\":{\"requestId\":\"amb-1\",\"decision\":\"decline\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"amb-1\"}'),
             (30, 'evt-reuse-open1', 'thread', 'thread-a', 30, 'thread.activity-appended', ?1, 'cmd-reuse-open1', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-reuse-open1\",\"tone\":\"approval\",\"kind\":\"approval.requested\",\"summary\":\"Approve 1\",\"payload\":{\"requestId\":\"reuse-1\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"reuse-1\"}'),
             (31, 'evt-reuse-rep1', 'thread', 'thread-a', 31, 'thread.approval-response-requested', ?1, 'cmd-reuse-rep1', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"reuse-1\",\"decision\":\"accept\",\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"reuse-1\"}'),
             (32, 'evt-reuse-open2', 'thread', 'thread-a', 32, 'thread.activity-appended', ?1, 'cmd-reuse-open2', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-reuse-open2\",\"tone\":\"approval\",\"kind\":\"approval.requested\",\"summary\":\"Approve 2\",\"payload\":{\"requestId\":\"reuse-1\"},\"createdAt\":\"2026-12-04T00:00:01Z\"}}', '{\"requestId\":\"reuse-1\"}'),
             (33, 'evt-reuse-rep2', 'thread', 'thread-a', 33, 'thread.approval-response-requested', ?1, 'cmd-reuse-rep2', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"reuse-1\",\"decision\":\"accept\",\"createdAt\":\"2026-12-04T00:00:01Z\"}', '{\"requestId\":\"reuse-1\"}'),
             (34, 'evt-reuse-res2', 'thread', 'thread-a', 34, 'thread.activity-appended', ?1, 'cmd-reuse-res2', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-reuse-res2\",\"tone\":\"approval\",\"kind\":\"approval.resolved\",\"summary\":\"Approved 2\",\"payload\":{\"requestId\":\"reuse-1\",\"decision\":\"accept\"},\"createdAt\":\"2026-12-04T00:00:01Z\"}}', '{\"requestId\":\"reuse-1\"}'),
             (40, 'evt-exp-open', 'thread', 'thread-a', 40, 'thread.activity-appended', ?1, 'cmd-exp-open', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-exp-open\",\"tone\":\"approval\",\"kind\":\"approval.requested\",\"summary\":\"Approve exp\",\"payload\":{\"requestId\":\"exp-1\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"exp-1\"}'),
             (41, 'evt-exp-rep', 'thread', 'thread-a', 41, 'thread.approval-response-requested', ?1, 'cmd-exp-rep', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"exp-1\",\"decision\":\"accept\",\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"exp-1\"}'),
             (42, 'evt-exp-mid', 'thread', 'thread-a', 42, 'thread.activity-appended', ?1, 'cmd-exp-mid', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-exp-mid\",\"tone\":\"approval\",\"kind\":\"approval.expired\",\"summary\":\"Expired\",\"payload\":{\"requestId\":\"exp-1\"},\"createdAt\":\"2026-12-04T00:00:01Z\"}}', '{\"requestId\":\"exp-1\"}'),
             (43, 'evt-exp-res', 'thread', 'thread-a', 43, 'thread.activity-appended', ?1, 'cmd-exp-res', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-exp-res\",\"tone\":\"approval\",\"kind\":\"approval.resolved\",\"summary\":\"Approved later\",\"payload\":{\"requestId\":\"exp-1\",\"decision\":\"accept\"},\"createdAt\":\"2026-12-04T00:00:02Z\"}}', '{\"requestId\":\"exp-1\"}'),
             (50, 'evt-ui-open-ok', 'thread', 'thread-a', 50, 'thread.activity-appended', ?1, 'cmd-ui-open-ok', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-ui-open-ok\",\"tone\":\"info\",\"kind\":\"user-input.requested\",\"summary\":\"Q\",\"payload\":{\"requestId\":\"ui-ok\",\"questions\":[]},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"ui-ok\"}'),
             (51, 'evt-ui-rep-ok', 'thread', 'thread-a', 51, 'thread.user-input-response-requested', ?1, 'cmd-ui-ok', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"ui-ok\",\"answers\":{\"k\":\"yes\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"ui-ok\"}'),
             (52, 'evt-ui-res-ok', 'thread', 'thread-a', 52, 'thread.activity-appended', ?1, 'cmd-ui-res-ok', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-ui-res-ok\",\"tone\":\"approval\",\"kind\":\"user-input.resolved\",\"summary\":\"Answered\",\"payload\":{\"requestId\":\"ui-ok\",\"answers\":{\"k\":\"yes\"}},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"ui-ok\"}'),
             (53, 'evt-ui-open-bad', 'thread', 'thread-a', 53, 'thread.activity-appended', ?1, 'cmd-ui-open-bad', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-ui-open-bad\",\"tone\":\"info\",\"kind\":\"user-input.requested\",\"summary\":\"Q2\",\"payload\":{\"requestId\":\"ui-bad\",\"questions\":[]},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"ui-bad\"}'),
             (54, 'evt-ui-rep-bad', 'thread', 'thread-a', 54, 'thread.user-input-response-requested', ?1, 'cmd-ui-bad', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"ui-bad\",\"answers\":{\"k\":\"yes\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"ui-bad\"}'),
             (55, 'evt-ui-res-bad', 'thread', 'thread-a', 55, 'thread.activity-appended', ?1, 'cmd-ui-res-bad', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-ui-res-bad\",\"tone\":\"approval\",\"kind\":\"user-input.resolved\",\"summary\":\"Cancelled\",\"payload\":{\"requestId\":\"ui-bad\",\"answers\":{},\"disposition\":\"cancelled\"},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"ui-bad\"}'),
             (56, 'evt-ui-open-empty', 'thread', 'thread-a', 56, 'thread.activity-appended', ?1, 'cmd-ui-open-empty', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-ui-open-empty\",\"tone\":\"info\",\"kind\":\"user-input.requested\",\"summary\":\"Q3\",\"payload\":{\"requestId\":\"ui-empty\",\"questions\":[]},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"ui-empty\"}'),
             (57, 'evt-ui-rep-empty', 'thread', 'thread-a', 57, 'thread.user-input-response-requested', ?1, 'cmd-ui-empty', NULL, NULL, 'client', '{\"threadId\":\"thread-a\",\"requestId\":\"ui-empty\",\"answers\":{},\"createdAt\":\"2026-12-04T00:00:00Z\"}', '{\"requestId\":\"ui-empty\"}'),
             (58, 'evt-ui-res-empty', 'thread', 'thread-a', 58, 'thread.activity-appended', ?1, 'cmd-ui-res-empty', NULL, NULL, 'provider', '{\"threadId\":\"thread-a\",\"activity\":{\"id\":\"act-ui-res-empty\",\"tone\":\"approval\",\"kind\":\"user-input.resolved\",\"summary\":\"Disappeared\",\"payload\":{\"requestId\":\"ui-empty\",\"answers\":{}},\"createdAt\":\"2026-12-04T00:00:00Z\"}}', '{\"requestId\":\"ui-empty\"}')",
            [at],
        )?;
        connection.execute(
            "INSERT INTO orchestration_command_receipts (
               command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest
             ) VALUES
             ('cmd-rep-ok', 'thread', 'thread-a', ?1, 10, 'accepted', NULL, 'dig-ok'),
             ('cmd-rep-fail', 'thread', 'thread-a', ?1, 12, 'accepted', NULL, 'dig-fail'),
             ('cmd-amb-accept', 'thread', 'thread-a', ?1, 21, 'accepted', NULL, 'dig-amb-1'),
             ('cmd-amb-decline', 'thread', 'thread-a', ?1, 22, 'accepted', NULL, 'dig-amb-2'),
             ('cmd-reuse-rep1', 'thread', 'thread-a', ?1, 31, 'accepted', NULL, 'dig-r1'),
             ('cmd-reuse-rep2', 'thread', 'thread-a', ?1, 33, 'accepted', NULL, 'dig-r2'),
             ('cmd-exp-rep', 'thread', 'thread-a', ?1, 41, 'accepted', NULL, 'dig-exp'),
             ('cmd-ui-ok', 'thread', 'thread-a', ?1, 51, 'accepted', NULL, 'dig-ui-ok'),
             ('cmd-ui-bad', 'thread', 'thread-a', ?1, 54, 'accepted', NULL, 'dig-ui-bad'),
             ('cmd-ui-empty', 'thread', 'thread-a', ?1, 57, 'accepted', NULL, 'dig-ui-empty')",
            [at],
        )?;

        let applied = run_migrations(&mut connection, None)?;
        assert_eq!(applied.iter().map(|m| m.id).collect::<Vec<_>>(), vec![80]);
        for (command_id, expected_status) in [
            ("cmd-rep-ok", "accepted"),
            ("cmd-rep-fail", "provider_failed"),
            ("cmd-amb-accept", "provider_failed"),
            ("cmd-amb-decline", "provider_failed"),
            ("cmd-reuse-rep1", "provider_failed"),
            ("cmd-reuse-rep2", "accepted"),
            ("cmd-exp-rep", "provider_failed"),
            ("cmd-ui-ok", "accepted"),
            ("cmd-ui-bad", "provider_failed"),
            ("cmd-ui-empty", "provider_failed"),
        ] {
            let status: String = connection.query_row(
                "SELECT status FROM orchestration_command_receipts WHERE command_id = ?1",
                [command_id],
                |row| row.get(0),
            )?;
            assert_eq!(
                status, expected_status,
                "unexpected migration 80 status for {command_id}"
            );
        }

        for (thread_id, request_id) in [
            ("thread-a", "req-1"),
            ("thread-b", "req-1"),
            ("thread-c", "req-c"),
        ] {
            let status: String = connection.query_row(
                "SELECT status FROM projection_pending_approvals WHERE thread_id = ?1 AND request_id = ?2",
                params![thread_id, request_id],
                |row| row.get(0),
            )?;
            assert_eq!(
                status, "pending",
                "expected pending for ({thread_id}, {request_id})"
            );
            let count: i64 = connection.query_row(
                "SELECT pending_approval_count FROM projection_threads WHERE thread_id = ?1",
                [thread_id],
                |row| row.get(0),
            )?;
            assert_eq!(count, 1, "expected count 1 for {thread_id}");
        }
        for activity_id in ["act-a", "act-b"] {
            let backfilled: Option<String> = connection.query_row(
                "SELECT json_extract(payload_json, '$.requestId') FROM projection_thread_activities WHERE activity_id = ?1",
                [activity_id],
                |row| row.get(0),
            )?;
            assert_eq!(backfilled.as_deref(), Some("req-1"));
        }
        let backfilled_q: Option<String> = connection.query_row(
            "SELECT json_extract(payload_json, '$.requestId') FROM projection_thread_activities WHERE activity_id = 'act-q-a'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(backfilled_q.as_deref(), Some("q-meta-1"));
        let q_count: i64 = connection.query_row(
            "SELECT pending_user_input_count FROM projection_threads WHERE thread_id = 'thread-a'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(q_count, 1);
        let nb_count: i64 = connection.query_row(
            "SELECT pending_user_input_count FROM projection_threads WHERE thread_id = 'thread-b'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(nb_count, 0, "non-blocking question must count as 0");

        // Trusted-ledger restore without projection_pending_approvals succeeds cleanly.
        let mut bare = rusqlite::Connection::open_in_memory()?;
        run_migrations(&mut bare, Some(79))?;
        bare.execute_batch("DROP TABLE projection_pending_approvals;")?;
        let applied_bare = run_migrations(&mut bare, None)?;
        assert_eq!(
            applied_bare.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![80]
        );
        Ok(())
    }
}
