//! Isolated one-shot Antigravity CLI text generation for user-clicked commit messages, PR
//! title/body, and thread titles (#453).
//!
//! Hard invariants:
//! - Never accepts arbitrary caller prompts: only fixed BibCode templates (commit, PR, thread
//!   title).
//! - Invokes `agy --input-format stream-json --output-format stream-json --mode plan --sandbox
//!   --disable-slash-commands --print-timeout <N>s [--model <model>]` (never bare `--print`/`-p`,
//!   never `--dangerously-skip-permissions`, zero prompt/diff bytes in CLI `argv`).
//! - Runs inside a canonical scratch directory verified outside every Git worktree after a
//!   4-boundary fail-closed pre-flight check (hooks/plugins/manifests, MCP servers, host sandbox
//!   availability & default-exposed mounts vs checkout, and effective filesystem/sandbox/tool
//!   grants).
//! - Registers every spawned child in `ProcessAttributionRegistry`, honors RPC cancellation
//!   (including future drop), and enforces a hard server wall-clock deadline.

use std::{
    collections::BTreeSet,
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use super::{
    TextGenerationError, sanitize_commit_subject, sanitize_pr_body, sanitize_pr_title,
    sanitize_thread_title, truncate_utf8_bytes,
};
use crate::{
    diagnostics::{
        AttributionKind, AttributionScope, NativeProcessSampler, ProcessAttributionRegistry,
        ProcessRegistration, ProcessRegistrationMetadata, RegistrationSource,
    },
    process::{
        configure_background_command,
        supervised::{
            StopPolicy, SupervisedOverflow, SupervisedRunError, SupervisedRunRequest,
            run_supervised_with_spawn_observer,
        },
    },
    production::{
        provider_inventory::maintenance_target,
        provider_runtime::{prepare_provider_launch, resolve_provider_executable_with_environment},
    },
    provider::environment::sanitize_provider_subprocess_environment,
    server_settings::ProviderSettingsStore,
};

pub const MAX_CONTEXT_BYTES: usize = 32 * 1024;
pub const MAX_STDIN_BYTES: usize = 48 * 1024;
const DEFAULT_PRINT_TIMEOUT_SECS: u64 = 30;
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const OUTPUT_LIMIT: usize = 256 * 1024;
const MAX_CONFIG_FILE_BYTES: usize = 1024 * 1024;
const CONFIG_READ_CHUNK_BYTES: usize = 64 * 1024;
const MAX_MANIFEST_CHAIN: usize = 64;
const AGENT_CONFIG_DIRS: &[&str] = &[".agents", ".agent", "_agents", "_agent"];

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AntigravityTextGenTarget {
    pub instance_id: String,
    pub binary_path: String,
    pub model: Option<String>,
    pub environment: Vec<(OsString, OsString)>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GeneratedPullRequestContent {
    pub title: String,
    pub body: String,
}

#[derive(Clone, Debug)]
pub struct PreflightEnv {
    pub home_dir: Option<PathBuf>,
    pub temp_dir: PathBuf,
    pub tmpdir_env: Option<PathBuf>,
    pub sandbox_available: bool,
    pub platform_is_windows: bool,
    pub linux_userns_probe_required: bool,
}

impl PreflightEnv {
    #[must_use]
    pub fn from_host() -> Self {
        Self {
            home_dir: dirs::home_dir(),
            temp_dir: std::env::temp_dir(),
            tmpdir_env: std::env::var_os("TMPDIR")
                .map(PathBuf::from)
                .filter(|path| !path.as_os_str().is_empty()),
            sandbox_available: host_sandbox_available(),
            platform_is_windows: cfg!(windows),
            linux_userns_probe_required: cfg!(target_os = "linux"),
        }
    }

    /// Resolves the effective child profile by applying the provider instance's environment
    /// overrides (`HOME`, `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP`, `XDG_CONFIG_HOME`,
    /// `XDG_CACHE_HOME`) so preflight inspects the exact roots the child process will read.
    /// Fails closed if any overridden path is empty or relative.
    pub fn resolve_for_child_environment(
        &self,
        operation: &str,
        target_env: &[(OsString, OsString)],
    ) -> Result<Self, TextGenerationError> {
        let mut effective = self.clone();
        let lookup = |name: &str| -> Option<&OsString> {
            target_env
                .iter()
                .rev()
                .find(|(key, _)| {
                    if self.platform_is_windows {
                        key.to_string_lossy().eq_ignore_ascii_case(name)
                    } else {
                        key.as_os_str() == name
                    }
                })
                .map(|(_, value)| value)
        };
        let parse_abs = |var: &str, raw: &OsString| -> Result<PathBuf, TextGenerationError> {
            if raw.is_empty() {
                return Err(preflight_error(
                    operation,
                    format!("child environment override {var} is empty and cannot be verified."),
                ));
            }
            let path = PathBuf::from(raw);
            if !path.is_absolute() {
                return Err(preflight_error(
                    operation,
                    format!(
                        "child environment override {var} is not absolute and cannot be verified."
                    ),
                ));
            }
            Ok(path)
        };

        let home_override = if self.platform_is_windows {
            lookup("USERPROFILE").or_else(|| lookup("HOME"))
        } else {
            lookup("HOME")
        };
        if let Some(raw_home) = home_override {
            effective.home_dir = Some(parse_abs("HOME", raw_home)?);
        }
        if let Some(raw_tmpdir) = lookup("TMPDIR") {
            let path = parse_abs("TMPDIR", raw_tmpdir)?;
            effective.tmpdir_env = Some(path.clone());
            if !self.platform_is_windows {
                effective.temp_dir = path;
            }
        }
        if let Some(raw_temp) = lookup("TEMP").or_else(|| lookup("TMP")) {
            let path = parse_abs("TEMP", raw_temp)?;
            effective.temp_dir = path;
        }
        Ok(effective)
    }
}

#[cfg(any(target_os = "linux", test))]
fn linux_userns_sandbox_available(
    unpriv_clone: Option<&str>,
    max_user_ns: Option<&str>,
    apparmor_restrict: Option<&str>,
    probe_succeeded: bool,
) -> bool {
    if !probe_succeeded {
        return false;
    }
    let Some(max_ns_raw) = max_user_ns else {
        return false;
    };
    let Ok(max_ns) = max_ns_raw.trim().parse::<u64>() else {
        return false;
    };
    if max_ns == 0 {
        return false;
    }
    if let Some(raw) = unpriv_clone
        && raw.trim() != "1"
    {
        return false;
    }
    if let Some(raw) = apparmor_restrict
        && raw.trim() != "0"
    {
        return false;
    }
    true
}

#[cfg(target_os = "linux")]
static LINUX_USERNS_PROBE_RESULT: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

#[cfg(any(target_os = "linux", all(test, unix)))]
const LINUX_USERNS_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(any(target_os = "linux", all(test, unix)))]
async fn run_supervised_probe_command(
    operation: &str,
    program: &str,
    args: &[&str],
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
) -> Result<bool, TextGenerationError> {
    let mut command = Command::new(program);
    configure_background_command(&mut command);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let registration: Arc<StdMutex<Option<ProcessRegistration>>> = Arc::default();
    let observed = registration.clone();
    let attribution_for_spawn = attribution.cloned();

    let result = run_supervised_with_spawn_observer(
        SupervisedRunRequest {
            command,
            stdin: None,
            timeout: LINUX_USERNS_PROBE_TIMEOUT,
            cleanup_timeout: CLEANUP_TIMEOUT,
            max_output_bytes: 4096,
            stop_policy: StopPolicy::Force,
            overflow: SupervisedOverflow::Truncate,
        },
        cancellation,
        move |pid| {
            let (Some(pid), Some(attribution)) = (pid, attribution_for_spawn) else {
                return;
            };
            let Ok(identity) = NativeProcessSampler::process_identity(pid) else {
                return;
            };
            if let Ok(held) = attribution.register_identity(
                identity,
                ProcessRegistrationMetadata {
                    scope: AttributionScope::External,
                    kind: AttributionKind::Helper,
                    label: "antigravity sandbox probe".to_owned(),
                    source: RegistrationSource::Helper,
                    driver: None,
                    survives_shutdown: false,
                },
            ) {
                *observed.lock().unwrap_or_else(|error| error.into_inner()) = Some(held);
            }
        },
    )
    .await;
    drop(registration);

    match result {
        Ok(output) => Ok(output.status.success()),
        Err(SupervisedRunError::Cancelled) => Err(TextGenerationError {
            operation: operation.to_owned(),
            detail: "Text generation was cancelled.".to_owned(),
        }),
        Err(
            SupervisedRunError::Spawn(_)
            | SupervisedRunError::Pipe { .. }
            | SupervisedRunError::Stdin(_)
            | SupervisedRunError::Read { .. }
            | SupervisedRunError::OutputLimit { .. }
            | SupervisedRunError::Timeout
            | SupervisedRunError::Wait(_),
        ) => Err(preflight_error(
            operation,
            "host sandbox isolation could not be verified.",
        )),
    }
}

#[cfg(target_os = "linux")]
async fn verify_linux_userns_probe_async(
    operation: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
) -> Result<(), TextGenerationError> {
    if let Some(&ok) = LINUX_USERNS_PROBE_RESULT.get() {
        return if ok {
            Ok(())
        } else {
            Err(preflight_error(
                operation,
                "host sandbox isolation is unavailable.",
            ))
        };
    }
    let ok = run_supervised_probe_command(
        operation,
        "unshare",
        &["-Ur", "--", "true"],
        attribution,
        cancellation,
    )
    .await?;
    // Cache ONLY completed probe results — transient spawn/timeout/cancel errors must never
    // permanently poison the cache.
    let _ = LINUX_USERNS_PROBE_RESULT.set(ok);
    if ok {
        Ok(())
    } else {
        Err(preflight_error(
            operation,
            "host sandbox isolation is unavailable.",
        ))
    }
}

#[cfg(any(windows, test))]
fn windows_build_supports_sandbox(build_number: Option<u32>, ubr: Option<u32>) -> bool {
    // Antigravity CLI Windows sandbox requires the August 2026 cumulative update (KB5121003,
    // UBR >= 9168) on Windows 11 24H2 (26100) / 25H2 (26200), or a newer Windows build (> 26200).
    match build_number {
        Some(26_100 | 26_200) => ubr.is_some_and(|revision| revision >= 9_168),
        Some(build) if build > 26_200 => true,
        _ => false,
    }
}

fn host_sandbox_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::metadata("/usr/bin/sandbox-exec")
            .map(|meta| meta.is_file() && (meta.permissions().mode() & 0o111) != 0)
            .unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        let unpriv_clone =
            std::fs::read_to_string("/proc/sys/kernel/unprivileged_userns_clone").ok();
        let max_user_ns = std::fs::read_to_string("/proc/sys/user/max_user_namespaces").ok();
        let apparmor_restrict =
            std::fs::read_to_string("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").ok();
        linux_userns_sandbox_available(
            unpriv_clone.as_deref(),
            max_user_ns.as_deref(),
            apparmor_restrict.as_deref(),
            true,
        )
    }
    #[cfg(windows)]
    {
        windows_build_supports_sandbox(query_windows_build_number(), query_windows_ubr())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        false
    }
}

#[cfg(windows)]
fn query_windows_build_number() -> Option<u32> {
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
    type RtlGetVersionFn = unsafe extern "system" fn(*mut OSVERSIONINFOW) -> i32;

    let ntdll: Vec<u16> = "ntdll.dll\0".encode_utf16().collect();
    // SAFETY: `ntdll.dll` is always loaded in every Windows process; `RtlGetVersion` writes into
    // our stack-allocated `OSVERSIONINFOW` struct whose `dwOSVersionInfoSize` is initialized.
    unsafe {
        let module = GetModuleHandleW(ntdll.as_ptr());
        if module.is_null() {
            return None;
        }
        let proc = GetProcAddress(module, c"RtlGetVersion".as_ptr().cast())?;
        let rtl_get_version: RtlGetVersionFn = std::mem::transmute(proc);
        let mut info: OSVERSIONINFOW = std::mem::zeroed();
        info.dwOSVersionInfoSize = std::mem::size_of::<OSVERSIONINFOW>() as u32;
        if rtl_get_version(&mut info) == 0 {
            Some(info.dwBuildNumber)
        } else {
            None
        }
    }
}

#[cfg(windows)]
fn query_windows_ubr() -> Option<u32> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RegGetValueW,
    };

    let subkey: Vec<u16> = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\0"
        .encode_utf16()
        .collect();
    let value: Vec<u16> = "UBR\0".encode_utf16().collect();
    let mut ubr: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    // SAFETY: `subkey` and `value` are NUL-terminated UTF-16 strings; `ubr` has `size` bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            subkey.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&raw mut ubr).cast(),
            &raw mut size,
        )
    };
    if status == ERROR_SUCCESS && size == std::mem::size_of::<u32>() as u32 {
        Some(ubr)
    } else {
        None
    }
}

/// Resolves an enabled Antigravity instance when `textGenerationModelSelection` targets one.
#[must_use]
pub fn resolve_antigravity_text_generation_target(
    document: &Value,
) -> Option<AntigravityTextGenTarget> {
    let selection = document.get("textGenerationModelSelection")?.as_object()?;
    let instance_id = selection.get("instanceId")?.as_str()?.trim();
    if instance_id.is_empty() {
        return None;
    }
    let is_antigravity_instance = if instance_id == "antigravity" {
        true
    } else {
        document
            .get("providerInstances")
            .and_then(Value::as_object)
            .and_then(|instances| instances.get(instance_id))
            .and_then(|entry| entry.get("driver"))
            .and_then(Value::as_str)
            == Some("antigravity")
    };
    if !is_antigravity_instance {
        return None;
    }
    if !crate::server_settings::provider_instance_enabled(document, instance_id) {
        return None;
    }
    let target = maintenance_target(document, "antigravity", Some(instance_id))?;
    let model = selection
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("auto"))
        .map(str::to_owned);
    Some(AntigravityTextGenTarget {
        instance_id: instance_id.to_owned(),
        binary_path: target.binary_path,
        model,
        environment: target.environment,
    })
}

/// Loads current server settings and resolves an enabled Antigravity text-generation target if
/// Antigravity is selected.
pub async fn resolve_selected_antigravity_target(
    settings: &ProviderSettingsStore,
) -> Option<AntigravityTextGenTarget> {
    let raw_document = settings.get_document().await.ok()?;
    let selection = raw_document.get("textGenerationModelSelection")?.clone();
    let materialized = settings.get().await.ok()?;
    let mut document = serde_json::to_value(materialized).ok()?;
    if let Some(object) = document.as_object_mut() {
        object.insert("textGenerationModelSelection".to_owned(), selection);
    }
    resolve_antigravity_text_generation_target(&document)
}

pub async fn generate_commit_message(
    target: &AntigravityTextGenTarget,
    checkout_cwd: &Path,
    bounded_diff: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
) -> Result<String, TextGenerationError> {
    generate_commit_message_with_env(
        target,
        checkout_cwd,
        bounded_diff,
        attribution,
        cancellation,
        &PreflightEnv::from_host(),
        Duration::from_secs(DEFAULT_PRINT_TIMEOUT_SECS),
    )
    .await
}

pub async fn generate_commit_message_with_env(
    target: &AntigravityTextGenTarget,
    checkout_cwd: &Path,
    bounded_diff: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
    env: &PreflightEnv,
    timeout: Duration,
) -> Result<String, TextGenerationError> {
    let prompt = format!(
        "Write a single concise Git commit subject line (max 72 characters, imperative mood, no trailing period, no markdown, no code fences, no explanation) summarizing ONLY the following diff.\n\n{}",
        truncate_utf8_bytes(bounded_diff, MAX_CONTEXT_BYTES)
    );
    let response = run_isolated_generation(
        "generate_commit_message",
        target,
        Some(checkout_cwd),
        &prompt,
        attribution,
        cancellation,
        env,
        timeout,
    )
    .await?;
    Ok(sanitize_commit_subject(&response))
}

pub async fn generate_pull_request_content(
    target: &AntigravityTextGenTarget,
    checkout_cwd: &Path,
    bounded_context: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
) -> Result<GeneratedPullRequestContent, TextGenerationError> {
    generate_pull_request_content_with_env(
        target,
        checkout_cwd,
        bounded_context,
        attribution,
        cancellation,
        &PreflightEnv::from_host(),
        Duration::from_secs(DEFAULT_PRINT_TIMEOUT_SECS),
    )
    .await
}

pub async fn generate_pull_request_content_with_env(
    target: &AntigravityTextGenTarget,
    checkout_cwd: &Path,
    bounded_context: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
    env: &PreflightEnv,
    timeout: Duration,
) -> Result<GeneratedPullRequestContent, TextGenerationError> {
    let prompt = format!(
        "Generate a concise Pull Request title and Markdown body summarizing ONLY the following branch commits and changes.\nRespond strictly as a JSON object with string fields \"title\" (single line) and \"body\" (concise Markdown with bullet points).\n\n{}",
        truncate_utf8_bytes(bounded_context, MAX_CONTEXT_BYTES)
    );
    let response = run_isolated_generation(
        "generate_pull_request_content",
        target,
        Some(checkout_cwd),
        &prompt,
        attribution,
        cancellation,
        env,
        timeout,
    )
    .await?;
    Ok(parse_pull_request_content(&response))
}

pub async fn generate_thread_title(
    target: &AntigravityTextGenTarget,
    checkout_cwd: Option<&Path>,
    bounded_messages: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
) -> Result<String, TextGenerationError> {
    generate_thread_title_with_env(
        target,
        checkout_cwd,
        bounded_messages,
        attribution,
        cancellation,
        &PreflightEnv::from_host(),
        Duration::from_secs(DEFAULT_PRINT_TIMEOUT_SECS),
    )
    .await
}

pub async fn generate_thread_title_with_env(
    target: &AntigravityTextGenTarget,
    checkout_cwd: Option<&Path>,
    bounded_messages: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
    env: &PreflightEnv,
    timeout: Duration,
) -> Result<String, TextGenerationError> {
    let prompt = format!(
        "Write a short descriptive conversation title (at most 50 characters, plain text, no quotes, no markdown, no explanation) summarizing ONLY the following conversation messages.\n\n{}",
        truncate_utf8_bytes(bounded_messages, MAX_CONTEXT_BYTES)
    );
    let response = run_isolated_generation(
        "generate_thread_title",
        target,
        checkout_cwd,
        &prompt,
        attribution,
        cancellation,
        env,
        timeout,
    )
    .await?;
    Ok(sanitize_thread_title(&response))
}

fn parse_pull_request_content(raw: &str) -> GeneratedPullRequestContent {
    let trimmed = raw.trim();
    let candidate = strip_json_code_fence(trimmed);
    if let Ok(value) = serde_json::from_str::<Value>(candidate)
        && let Some(object) = value.as_object()
    {
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .map(sanitize_pr_title)
            .unwrap_or_else(|| sanitize_pr_title(trimmed));
        let body = object
            .get("body")
            .and_then(Value::as_str)
            .map(sanitize_pr_body)
            .unwrap_or_default();
        return GeneratedPullRequestContent { title, body };
    }
    let mut lines = trimmed.lines();
    let first = lines.next().unwrap_or("");
    let rest: String = lines.collect::<Vec<_>>().join("\n");
    GeneratedPullRequestContent {
        title: sanitize_pr_title(first),
        body: sanitize_pr_body(&rest),
    }
}

fn strip_json_code_fence(input: &str) -> &str {
    let trimmed = input.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest.find('\n').map_or(rest, |idx| &rest[idx + 1..]);
        if let Some(body) = after_lang.strip_suffix("```") {
            return body.trim();
        }
    }
    trimmed
}

/// Returns the largest valid UTF-8 prefix of `text` whose JSON-escaped representation (excluding
/// outer quotes) fits in at most `max_encoded_bytes` bytes.
#[must_use]
pub fn truncate_json_encoded_bytes(text: &str, max_encoded_bytes: usize) -> &str {
    let encoded_len = |slice: &str| {
        serde_json::to_string(slice)
            .map(|encoded| encoded.len().saturating_sub(2))
            .unwrap_or(usize::MAX)
    };
    if encoded_len(text) <= max_encoded_bytes {
        return text;
    }
    let mut low: usize = 0;
    let mut high: usize = text.len();
    let mut best = "";
    while low <= high {
        let mid = low + (high - low) / 2;
        let prefix = crate::text_generation::truncate_utf8_bytes(text, mid);
        if encoded_len(prefix) <= max_encoded_bytes {
            best = prefix;
            if mid == text.len() {
                break;
            }
            low = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            high = mid - 1;
        }
    }
    best
}

/// Encodes a single `{"event":"user","message":{"content":...}}\n` NDJSON line guaranteed not to
/// exceed `max_bytes` even after JSON escaping (e.g. backslash- or quote-heavy diffs).
fn encode_bounded_user_ndjson(prompt: &str, max_bytes: usize) -> Vec<u8> {
    let encode = |content: &str| -> Vec<u8> {
        let mut line = json!({
            "event": "user",
            "message": { "content": content },
        })
        .to_string();
        line.push('\n');
        line.into_bytes()
    };
    let full = encode(prompt);
    if full.len() <= max_bytes {
        return full;
    }
    let mut low: usize = 0;
    let mut high: usize = prompt.len();
    let mut best = encode("");
    while low <= high {
        let mid = low + (high - low) / 2;
        let prefix = crate::text_generation::truncate_utf8_bytes(prompt, mid);
        let candidate = encode(prefix);
        if candidate.len() <= max_bytes {
            best = candidate;
            if mid == prompt.len() {
                break;
            }
            low = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            high = mid - 1;
        }
    }
    best
}

#[allow(clippy::too_many_arguments)]
async fn run_isolated_generation(
    operation: &str,
    target: &AntigravityTextGenTarget,
    checkout_cwd: Option<&Path>,
    prompt: &str,
    attribution: Option<&ProcessAttributionRegistry>,
    cancellation: &CancellationToken,
    env: &PreflightEnv,
    timeout: Duration,
) -> Result<String, TextGenerationError> {
    if cancellation.is_cancelled() {
        return Err(TextGenerationError {
            operation: operation.to_owned(),
            detail: "Text generation was cancelled.".to_owned(),
        });
    }
    let effective_env = env.resolve_for_child_environment(operation, &target.environment)?;
    let deadline = std::time::Instant::now() + timeout;
    let preflight_op = operation.to_owned();
    let preflight_checkout = checkout_cwd.map(Path::to_path_buf);
    let preflight_env = effective_env.clone();
    let preflight_cancel = cancellation.clone();
    let scratch = tokio::task::spawn_blocking(move || {
        preflight_isolation_cancellable(
            &preflight_op,
            preflight_checkout.as_deref(),
            &preflight_env,
            &preflight_cancel,
            deadline,
        )
    })
    .await
    .map_err(|_| preflight_error(operation, "isolation preflight failed to complete safely."))??;
    #[cfg(target_os = "linux")]
    if effective_env.linux_userns_probe_required {
        verify_linux_userns_probe_async(operation, attribution, cancellation).await?;
    }

    let remaining_timeout = deadline.saturating_duration_since(std::time::Instant::now());
    if remaining_timeout.is_zero() {
        return Err(TextGenerationError {
            operation: operation.to_owned(),
            detail: "Antigravity text generation timed out.".to_owned(),
        });
    }

    let executable = resolve_provider_executable_with_environment(
        &target.binary_path,
        target
            .environment
            .iter()
            .map(|(name, value)| (name.as_os_str(), value.as_os_str())),
    )
    .ok_or_else(|| TextGenerationError {
        operation: operation.to_owned(),
        detail: "The Antigravity CLI could not be found.".to_owned(),
    })?;
    let canonical_program =
        crate::git::without_verbatim_prefix(std::fs::canonicalize(&executable).map_err(|_| {
            TextGenerationError {
                operation: operation.to_owned(),
                detail: "The Antigravity CLI executable could not be resolved.".to_owned(),
            }
        })?);

    let timeout_secs = (remaining_timeout.as_secs()
        + u64::from(remaining_timeout.subsec_nanos() > 0))
    .clamp(1, timeout.as_secs().max(1));
    let timeout_arg = format!("{timeout_secs}s");
    let mut arg_strings: Vec<String> = vec![
        "--input-format".to_owned(),
        "stream-json".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--mode".to_owned(),
        "plan".to_owned(),
        "--sandbox".to_owned(),
        "--disable-slash-commands".to_owned(),
        "--print-timeout".to_owned(),
        timeout_arg,
    ];
    if let Some(model) = target.model.as_deref() {
        arg_strings.push("--model".to_owned());
        arg_strings.push(model.to_owned());
    }
    let arg_refs: Vec<&str> = arg_strings.iter().map(String::as_str).collect();
    let launch = prepare_provider_launch(&canonical_program, &arg_refs).map_err(|_| {
        TextGenerationError {
            operation: operation.to_owned(),
            detail: "The Antigravity CLI could not be launched.".to_owned(),
        }
    })?;

    let mut command = Command::new(&launch.program);
    #[cfg(unix)]
    if launch.program.as_path() == canonical_program.as_path() {
        command.arg0(&executable);
    }
    configure_background_command(&mut command);
    command
        .args(&launch.args)
        .current_dir(scratch.path())
        .envs(target.environment.iter().map(|(name, value)| (name, value)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    sanitize_provider_subprocess_environment(&mut command);

    let stdin_bytes = encode_bounded_user_ndjson(prompt, MAX_STDIN_BYTES);

    // Hold attribution registration as a local so dropping the RPC future on WebSocket
    // cancellation immediately drops the registration while `SupervisedChildGuard::drop`
    // terminates the child process group.
    let registration: Arc<StdMutex<Option<ProcessRegistration>>> = Arc::default();
    let observed = registration.clone();
    let attribution_for_spawn = attribution.cloned();

    let output = run_supervised_with_spawn_observer(
        SupervisedRunRequest {
            command,
            stdin: Some(stdin_bytes),
            timeout: remaining_timeout,
            cleanup_timeout: CLEANUP_TIMEOUT,
            max_output_bytes: OUTPUT_LIMIT,
            stop_policy: StopPolicy::Force,
            overflow: SupervisedOverflow::Truncate,
        },
        cancellation,
        move |pid| {
            let (Some(pid), Some(attribution)) = (pid, attribution_for_spawn) else {
                return;
            };
            let Ok(identity) = NativeProcessSampler::process_identity(pid) else {
                return;
            };
            match attribution.register_identity(
                identity,
                ProcessRegistrationMetadata {
                    scope: AttributionScope::External,
                    kind: AttributionKind::Helper,
                    label: "antigravity text generation".to_owned(),
                    source: RegistrationSource::Helper,
                    driver: None,
                    survives_shutdown: false,
                },
            ) {
                Ok(held) => {
                    *observed.lock().unwrap_or_else(|error| error.into_inner()) = Some(held);
                }
                Err(error) => {
                    tracing::warn!(%error, "could not attribute Antigravity text generation process");
                }
            }
        },
    )
    .await;
    drop(registration);
    drop(scratch);

    let output = match output {
        Ok(output) => output,
        Err(SupervisedRunError::Spawn(_)) => {
            return Err(TextGenerationError {
                operation: operation.to_owned(),
                detail: "The Antigravity CLI could not be started.".to_owned(),
            });
        }
        Err(SupervisedRunError::Cancelled) => {
            return Err(TextGenerationError {
                operation: operation.to_owned(),
                detail: "Text generation was cancelled.".to_owned(),
            });
        }
        Err(SupervisedRunError::Timeout) => {
            return Err(TextGenerationError {
                operation: operation.to_owned(),
                detail: "Antigravity text generation timed out.".to_owned(),
            });
        }
        Err(_) => {
            tracing::warn!(operation, "Antigravity text generation run failed");
            return Err(TextGenerationError {
                operation: operation.to_owned(),
                detail: "Antigravity text generation failed.".to_owned(),
            });
        }
    };

    if !output.status.success() {
        tracing::warn!(
            operation,
            code = ?output.status.code(),
            "Antigravity text generation exited unsuccessfully"
        );
        return Err(TextGenerationError {
            operation: operation.to_owned(),
            detail: classify_cli_failure(&output.stdout.bytes, &output.stderr.bytes),
        });
    }

    if output.stdout.observed_bytes > output.stdout.bytes.len() {
        return Err(TextGenerationError {
            operation: operation.to_owned(),
            detail: "Antigravity text generation output exceeded the size limit.".to_owned(),
        });
    }

    parse_stream_json_result(&output.stdout.bytes).ok_or_else(|| TextGenerationError {
        operation: operation.to_owned(),
        detail: "Antigravity did not return a valid text generation result.".to_owned(),
    })
}

fn classify_cli_failure(stdout: &[u8], stderr: &[u8]) -> String {
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(stdout),
        String::from_utf8_lossy(stderr)
    )
    .to_ascii_lowercase();
    if combined.contains("authentication")
        || combined.contains("not signed in")
        || combined.contains("login required")
        || combined.contains("sign in")
    {
        return "Antigravity is not signed in. Sign in via an Antigravity terminal and try again."
            .to_owned();
    }
    if combined.contains("quota")
        || combined.contains("resource_exhausted")
        || combined.contains("rate limit")
        || combined.contains("usage limit")
    {
        return "Antigravity quota limit reached. Try again later or switch text generation provider."
            .to_owned();
    }
    "Antigravity text generation failed.".to_owned()
}

#[derive(Deserialize)]
struct StreamEvent {
    #[serde(default)]
    event: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    response: Option<String>,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    message: Option<Value>,
    #[serde(default, alias = "isError", alias = "is_error")]
    is_error: Option<bool>,
}

/// Parses `agy --output-format stream-json` NDJSON strictly:
/// - Every non-empty line MUST be valid JSON (malformed lines fail closed).
/// - Error events fail closed (including nested `result.status: "ERROR"` or `isError: true`).
/// - Requires EXACTLY ONE terminal `result` event as the final non-empty line with non-empty text
///   (never falls back to partial assistant chunks, never treats arbitrary `status: "SUCCESS"`
///   progress/tool events as final, and rejects any trailing events after `result`).
fn parse_stream_json_result(stdout: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(stdout).ok()?;
    let mut final_result: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Reject any non-empty event arriving after the terminal `result` envelope.
        if final_result.is_some() {
            return None;
        }
        let event = serde_json::from_str::<StreamEvent>(trimmed).ok()?;
        let event_name = event
            .event
            .as_deref()
            .or(event.kind.as_deref())
            .unwrap_or("");
        let nested_error = event
            .result
            .as_ref()
            .and_then(Value::as_object)
            .is_some_and(|result_map| {
                result_map.get("isError") == Some(&Value::Bool(true))
                    || result_map.get("is_error") == Some(&Value::Bool(true))
                    || result_map
                        .get("status")
                        .and_then(Value::as_str)
                        .is_some_and(|status| {
                            status.eq_ignore_ascii_case("ERROR")
                                || status.eq_ignore_ascii_case("FAILED")
                        })
            });
        if event.is_error == Some(true)
            || nested_error
            || matches!(event_name, "error" | "failed")
            || event.status.as_deref().is_some_and(|status| {
                status.eq_ignore_ascii_case("ERROR") || status.eq_ignore_ascii_case("FAILED")
            })
        {
            return None;
        }
        if event_name == "result" {
            let extracted = event
                .response
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .or_else(|| event.result.as_ref().and_then(extract_text_from_value))
                .or_else(|| {
                    event
                        .text
                        .as_deref()
                        .or(event.content.as_deref())
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned)
                })
                .or_else(|| event.message.as_ref().and_then(extract_text_from_value))?;
            final_result = Some(extracted);
        }
    }
    final_result
}

fn extract_text_from_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
        Value::Object(map) => {
            for key in ["response", "text", "content", "output"] {
                if let Some(found) = map.get(key).and_then(extract_text_from_value) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().filter_map(extract_text_from_value).collect();
            let joined = parts.join("\n");
            let trimmed = joined.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
        _ => None,
    }
}

/// Canonical scratch directory verified outside every Git worktree, removed on drop.
pub struct CanonicalScratchDir(PathBuf);

impl CanonicalScratchDir {
    fn create_in(base: &Path) -> std::io::Result<Self> {
        let path = base.join(format!("bibcode-agy-textgen-{}", uuid::Uuid::new_v4()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path)?;
        let canonical = crate::git::without_verbatim_prefix(std::fs::canonicalize(&path)?);
        Ok(Self(canonical))
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for CanonicalScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn preflight_error(operation: &str, reason: impl Into<String>) -> TextGenerationError {
    TextGenerationError {
        operation: operation.to_owned(),
        detail: format!(
            "Antigravity text generation is unavailable: {}",
            reason.into()
        ),
    }
}

fn check_preflight_budget(
    operation: &str,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    if cancellation.is_cancelled() {
        return Err(TextGenerationError {
            operation: operation.to_owned(),
            detail: "Text generation was cancelled.".to_owned(),
        });
    }
    if std::time::Instant::now() >= deadline {
        return Err(preflight_error(
            operation,
            "isolation preflight timed out before verifying plugins and settings.",
        ));
    }
    Ok(())
}

/// Runs the 4-boundary fail-closed isolation pre-flight before spawning `agy`.
pub fn preflight_isolation(
    operation: &str,
    checkout_cwd: Option<&Path>,
    env: &PreflightEnv,
) -> Result<CanonicalScratchDir, TextGenerationError> {
    preflight_isolation_cancellable(
        operation,
        checkout_cwd,
        env,
        &CancellationToken::new(),
        std::time::Instant::now() + Duration::from_secs(DEFAULT_PRINT_TIMEOUT_SECS),
    )
}

/// Runs the 4-boundary fail-closed isolation pre-flight with cancellation and deadline checks
/// during filesystem and plugin traversal.
pub fn preflight_isolation_cancellable(
    operation: &str,
    checkout_cwd: Option<&Path>,
    env: &PreflightEnv,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<CanonicalScratchDir, TextGenerationError> {
    check_preflight_budget(operation, cancellation, deadline)?;
    // Boundary 3a: host sandbox availability must be verified.
    if !env.sandbox_available {
        return Err(preflight_error(
            operation,
            "host sandbox isolation is unavailable.",
        ));
    }

    // Create and canonicalize scratch directory outside every Git worktree.
    let scratch = CanonicalScratchDir::create_in(&env.temp_dir).map_err(|_| {
        preflight_error(
            operation,
            "an isolated scratch directory could not be prepared.",
        )
    })?;
    for ancestor in scratch.path().ancestors() {
        if ancestor.join(".git").exists() {
            return Err(preflight_error(
                operation,
                "the scratch directory lies inside a Git worktree, which could load workspace hooks or plugins.",
            ));
        }
    }

    let Some(raw_home) = env.home_dir.as_deref() else {
        return Err(preflight_error(
            operation,
            "the effective home directory could not be resolved for Antigravity isolation checks.",
        ));
    };
    let canonical_home = std::fs::canonicalize(raw_home)
        .map(crate::git::without_verbatim_prefix)
        .map_err(|_| {
            preflight_error(
                operation,
                "the effective home directory could not be verified for Antigravity isolation checks.",
            )
        })?;
    let canonical_temp = std::fs::canonicalize(&env.temp_dir)
        .ok()
        .map(crate::git::without_verbatim_prefix);
    let canonical_tmpdir = env
        .tmpdir_env
        .as_deref()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .map(crate::git::without_verbatim_prefix);

    // Boundary 3b: checkout must not reside in a default-exposed sandbox directory.
    let canonical_checkout = match checkout_cwd {
        Some(cwd) => {
            let resolved = std::fs::canonicalize(cwd)
                .map(crate::git::without_verbatim_prefix)
                .map_err(|_| {
                    preflight_error(
                        operation,
                        "the repository path could not be canonicalized for sandbox isolation.",
                    )
                })?;
            verify_checkout_outside_default_sandbox_mounts(
                operation,
                &resolved,
                Some(&canonical_home),
                canonical_temp.as_deref(),
                canonical_tmpdir.as_deref(),
                env.platform_is_windows,
            )?;
            Some(resolved)
        }
        None => None,
    };

    // Collect plugin roots to inspect across global directories, manifests, and non-worktree
    // scratch ancestors, alongside any documented `exclude` entries declared in effective
    // `plugins.json` manifests.
    let mut plugin_roots: BTreeSet<DiscoveredPluginRoot> = BTreeSet::new();
    let mut excluded_plugins: BTreeSet<String> = BTreeSet::new();
    let mut visited_manifests: BTreeSet<(PathBuf, PathBuf, DiscoveryFilter, bool)> =
        BTreeSet::new();

    // Boundary 1 & 2 (global home configs — only personal paths effective for the launched CLI):
    {
        let home = canonical_home.as_path();
        let gemini_config = home.join(".gemini").join("config");
        let antigravity_cli = home.join(".gemini").join("antigravity-cli");
        let gemini_root = home.join(".gemini");

        for hooks_path in [
            gemini_config.join("hooks.json"),
            antigravity_cli.join("hooks.json"),
        ] {
            check_hooks_file(operation, &hooks_path, cancellation, deadline)?;
        }
        for manifest_path in [
            gemini_config.join("plugins.json"),
            antigravity_cli.join("plugins.json"),
        ] {
            inspect_plugins_manifest(
                operation,
                &manifest_path,
                true,
                &mut plugin_roots,
                &mut excluded_plugins,
                &mut visited_manifests,
                cancellation,
                deadline,
            )?;
        }
        for plugins_dir in [
            gemini_config.join("plugins"),
            antigravity_cli.join("plugins"),
        ] {
            collect_plugin_subdirs(
                operation,
                &plugins_dir,
                None,
                &DiscoveryFilter::default(),
                &mut plugin_roots,
                cancellation,
                deadline,
            )?;
        }
        for mcp_path in [
            gemini_config.join("mcp_config.json"),
            antigravity_cli.join("mcp_config.json"),
            gemini_root.join("settings.json"),
            antigravity_cli.join("settings.json"),
        ] {
            check_mcp_config_file(operation, &mcp_path, cancellation, deadline)?;
        }

        // Boundary 4: effective configured filesystem/sandbox/tool grants.
        for grant_path in [
            gemini_config.join("config.json"),
            antigravity_cli.join("settings.json"),
            gemini_root.join("settings.json"),
        ] {
            check_filesystem_and_sandbox_grants(
                operation,
                &grant_path,
                Some(home),
                canonical_checkout.as_deref(),
                env.platform_is_windows,
                cancellation,
                deadline,
            )?;
        }
    }

    // Boundary 1 & 2 (non-worktree ancestors of scratch directory):
    // Note: a benign `%USERPROFILE%\.agents\skills` directory has no hooks.json, plugins.json,
    // plugins/, or MCP config files and MUST pass cleanly. Ancestor `.agents/plugins.json` is only
    // inspected when that ancestor actually contains `scratch` (so an inactive `~/.agents/plugins.json`
    // outside `scratch`'s ancestor chain cannot suppress inspection of personal plugins).
    for ancestor in scratch.path().ancestors().skip(1) {
        for agent_dir_name in AGENT_CONFIG_DIRS {
            let agent_dir = ancestor.join(agent_dir_name);
            if !agent_dir.is_dir() {
                continue;
            }
            check_hooks_file(
                operation,
                &agent_dir.join("hooks.json"),
                cancellation,
                deadline,
            )?;
            inspect_plugins_manifest(
                operation,
                &agent_dir.join("plugins.json"),
                false,
                &mut plugin_roots,
                &mut excluded_plugins,
                &mut visited_manifests,
                cancellation,
                deadline,
            )?;
            collect_plugin_subdirs(
                operation,
                &agent_dir.join("plugins"),
                None,
                &DiscoveryFilter::default(),
                &mut plugin_roots,
                cancellation,
                deadline,
            )?;
            check_mcp_config_file(
                operation,
                &agent_dir.join("mcp_config.json"),
                cancellation,
                deadline,
            )?;
            check_mcp_config_file(
                operation,
                &agent_dir.join("mcp.json"),
                cancellation,
                deadline,
            )?;
            check_mcp_config_file(
                operation,
                &agent_dir.join("settings.json"),
                cancellation,
                deadline,
            )?;
        }
        let gemini_dir = ancestor.join(".gemini");
        if gemini_dir.is_dir() {
            check_mcp_config_file(
                operation,
                &gemini_dir.join("mcp_config.json"),
                cancellation,
                deadline,
            )?;
            check_mcp_config_file(
                operation,
                &gemini_dir.join("mcp.json"),
                cancellation,
                deadline,
            )?;
            check_mcp_config_file(
                operation,
                &gemini_dir.join("settings.json"),
                cancellation,
                deadline,
            )?;
        }
    }

    // Inspect every discovered installed or manifest-referenced plugin root (including collection
    // roots and nested manifests) for hooks & MCP servers, honoring documented top-level `exclude`
    // (from effective personal manifests only) and per-entry / per-`inherits` `exclude` &
    // `include_only` filters without letting a collection folder's own name or an excluded alias
    // suppress inspection of active plugins.
    let mut visited_direct_files: BTreeSet<(PathBuf, bool)> = BTreeSet::new();
    let mut visited_collection_scans: BTreeSet<(PathBuf, DiscoveryFilter)> = BTreeSet::new();
    while let Some(discovered) = plugin_roots.pop_first() {
        check_preflight_budget(operation, cancellation, deadline)?;
        inspect_plugin_root(
            operation,
            &discovered,
            &mut plugin_roots,
            &mut excluded_plugins,
            &mut visited_manifests,
            &mut visited_direct_files,
            &mut visited_collection_scans,
            cancellation,
            deadline,
        )?;
    }

    Ok(scratch)
}

fn verify_checkout_outside_default_sandbox_mounts(
    operation: &str,
    canonical_checkout: &Path,
    canonical_home: Option<&Path>,
    canonical_temp: Option<&Path>,
    canonical_tmpdir: Option<&Path>,
    platform_is_windows: bool,
) -> Result<(), TextGenerationError> {
    if let Some(temp) = canonical_temp
        && canonical_checkout.starts_with(temp)
    {
        return Err(preflight_error(
            operation,
            "the repository resides inside a default-exposed temporary directory.",
        ));
    }
    if let Some(tmpdir) = canonical_tmpdir
        && canonical_checkout.starts_with(tmpdir)
    {
        return Err(preflight_error(
            operation,
            "the repository resides inside a default-exposed TMPDIR directory.",
        ));
    }
    if platform_is_windows {
        let Some(home) = canonical_home else {
            return Err(preflight_error(
                operation,
                "user profile directory could not be resolved for Windows sandbox isolation.",
            ));
        };
        if !canonical_checkout.starts_with(home) {
            return Err(preflight_error(
                operation,
                "on Windows, repositories outside the user profile are readable by default in the CLI sandbox.",
            ));
        }
    } else {
        for default_system_mount in [
            "/tmp",
            "/private/tmp",
            "/var/tmp",
            "/private/var/tmp",
            "/usr",
            "/bin",
            "/sbin",
            "/lib",
            "/lib64",
            "/etc",
            "/opt",
            "/System",
            "/Library",
            "/Applications",
        ] {
            let exposed = Path::new(default_system_mount);
            let canonical_exposed = std::fs::canonicalize(exposed)
                .map(crate::git::without_verbatim_prefix)
                .unwrap_or_else(|_| exposed.to_path_buf());
            if canonical_checkout.starts_with(exposed)
                || canonical_checkout.starts_with(&canonical_exposed)
            {
                return Err(preflight_error(
                    operation,
                    "the repository resides inside a default-exposed system or temp mount.",
                ));
            }
        }
        if let Some(home) = canonical_home {
            for cache_rel in [
                ".cache",
                ".npm",
                ".cargo",
                ".rustup",
                ".go",
                "go/pkg",
                ".m2",
                ".gradle",
                ".pip",
                ".local/share",
                "Library/Caches",
            ] {
                let cache_root = home.join(cache_rel);
                let canonical_cache = std::fs::canonicalize(&cache_root)
                    .map(crate::git::without_verbatim_prefix)
                    .unwrap_or_else(|_| cache_root.clone());
                if canonical_checkout.starts_with(&cache_root)
                    || canonical_checkout.starts_with(&canonical_cache)
                {
                    return Err(preflight_error(
                        operation,
                        "the repository resides inside a default-exposed build or package cache directory.",
                    ));
                }
            }
        }
    }
    Ok(())
}

fn read_json_if_exists(
    operation: &str,
    path: &Path,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<Option<Value>, TextGenerationError> {
    use std::io::Read as _;
    check_preflight_budget(operation, cancellation, deadline)?;
    let mut open_options = std::fs::OpenOptions::new();
    open_options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // Open nonblocking so a FIFO/named pipe at a config path never blocks the preflight worker.
        open_options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = match open_options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(preflight_error(
                operation,
                "an Antigravity configuration file could not be read and isolation cannot be verified.",
            ));
        }
    };
    let meta = file.metadata().map_err(|_| {
        preflight_error(
            operation,
            "an Antigravity configuration file could not be inspected and isolation cannot be verified.",
        )
    })?;
    if !meta.is_file() {
        return Err(preflight_error(
            operation,
            "an Antigravity configuration path is not a regular file and isolation cannot be verified.",
        ));
    }
    if meta.len() > MAX_CONFIG_FILE_BYTES as u64 {
        return Err(preflight_error(
            operation,
            "an Antigravity configuration file exceeds the maximum size that can be safely verified.",
        ));
    }
    let mut bytes = Vec::new();
    let mut chunk = [0u8; CONFIG_READ_CHUNK_BYTES];
    loop {
        check_preflight_budget(operation, cancellation, deadline)?;
        let read = file.read(&mut chunk).map_err(|_| {
            preflight_error(
                operation,
                "an Antigravity configuration file could not be read and isolation cannot be verified.",
            )
        })?;
        if read == 0 {
            break;
        }
        if bytes.len().saturating_add(read) > MAX_CONFIG_FILE_BYTES {
            return Err(preflight_error(
                operation,
                "an Antigravity configuration file exceeds the maximum size that can be safely verified.",
            ));
        }
        bytes.extend_from_slice(&chunk[..read]);
    }
    check_preflight_budget(operation, cancellation, deadline)?;
    serde_json::from_slice::<Value>(&bytes)
        .map(Some)
        .map_err(|_| {
            preflight_error(
                operation,
                "an Antigravity configuration file is malformed and isolation cannot be verified.",
            )
        })
}

fn check_hooks_file(
    operation: &str,
    path: &Path,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    let Some(value) = read_json_if_exists(operation, path, cancellation, deadline)? else {
        return Ok(());
    };
    check_hooks_value(
        operation,
        &value,
        "an enabled Antigravity hook configuration is present; disable hooks before using one-shot text generation.",
    )
}

fn check_hooks_value(
    operation: &str,
    value: &Value,
    enabled_reason: &str,
) -> Result<(), TextGenerationError> {
    match value {
        Value::Object(map) => {
            if map.get("enabled") == Some(&Value::Bool(false))
                || map.get("disabled") == Some(&Value::Bool(true))
            {
                return Ok(());
            }
            // Validate EVERY non-metadata key at the root (both `hooks` AND sibling event keys
            // such as `BeforeTool`) so a mixed root document like `{"hooks":[],"BeforeTool":[...]}`
            // cannot slip past preflight.
            for (key, entry) in map {
                if matches!(key.as_str(), "version" | "enabled" | "disabled" | "$schema") {
                    continue;
                }
                check_hooks_collection(operation, entry, enabled_reason)?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                check_hook_entry(operation, item, enabled_reason)?;
            }
            Ok(())
        }
        _ => Err(preflight_error(
            operation,
            "an Antigravity hook configuration file is malformed and isolation cannot be verified.",
        )),
    }
}

fn check_hooks_collection(
    operation: &str,
    value: &Value,
    enabled_reason: &str,
) -> Result<(), TextGenerationError> {
    match value {
        Value::Array(items) => {
            for item in items {
                check_hook_entry(operation, item, enabled_reason)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            if map.get("enabled") == Some(&Value::Bool(false))
                || map.get("disabled") == Some(&Value::Bool(true))
            {
                return Ok(());
            }
            for entry in map.values() {
                check_hooks_collection(operation, entry, enabled_reason)?;
            }
            Ok(())
        }
        _ => Err(preflight_error(
            operation,
            "an Antigravity hook configuration file has a malformed hooks section.",
        )),
    }
}

fn check_hook_entry(
    operation: &str,
    entry: &Value,
    enabled_reason: &str,
) -> Result<(), TextGenerationError> {
    match entry {
        Value::Object(map) => {
            if map.get("enabled") == Some(&Value::Bool(false))
                || map.get("disabled") == Some(&Value::Bool(true))
            {
                return Ok(());
            }
            if map.contains_key("command")
                || map.contains_key("script")
                || map.contains_key("handler")
                || map.contains_key("url")
                || map.contains_key("type")
            {
                return Err(preflight_error(operation, enabled_reason));
            }
            if let Some(nested) = map.get("hooks") {
                return check_hooks_collection(operation, nested, enabled_reason);
            }
            Err(preflight_error(
                operation,
                "an Antigravity hook configuration file contains a malformed or unrecognized hook entry.",
            ))
        }
        Value::String(text) => {
            if !text.trim().is_empty() {
                return Err(preflight_error(operation, enabled_reason));
            }
            Err(preflight_error(
                operation,
                "an Antigravity hook configuration file contains an empty string hook entry.",
            ))
        }
        _ => Err(preflight_error(
            operation,
            "an Antigravity hook configuration file contains a malformed hook entry.",
        )),
    }
}

fn manifest_relative_base_dir(manifest_path: &Path) -> &Path {
    let parent = manifest_path.parent().unwrap_or_else(|| Path::new("."));
    let in_agent_config_dir = parent
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| AGENT_CONFIG_DIRS.contains(&name));
    if in_agent_config_dir {
        parent.parent().unwrap_or(parent)
    } else {
        parent
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
struct DiscoveryFilter {
    /// Independent `include_only` filter layers accumulated across `inherits` and `entries`.
    /// Each layer is evaluated against an item's folder name AND relative path so e.g.
    /// `inherits.include_only: ["my-plugin"]` composed with `entry.include_only: ["team/my-plugin"]`
    /// matches `team/my-plugin` instead of collapsing to an empty literal string intersection.
    include_only_layers: BTreeSet<BTreeSet<String>>,
    exclude: BTreeSet<String>,
}

impl DiscoveryFilter {
    fn combine(&self, child: &Self) -> Self {
        let mut exclude = self.exclude.clone();
        exclude.extend(child.exclude.iter().cloned());
        let mut include_only_layers = self.include_only_layers.clone();
        include_only_layers.extend(child.include_only_layers.iter().cloned());
        Self {
            include_only_layers,
            exclude,
        }
    }

    fn matches_include_only(&self, name: Option<&str>, rel_alias: Option<&str>) -> bool {
        self.include_only_layers
            .iter()
            .all(|layer| name_matches_set(name, rel_alias, layer))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct DiscoveredPluginRoot {
    path: PathBuf,
    rel_alias: Option<String>,
    /// True for explicit manifest `entries` folders (which may be collection containers whose own
    /// folder name must not suppress inspection of differently named child plugins inside them).
    is_manifest_entry: bool,
    filter: DiscoveryFilter,
}

fn parse_manifest_string_list(
    operation: &str,
    field_name: &str,
    value: &Value,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<BTreeSet<String>, TextGenerationError> {
    let Some(items) = value.as_array() else {
        return Err(preflight_error(
            operation,
            format!("an Antigravity plugin manifest has a malformed `{field_name}` field."),
        ));
    };
    let mut parsed = BTreeSet::new();
    for item in items {
        check_preflight_budget(operation, cancellation, deadline)?;
        let Some(raw) = item.as_str() else {
            return Err(preflight_error(
                operation,
                format!("an Antigravity plugin manifest has a malformed `{field_name}` entry."),
            ));
        };
        if let Some(normalized) = normalize_manifest_exclude_name(raw) {
            parsed.insert(normalized);
        }
    }
    Ok(parsed)
}

fn parse_discovery_filter(
    operation: &str,
    map: &serde_json::Map<String, Value>,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<DiscoveryFilter, TextGenerationError> {
    let mut filter = DiscoveryFilter::default();
    if let Some(val) = map.get("exclude") {
        filter.exclude =
            parse_manifest_string_list(operation, "exclude", val, cancellation, deadline)?;
    }
    for key in ["include_only", "includeOnly"] {
        if let Some(val) = map.get(key) {
            let parsed = parse_manifest_string_list(operation, key, val, cancellation, deadline)?;
            filter.include_only_layers.insert(parsed);
        }
    }
    Ok(filter)
}

fn name_matches_set(name: Option<&str>, rel_alias: Option<&str>, set: &BTreeSet<String>) -> bool {
    name.is_some_and(|n| set.contains(n)) || rel_alias.is_some_and(|r| set.contains(r))
}

fn is_item_excluded(
    path: &Path,
    rel_alias: Option<&str>,
    global_exclude: &BTreeSet<String>,
    filter: &DiscoveryFilter,
) -> bool {
    let name = path.file_name().and_then(|s| s.to_str());
    name_matches_set(name, rel_alias, global_exclude)
        || name_matches_set(name, rel_alias, &filter.exclude)
}

#[allow(clippy::too_many_arguments)]
fn enqueue_manifest_if_new(
    operation: &str,
    path: PathBuf,
    required: bool,
    inherited_filter: DiscoveryFilter,
    allow_global_exclude: bool,
    visited_manifests: &mut BTreeSet<(PathBuf, PathBuf, DiscoveryFilter, bool)>,
    pending_manifests: &mut std::collections::VecDeque<(PathBuf, PathBuf, DiscoveryFilter, bool)>,
) -> Result<(), TextGenerationError> {
    let canonical = match std::fs::canonicalize(&path) {
        Ok(resolved) => resolved,
        Err(error) if !required && error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(preflight_error(
                operation,
                "an inherited Antigravity plugin manifest could not be verified.",
            ));
        }
    };
    let raw_base_dir = manifest_relative_base_dir(&path);
    let effective_base = std::fs::canonicalize(raw_base_dir)
        .unwrap_or_else(|_| normalize_lexical_path(raw_base_dir));
    if !visited_manifests.insert((
        canonical.clone(),
        effective_base.clone(),
        inherited_filter.clone(),
        allow_global_exclude,
    )) {
        return Ok(());
    }
    if visited_manifests.len() > MAX_MANIFEST_CHAIN {
        return Err(preflight_error(
            operation,
            "too many inherited Antigravity plugin manifests to verify safely.",
        ));
    }
    // Queue the resolved canonical target path alongside its effective relative base directory,
    // inherited filter, and per-document `allow_global_exclude` flag so:
    // 1. A symlink retarget between enqueue and open cannot open a different manifest than the
    //    canonical target recorded in `visited_manifests`.
    // 2. Two aliases of the same canonical manifest in different directories are each inspected
    //    against their own relative plugin base directory.
    // 3. Per-`inherits` `exclude` / `include_only` filters are preserved across inheritance chains.
    // 4. Only the designated personal manifests (never `inherits` targets) get global exclusion
    //    authority.
    pending_manifests.push_back((
        canonical,
        effective_base,
        inherited_filter,
        allow_global_exclude,
    ));
    Ok(())
}

fn normalize_manifest_exclude_name(raw: &str) -> Option<String> {
    let normalized = raw.trim().replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./").trim_matches('/');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

#[allow(clippy::too_many_arguments)]
fn inspect_plugins_manifest(
    operation: &str,
    manifest_path: &Path,
    allow_global_exclude: bool,
    plugin_roots: &mut BTreeSet<DiscoveredPluginRoot>,
    excluded_plugins: &mut BTreeSet<String>,
    visited_manifests: &mut BTreeSet<(PathBuf, PathBuf, DiscoveryFilter, bool)>,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    let mut pending_manifests = std::collections::VecDeque::new();
    enqueue_manifest_if_new(
        operation,
        manifest_path.to_path_buf(),
        false,
        DiscoveryFilter::default(),
        allow_global_exclude,
        visited_manifests,
        &mut pending_manifests,
    )?;
    while let Some((canonical_path, base_dir, inherited_filter, doc_allow_global_exclude)) =
        pending_manifests.pop_front()
    {
        check_preflight_budget(operation, cancellation, deadline)?;
        let Some(value) = read_json_if_exists(operation, &canonical_path, cancellation, deadline)?
        else {
            return Err(preflight_error(
                operation,
                "an Antigravity plugin manifest disappeared before it could be verified.",
            ));
        };
        inspect_manifest_document(
            operation,
            &value,
            &base_dir,
            doc_allow_global_exclude,
            &inherited_filter,
            plugin_roots,
            excluded_plugins,
            visited_manifests,
            &mut pending_manifests,
            cancellation,
            deadline,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn inspect_manifest_document(
    operation: &str,
    value: &Value,
    base_dir: &Path,
    allow_global_exclude: bool,
    inherited_filter: &DiscoveryFilter,
    plugin_roots: &mut BTreeSet<DiscoveredPluginRoot>,
    excluded_plugins: &mut BTreeSet<String>,
    visited_manifests: &mut BTreeSet<(PathBuf, PathBuf, DiscoveryFilter, bool)>,
    pending_manifests: &mut std::collections::VecDeque<(PathBuf, PathBuf, DiscoveryFilter, bool)>,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    check_preflight_budget(operation, cancellation, deadline)?;
    match value {
        Value::Array(items) => collect_manifest_plugin_list(
            operation,
            items.iter(),
            base_dir,
            inherited_filter,
            plugin_roots,
            cancellation,
            deadline,
        ),
        Value::Object(map) => {
            if map.get("enabled") == Some(&Value::Bool(false))
                || map.get("disabled") == Some(&Value::Bool(true))
            {
                return Ok(());
            }
            // Documented CLI discovery manifest fields: `entries` (array), `inherits` (array),
            // `exclude` (array of strings), plus legacy/nested `plugins` (array or map). Reject
            // unrecognized non-metadata fields fail-closed so unknown plugin discovery syntax can
            // never slip through uninspected.
            let has_structured_keys = map.contains_key("entries")
                || map.contains_key("inherits")
                || map.contains_key("exclude")
                || map.contains_key("plugins");
            if has_structured_keys {
                for (key, field_val) in map {
                    check_preflight_budget(operation, cancellation, deadline)?;
                    match key.as_str() {
                        "$schema" | "version" | "name" | "description" | "enabled" | "disabled" => {
                        }
                        "exclude" => {
                            let parsed = parse_manifest_string_list(
                                operation,
                                "exclude",
                                field_val,
                                cancellation,
                                deadline,
                            )?;
                            // Only effective personal discovery manifests may suppress inspection
                            // of other active plugins; conservative ancestor/nested scans still
                            // validate `exclude` syntax without granting global suppression.
                            if allow_global_exclude {
                                excluded_plugins.extend(parsed);
                            }
                        }
                        "entries" => {
                            let Some(items) = field_val.as_array() else {
                                return Err(preflight_error(
                                    operation,
                                    "an Antigravity plugin manifest has a malformed `entries` field.",
                                ));
                            };
                            collect_manifest_plugin_list(
                                operation,
                                items.iter(),
                                base_dir,
                                inherited_filter,
                                plugin_roots,
                                cancellation,
                                deadline,
                            )?;
                        }
                        "inherits" => {
                            let Some(parents) = field_val.as_array() else {
                                return Err(preflight_error(
                                    operation,
                                    "an Antigravity plugin manifest has a malformed `inherits` field.",
                                ));
                            };
                            for parent in parents {
                                check_preflight_budget(operation, cancellation, deadline)?;
                                let (raw_parent, child_filter) = match parent {
                                    Value::String(text) => {
                                        let trimmed = text.trim();
                                        let candidate = if trimmed.is_empty() {
                                            None
                                        } else {
                                            Some(trimmed)
                                        };
                                        (candidate, inherited_filter.clone())
                                    }
                                    Value::Object(parent_map) => {
                                        if parent_map.get("enabled") == Some(&Value::Bool(false))
                                            || parent_map.get("disabled")
                                                == Some(&Value::Bool(true))
                                        {
                                            continue;
                                        }
                                        let local_filter = parse_discovery_filter(
                                            operation,
                                            parent_map,
                                            cancellation,
                                            deadline,
                                        )?;
                                        let combined = inherited_filter.combine(&local_filter);
                                        let candidate = parent_map
                                            .get("path")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty());
                                        (candidate, combined)
                                    }
                                    _ => (None, inherited_filter.clone()),
                                };
                                let Some(raw_parent) = raw_parent else {
                                    return Err(preflight_error(
                                        operation,
                                        "an Antigravity plugin manifest contains an unreadable `inherits` entry.",
                                    ));
                                };
                                let parent_path = resolve_plugin_path(base_dir, raw_parent);
                                enqueue_manifest_if_new(
                                    operation,
                                    parent_path,
                                    true,
                                    child_filter,
                                    false,
                                    visited_manifests,
                                    pending_manifests,
                                )?;
                            }
                        }
                        "plugins" => match field_val {
                            Value::Array(items) => {
                                collect_manifest_plugin_list(
                                    operation,
                                    items.iter(),
                                    base_dir,
                                    inherited_filter,
                                    plugin_roots,
                                    cancellation,
                                    deadline,
                                )?;
                            }
                            Value::Object(entries) => {
                                collect_manifest_plugin_list(
                                    operation,
                                    entries.values(),
                                    base_dir,
                                    inherited_filter,
                                    plugin_roots,
                                    cancellation,
                                    deadline,
                                )?;
                            }
                            _ => {
                                return Err(preflight_error(
                                    operation,
                                    "an Antigravity plugin manifest has a malformed `plugins` field.",
                                ));
                            }
                        },
                        _ => {
                            return Err(preflight_error(
                                operation,
                                "an Antigravity plugin manifest contains an unrecognized effective field.",
                            ));
                        }
                    }
                }
                Ok(())
            } else {
                // Map keyed by plugin name -> plugin entry objects/paths (iterated lazily without
                // cloning values up front so cancellation aborts immediately per entry).
                let values = map
                    .iter()
                    .filter(|(k, _)| {
                        !matches!(k.as_str(), "$schema" | "version" | "name" | "description")
                    })
                    .map(|(_, v)| v);
                collect_manifest_plugin_list(
                    operation,
                    values,
                    base_dir,
                    inherited_filter,
                    plugin_roots,
                    cancellation,
                    deadline,
                )
            }
        }
        _ => Err(preflight_error(
            operation,
            "an Antigravity plugin manifest has an unrecognized format.",
        )),
    }
}

fn collect_manifest_plugin_list<'a>(
    operation: &str,
    entries: impl IntoIterator<Item = &'a Value>,
    base_dir: &Path,
    inherited_filter: &DiscoveryFilter,
    plugin_roots: &mut BTreeSet<DiscoveredPluginRoot>,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    for entry in entries {
        check_preflight_budget(operation, cancellation, deadline)?;
        match entry {
            Value::String(raw_path) => {
                let trimmed = raw_path.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let resolved = resolve_plugin_path(base_dir, trimmed);
                if !resolved.exists() {
                    return Err(preflight_error(
                        operation,
                        "an enabled Antigravity plugin entry could not be verified on disk.",
                    ));
                }
                plugin_roots.insert(DiscoveredPluginRoot {
                    path: resolved,
                    rel_alias: normalize_manifest_exclude_name(trimmed),
                    is_manifest_entry: true,
                    filter: inherited_filter.clone(),
                });
            }
            Value::Object(map) => {
                if map.get("enabled") == Some(&Value::Bool(false))
                    || map.get("disabled") == Some(&Value::Bool(true))
                {
                    continue;
                }
                let local_filter = parse_discovery_filter(operation, map, cancellation, deadline)?;
                let combined_filter = inherited_filter.combine(&local_filter);
                if let Some(hooks) = map.get("hooks") {
                    check_hooks_collection(
                        operation,
                        hooks,
                        "an enabled plugin manifest defines hooks.",
                    )?;
                }
                check_mcp_servers_value(
                    operation,
                    entry,
                    "an enabled plugin manifest defines MCP servers.",
                )?;
                let mut found_path = false;
                for key in [
                    "path",
                    "root",
                    "dir",
                    "directory",
                    "location",
                    "pluginPath",
                    "source",
                    "target",
                    "uri",
                ] {
                    if let Some(raw_path) = map.get(key).and_then(Value::as_str).map(str::trim)
                        && !raw_path.is_empty()
                    {
                        found_path = true;
                        let resolved = resolve_plugin_path(base_dir, raw_path);
                        if !resolved.exists() {
                            return Err(preflight_error(
                                operation,
                                "an enabled Antigravity plugin entry could not be verified on disk.",
                            ));
                        }
                        plugin_roots.insert(DiscoveredPluginRoot {
                            path: resolved,
                            rel_alias: normalize_manifest_exclude_name(raw_path),
                            is_manifest_entry: true,
                            filter: combined_filter.clone(),
                        });
                    }
                }
                if !found_path {
                    return Err(preflight_error(
                        operation,
                        "an enabled Antigravity plugin entry could not be verified on disk.",
                    ));
                }
            }
            _ => {
                return Err(preflight_error(
                    operation,
                    "an Antigravity plugin manifest contains an unrecognized entry.",
                ));
            }
        }
    }
    Ok(())
}

fn resolve_plugin_path(base_dir: &Path, raw: &str) -> PathBuf {
    let candidate = PathBuf::from(raw);
    if candidate.is_absolute() {
        candidate
    } else {
        base_dir.join(candidate)
    }
}

fn collect_plugin_subdirs(
    operation: &str,
    plugins_dir: &Path,
    parent_rel_prefix: Option<&str>,
    filter: &DiscoveryFilter,
    plugin_roots: &mut BTreeSet<DiscoveredPluginRoot>,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    check_preflight_budget(operation, cancellation, deadline)?;
    let entries = match std::fs::read_dir(plugins_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(preflight_error(
                operation,
                "an Antigravity plugins directory could not be read.",
            ));
        }
    };
    for entry in entries {
        check_preflight_budget(operation, cancellation, deadline)?;
        let entry = entry.map_err(|_| {
            preflight_error(
                operation,
                "an Antigravity plugins directory entry could not be read.",
            )
        })?;
        let path = entry.path();
        if path.is_dir() {
            let rel_alias =
                path.file_name()
                    .and_then(|s| s.to_str())
                    .map(|name| match parent_rel_prefix {
                        Some(prefix) => format!("{prefix}/{name}"),
                        None => name.to_owned(),
                    });
            plugin_roots.insert(DiscoveredPluginRoot {
                path,
                rel_alias,
                is_manifest_entry: false,
                filter: filter.clone(),
            });
        }
    }
    Ok(())
}

/// Native Antigravity plugin manifest paths in documented precedence order:
/// `.antigravity-plugin/plugin.json` takes precedence over root `plugin.json`.
const NATIVE_PLUGIN_MANIFEST_REL_PATHS: &[&str] =
    &[".antigravity-plugin/plugin.json", "plugin.json"];

/// Reads the single effective native Antigravity plugin manifest (`.antigravity-plugin/plugin.json`
/// shadowing root `plugin.json`) in a single open per candidate via `read_json_if_exists`.
/// Falls back to `plugin.json` ONLY when `.antigravity-plugin/plugin.json` is absent (`Ok(None)`);
/// non-regular files (FIFO/directory), unreadable files, or invalid JSON fail closed immediately.
fn read_native_plugin_manifest(
    operation: &str,
    dir: &Path,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<Option<Value>, TextGenerationError> {
    for rel in NATIVE_PLUGIN_MANIFEST_REL_PATHS {
        if let Some(value) = read_json_if_exists(operation, &dir.join(rel), cancellation, deadline)?
        {
            return Ok(Some(value));
        }
    }
    Ok(None)
}

fn check_plugin_manifest_json(operation: &str, value: &Value) -> Result<(), TextGenerationError> {
    if let Some(obj) = value.as_object()
        && let Some(hooks) = obj.get("hooks")
    {
        check_hooks_collection(
            operation,
            hooks,
            "an installed or referenced Antigravity plugin defines enabled hooks.",
        )?;
    }
    check_mcp_servers_value(
        operation,
        value,
        "an installed or referenced Antigravity plugin defines enabled MCP servers.",
    )?;
    Ok(())
}

/// Returns true unless `path` is definitely absent (`NotFound`), so `PermissionDenied` or other
/// metadata errors are never mistaken for absence before exclusions are applied.
fn path_entry_exists_or_unreadable(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Returns true if any native Antigravity plugin manifest entry exists or is unreadable on disk
/// (regardless of file type), so an excluded single plugin or `hooks` child can be identified
/// before exclusions run without aborting on an excluded plugin's malformed manifest entry.
fn has_native_plugin_manifest_entry(dir: &Path) -> bool {
    NATIVE_PLUGIN_MANIFEST_REL_PATHS
        .iter()
        .any(|rel| path_entry_exists_or_unreadable(&dir.join(rel)))
}

fn inspect_plugin_direct_files(
    operation: &str,
    plugin_root: &Path,
    native_manifest: Option<&Value>,
    is_collection_entry: bool,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    // Confirmed native Antigravity plugins only load root `hooks.json`, root `mcp_config.json`,
    // and the effective native manifest (ignoring other-tool `hooks/hooks.json` and `mcp.json`).
    // Unmanifested / legacy folders are checked conservatively, EXCEPT when `plugin_root` is a
    // collection entry (whose children will be inspected) and its `hooks/` subdir is itself an
    // independent native child plugin (has a native manifest marker), in which case child
    // discovery and exclusions govern `hooks/` instead of unconditional legacy reads.
    let defer_hooks_subdir_to_child_discovery =
        is_collection_entry && has_native_plugin_manifest_entry(&plugin_root.join("hooks"));
    let hooks_paths: &[&str] = if native_manifest.is_some() || defer_hooks_subdir_to_child_discovery
    {
        &["hooks.json"]
    } else {
        &["hooks.json", "hooks/hooks.json"]
    };
    let mcp_paths: &[&str] = if native_manifest.is_some() {
        &["mcp_config.json"]
    } else {
        &["mcp.json", "mcp_config.json"]
    };
    for hooks_rel in hooks_paths {
        check_hooks_file(
            operation,
            &plugin_root.join(hooks_rel),
            cancellation,
            deadline,
        )?;
    }
    for mcp_rel in mcp_paths {
        if let Some(value) = read_json_if_exists(
            operation,
            &plugin_root.join(mcp_rel),
            cancellation,
            deadline,
        )? {
            check_plugin_manifest_json(operation, &value)?;
        }
    }
    if let Some(effective_manifest) = native_manifest {
        check_plugin_manifest_json(operation, effective_manifest)?;
    }
    Ok(())
}

/// Returns true when a `hooks/` subdirectory inside a directory is purely a plugin's own
/// hook-storage folder (contains no plugin manifest or MCP config markers). Does not validate
/// manifest file types here so excluded `hooks` children are skipped before manifest validation.
fn is_pure_hook_storage_dir(dir: &Path) -> bool {
    !has_native_plugin_manifest_entry(dir)
        && ![
            ".claude-plugin/plugin.json",
            ".cursor-plugin/plugin.json",
            "manifest.json",
            "mcp.json",
            "mcp_config.json",
            "plugins.json",
        ]
        .iter()
        .any(|marker| path_entry_exists_or_unreadable(&dir.join(marker)))
        && !path_entry_exists_or_unreadable(&dir.join("hooks").join("hooks.json"))
}

#[allow(clippy::too_many_arguments)]
fn inspect_plugin_root(
    operation: &str,
    discovered: &DiscoveredPluginRoot,
    plugin_roots: &mut BTreeSet<DiscoveredPluginRoot>,
    excluded_plugins: &mut BTreeSet<String>,
    visited_manifests: &mut BTreeSet<(PathBuf, PathBuf, DiscoveryFilter, bool)>,
    visited_direct_files: &mut BTreeSet<(PathBuf, bool)>,
    visited_collection_scans: &mut BTreeSet<(PathBuf, DiscoveryFilter)>,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    check_preflight_budget(operation, cancellation, deadline)?;
    let plugin_root = discovered.path.as_path();
    if !plugin_root.exists() {
        return Ok(());
    }
    let self_excluded = is_item_excluded(
        plugin_root,
        discovered.rel_alias.as_deref(),
        excluded_plugins,
        &discovered.filter,
    );
    if !discovered.is_manifest_entry && self_excluded {
        return Ok(());
    }
    let canonical =
        std::fs::canonicalize(plugin_root).unwrap_or_else(|_| plugin_root.to_path_buf());
    if plugin_root.is_file() {
        if !self_excluded && visited_direct_files.insert((canonical, false)) {
            check_hooks_file(operation, plugin_root, cancellation, deadline)?;
            check_mcp_config_file(operation, plugin_root, cancellation, deadline)?;
        }
        return Ok(());
    }

    let has_native_marker = has_native_plugin_manifest_entry(plugin_root);
    let root_name = plugin_root.file_name().and_then(|s| s.to_str());
    let has_include_only = !discovered.filter.include_only_layers.is_empty();
    let self_included = !self_excluded
        && (!has_include_only
            || discovered
                .filter
                .matches_include_only(root_name, discovered.rel_alias.as_deref()));

    // Skip an excluded/unselected single plugin (whether installed or directly listed in `entries`)
    // BEFORE validating its native manifest file type; excluded collection folders (no native
    // manifest marker) still continue below to enumerate children.
    if (!discovered.is_manifest_entry || has_native_marker) && !self_included {
        return Ok(());
    }

    let native_manifest = if self_included {
        read_native_plugin_manifest(operation, plugin_root, cancellation, deadline)?
    } else {
        None
    };
    let is_collection_entry = discovered.is_manifest_entry && !has_native_marker;
    if self_included && visited_direct_files.insert((canonical.clone(), is_collection_entry)) {
        inspect_plugin_direct_files(
            operation,
            plugin_root,
            native_manifest.as_ref(),
            is_collection_entry,
            cancellation,
            deadline,
        )?;
    }

    // Individual plugins (`is_manifest_entry == false`) AND manifest entries that point directly
    // to a native Antigravity plugin (`.antigravity-plugin/plugin.json` or `plugin.json` — NOT a
    // generic `manifest.json` on a collection folder) stop at that plugin's own configuration, and
    // only read its local `plugins.json` when the plugin itself is included.
    if !discovered.is_manifest_entry || has_native_marker {
        if self_included {
            inspect_plugins_manifest(
                operation,
                &plugin_root.join("plugins.json"),
                false,
                plugin_roots,
                excluded_plugins,
                visited_manifests,
                cancellation,
                deadline,
            )?;
        }
        return Ok(());
    }

    if !visited_collection_scans.insert((canonical, discovered.filter.clone())) {
        return Ok(());
    }

    inspect_plugins_manifest(
        operation,
        &plugin_root.join("plugins.json"),
        false,
        plugin_roots,
        excluded_plugins,
        visited_manifests,
        cancellation,
        deadline,
    )?;

    if has_include_only {
        // Evaluate composed `include_only` layers against BOTH immediate child directories AND
        // every explicit relative path named in any layer (e.g. `team/my-plugin` matched by
        // `inherits.include_only: ["my-plugin"]` + `entry.include_only: ["team/my-plugin"]`).
        let mut candidates: BTreeSet<(PathBuf, String)> = BTreeSet::new();
        for layer in &discovered.filter.include_only_layers {
            for rel in layer {
                check_preflight_budget(operation, cancellation, deadline)?;
                let candidate = plugin_root.join(rel);
                if candidate.exists() {
                    candidates.insert((candidate, rel.clone()));
                }
            }
        }
        if let Ok(entries) = std::fs::read_dir(plugin_root) {
            for entry in entries {
                check_preflight_budget(operation, cancellation, deadline)?;
                let entry = entry.map_err(|_| {
                    preflight_error(
                        operation,
                        "an Antigravity plugins directory entry could not be read.",
                    )
                })?;
                let child_path = entry.path();
                if child_path.is_dir()
                    && let Some(child_name) = child_path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .map(str::to_owned)
                {
                    candidates.insert((child_path, child_name));
                }
            }
        }
        for (candidate_path, rel) in candidates {
            check_preflight_budget(operation, cancellation, deadline)?;
            let name = candidate_path.file_name().and_then(|s| s.to_str());
            if !discovered
                .filter
                .matches_include_only(name, Some(rel.as_str()))
            {
                continue;
            }
            if is_item_excluded(
                &candidate_path,
                Some(rel.as_str()),
                excluded_plugins,
                &discovered.filter,
            ) {
                continue;
            }
            plugin_roots.insert(DiscoveredPluginRoot {
                path: candidate_path,
                rel_alias: Some(rel),
                is_manifest_entry: false,
                filter: DiscoveryFilter {
                    include_only_layers: BTreeSet::new(),
                    exclude: discovered.filter.exclude.clone(),
                },
            });
        }
        return Ok(());
    }

    // Enumerate immediate child plugin folders (one level deep, even when a manifest entry's own
    // container folder name matches `exclude`, so differently named child plugins inside that
    // collection are still inspected). A child folder named `hooks` is skipped ONLY when it is a
    // pure hook-storage folder (no independent plugin manifest or MCP config); a collection child
    // plugin named `hooks` with `mcp_config.json` / `plugin.json` is still inspected.
    let entries = match std::fs::read_dir(plugin_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(preflight_error(
                operation,
                "an Antigravity plugins directory could not be read.",
            ));
        }
    };
    for entry in entries {
        check_preflight_budget(operation, cancellation, deadline)?;
        let entry = entry.map_err(|_| {
            preflight_error(
                operation,
                "an Antigravity plugins directory entry could not be read.",
            )
        })?;
        let child_path = entry.path();
        if !child_path.is_dir() {
            continue;
        }
        let child_name = child_path.file_name().and_then(|s| s.to_str());
        if child_name == Some("hooks") && is_pure_hook_storage_dir(&child_path) {
            continue;
        }
        let rel_alias = child_name.map(str::to_owned);
        if is_item_excluded(
            &child_path,
            rel_alias.as_deref(),
            excluded_plugins,
            &discovered.filter,
        ) {
            continue;
        }
        plugin_roots.insert(DiscoveredPluginRoot {
            path: child_path,
            rel_alias,
            is_manifest_entry: false,
            filter: discovered.filter.clone(),
        });
    }
    Ok(())
}

fn check_mcp_config_file(
    operation: &str,
    path: &Path,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    let Some(value) = read_json_if_exists(operation, path, cancellation, deadline)? else {
        return Ok(());
    };
    check_mcp_servers_value(
        operation,
        &value,
        "an enabled MCP server is configured for headless Antigravity runs; disable MCP servers before using one-shot text generation.",
    )
}

fn check_mcp_servers_value(
    operation: &str,
    value: &Value,
    enabled_reason: &str,
) -> Result<(), TextGenerationError> {
    let Some(map) = value.as_object() else {
        return Err(preflight_error(
            operation,
            "an Antigravity MCP configuration file must be a JSON object.",
        ));
    };
    for key in ["mcpServers", "mcp_servers"] {
        let Some(servers) = map.get(key) else {
            continue;
        };
        match servers {
            Value::Null => {}
            Value::Object(entries) => {
                if entries.values().any(mcp_server_entry_is_enabled) {
                    return Err(preflight_error(operation, enabled_reason));
                }
            }
            Value::Array(entries) => {
                if entries.iter().any(mcp_server_entry_is_enabled) {
                    return Err(preflight_error(operation, enabled_reason));
                }
            }
            _ => {
                return Err(preflight_error(
                    operation,
                    "an Antigravity MCP configuration file has a malformed `mcpServers` field.",
                ));
            }
        }
    }
    Ok(())
}

fn mcp_server_entry_is_enabled(entry: &Value) -> bool {
    match entry {
        Value::Object(map) => {
            map.get("disabled") != Some(&Value::Bool(true))
                && map.get("enabled") != Some(&Value::Bool(false))
        }
        _ => true,
    }
}

#[allow(clippy::too_many_arguments)]
fn check_filesystem_and_sandbox_grants(
    operation: &str,
    path: &Path,
    canonical_home: Option<&Path>,
    canonical_checkout: Option<&Path>,
    platform_is_windows: bool,
    cancellation: &CancellationToken,
    deadline: std::time::Instant,
) -> Result<(), TextGenerationError> {
    let Some(value) = read_json_if_exists(operation, path, cancellation, deadline)? else {
        return Ok(());
    };
    let Some(map) = value.as_object() else {
        return Err(preflight_error(
            operation,
            "an Antigravity settings file must be a JSON object.",
        ));
    };
    // Check explicit sandbox disablement, outside-workspace file access, and permissive
    // tool-approval presets documented for `settings.json` / `config.json`.
    if map.get("sandbox") == Some(&Value::Bool(false))
        || map.get("enableTerminalSandbox") == Some(&Value::Bool(false))
        || map.get("enable_terminal_sandbox") == Some(&Value::Bool(false))
        || map
            .get("sandbox")
            .and_then(Value::as_object)
            .and_then(|sandbox| sandbox.get("enabled"))
            == Some(&Value::Bool(false))
    {
        return Err(preflight_error(
            operation,
            "Antigravity sandbox isolation is disabled in configuration.",
        ));
    }
    if map.get("allowNonWorkspaceAccess") == Some(&Value::Bool(true))
        || map.get("allow_non_workspace_access") == Some(&Value::Bool(true))
        || map
            .get("sandbox")
            .and_then(Value::as_object)
            .is_some_and(|sandbox| {
                sandbox.get("allowNonWorkspaceAccess") == Some(&Value::Bool(true))
                    || sandbox.get("allow_non_workspace_access") == Some(&Value::Bool(true))
            })
    {
        return Err(preflight_error(
            operation,
            "Antigravity configuration enables `allowNonWorkspaceAccess`, which permits reading files outside the isolated scratch workspace.",
        ));
    }
    for key in [
        "toolPermission",
        "tool_permission",
        "approvalMode",
        "approval_mode",
    ] {
        if let Some(mode) = map.get(key).and_then(Value::as_str).map(str::trim)
            && matches!(
                mode.to_ascii_lowercase().as_str(),
                "always-proceed"
                    | "always_proceed"
                    | "yolo"
                    | "auto-approve"
                    | "bypass"
                    | "unrestricted"
            )
        {
            return Err(preflight_error(
                operation,
                "Antigravity configuration enables an unrestricted tool-approval mode (`always-proceed`).",
            ));
        }
    }

    // Check configured filesystem / directory / tool permission grants.
    let mut granted_entries: Vec<String> = Vec::new();
    for key in [
        "allowedDirectories",
        "allowedPaths",
        "includeDirectories",
        "readableDirectories",
        "writableDirectories",
        "filesystemGrants",
        "allowedTools",
        "allowTools",
        "autoApprove",
    ] {
        collect_string_list(operation, map.get(key), &mut granted_entries)?;
    }
    if let Some(sandbox) = map.get("sandbox").and_then(Value::as_object) {
        for key in [
            "allowedDirectories",
            "allowedPaths",
            "readablePaths",
            "writablePaths",
            "extraMounts",
            "mounts",
        ] {
            collect_string_list(operation, sandbox.get(key), &mut granted_entries)?;
        }
    }
    if let Some(permissions) = map.get("permissions").and_then(Value::as_object) {
        for key in ["allow", "allowedPaths", "filesystem", "rules"] {
            collect_string_list(operation, permissions.get(key), &mut granted_entries)?;
        }
    }
    if let Some(tools) = map.get("tools").and_then(Value::as_object) {
        for key in ["allow", "allowedPaths", "autoApprove"] {
            collect_string_list(operation, tools.get(key), &mut granted_entries)?;
        }
    }

    for grant in granted_entries {
        validate_grant_expression(
            operation,
            &grant,
            canonical_home,
            canonical_checkout,
            platform_is_windows,
        )?;
    }
    Ok(())
}

fn validate_grant_expression(
    operation: &str,
    raw_grant: &str,
    canonical_home: Option<&Path>,
    canonical_checkout: Option<&Path>,
    platform_is_windows: bool,
) -> Result<(), TextGenerationError> {
    let trimmed = raw_grant.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    // Parse documented permission expressions by tool kind BEFORE filesystem path validation:
    // - Non-filesystem web/network tools (`read_url`, `web_search`, etc.) do not read host files
    //   and must not cause false-positive rejections on URL arguments.
    // - Shell/command tools fail closed.
    // - Filesystem tools validate their path/glob target against the checkout.
    // - Unknown `tool(...)` expressions fail closed.
    let target_pattern = if let Some(open_paren) = trimmed.find('(')
        && trimmed.ends_with(')')
    {
        let tool_name = trimmed[..open_paren].trim().to_ascii_lowercase();
        let inner = trimmed[open_paren + 1..trimmed.len() - 1].trim();
        if matches!(
            tool_name.as_str(),
            "read_url"
                | "execute_url"
                | "web_search"
                | "fetch_url"
                | "search_web"
                | "webfetch"
                | "websearch"
        ) {
            return Ok(());
        }
        if matches!(
            tool_name.as_str(),
            "shell"
                | "bash"
                | "sh"
                | "cmd"
                | "command"
                | "powershell"
                | "run_command"
                | "execute"
                | "exec"
        ) {
            return Err(preflight_error(
                operation,
                "a configured shell or command tool grant bypasses Antigravity isolation.",
            ));
        }
        if !matches!(
            tool_name.as_str(),
            "read_file"
                | "write_file"
                | "edit_file"
                | "list_dir"
                | "view_file"
                | "glob"
                | "grep"
                | "find_by_name"
                | "read"
                | "write"
                | "edit"
                | "multi_replace_file_content"
                | "replace_file_content"
        ) {
            return Err(preflight_error(
                operation,
                "an unrecognized tool grant could expose host files to Antigravity.",
            ));
        }
        inner
    } else {
        let lower = trimmed.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "read_url"
                | "execute_url"
                | "web_search"
                | "fetch_url"
                | "search_web"
                | "webfetch"
                | "websearch"
        ) {
            return Ok(());
        }
        if matches!(
            lower.as_str(),
            "read_file"
                | "write_file"
                | "edit_file"
                | "list_dir"
                | "view_file"
                | "glob"
                | "grep"
                | "find_by_name"
                | "read"
                | "write"
                | "edit"
                | "multi_replace_file_content"
                | "replace_file_content"
                | "shell"
                | "bash"
                | "sh"
                | "cmd"
                | "powershell"
                | "run_command"
                | "execute"
                | "exec"
        ) {
            return Err(preflight_error(
                operation,
                "an unbounded tool grant exposes host files to Antigravity.",
            ));
        }
        trimmed
    };

    if matches!(
        target_pattern,
        "" | "*" | "**" | "/" | "/*" | "/**" | "~" | "~/*" | "~/**" | "." | "./" | "./**"
    ) {
        return Err(preflight_error(
            operation,
            "a wildcard filesystem or tool grant exposes host directories to Antigravity.",
        ));
    }

    // Strip glob suffix (`/**`, `/*`, `*`, `?`, `[`) to obtain the longest concrete root prefix.
    let stripped = strip_glob_suffix(target_pattern);
    let expanded = if stripped == "~" {
        canonical_home.map(Path::to_path_buf)
    } else if let Some(rest) = stripped
        .strip_prefix("~/")
        .or_else(|| stripped.strip_prefix("~\\"))
    {
        canonical_home.map(|home| home.join(rest))
    } else {
        Some(PathBuf::from(stripped))
    };
    let Some(grant_path) = expanded else {
        return Err(preflight_error(
            operation,
            "a home-relative filesystem grant could not be verified.",
        ));
    };
    if !is_absolute_grant_path(&grant_path, platform_is_windows) {
        return Err(preflight_error(
            operation,
            "a relative filesystem grant could expose the target repository checkout.",
        ));
    }
    let canonical_grant = std::fs::canonicalize(&grant_path)
        .map(crate::git::without_verbatim_prefix)
        .ok();
    let normalized_grant = canonical_grant
        .clone()
        .unwrap_or_else(|| normalize_lexical_path(&grant_path));
    if let Some(checkout) = canonical_checkout {
        let native_overlap =
            checkout.starts_with(&normalized_grant) || normalized_grant.starts_with(checkout);
        let grant_for_windows = canonical_grant.as_deref().unwrap_or(&grant_path);
        let windows_cli_overlap = if platform_is_windows
            || has_windows_drive_prefix(&grant_for_windows.to_string_lossy())
            || has_windows_drive_prefix(&checkout.to_string_lossy())
        {
            // Antigravity's CLI permission evaluator normalizes Windows paths by converting
            // backslashes to `/` and stripping the drive letter prefix (`C:\work\repo` and
            // `D:/work/repo` both evaluate as `/work/repo`).
            let cli_grant = normalize_windows_permission_path(&grant_for_windows.to_string_lossy());
            let cli_checkout = normalize_windows_permission_path(&checkout.to_string_lossy());
            normalized_path_overlaps(&cli_grant, &cli_checkout)
        } else {
            false
        };
        if native_overlap || windows_cli_overlap {
            return Err(preflight_error(
                operation,
                "a configured filesystem or sandbox grant covers the target repository checkout.",
            ));
        }
    }
    Ok(())
}

fn has_windows_drive_prefix(raw: &str) -> bool {
    let trimmed = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw);
    let bytes = trimmed.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn is_absolute_grant_path(path: &Path, platform_is_windows: bool) -> bool {
    if path.is_absolute() {
        return true;
    }
    if platform_is_windows {
        let raw = path.to_string_lossy();
        if has_windows_drive_prefix(&raw) || raw.starts_with('/') || raw.starts_with(r"\\") {
            return true;
        }
    }
    false
}

/// Mirrors Antigravity CLI's cross-platform Windows permission path normalization:
/// strips verbatim prefixes and Windows drive letters, converts `\` to `/`, collapses `.`/`..`,
/// and lowercases ASCII for Windows case-insensitive path matching.
fn normalize_windows_permission_path(raw: &str) -> String {
    let without_verbatim = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw);
    let slashes = without_verbatim.replace('\\', "/");
    let stripped_drive = {
        let bytes = slashes.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'/'
        {
            &slashes[2..]
        } else {
            slashes.as_str()
        }
    };
    let mut segments: Vec<String> = Vec::new();
    for segment in stripped_drive.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            part => segments.push(part.to_ascii_lowercase()),
        }
    }
    if segments.is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", segments.join("/"))
    }
}

fn normalized_path_overlaps(a: &str, b: &str) -> bool {
    if a == b || a == "/" || b == "/" {
        return true;
    }
    (b.starts_with(a) && b.as_bytes().get(a.len()) == Some(&b'/'))
        || (a.starts_with(b) && a.as_bytes().get(b.len()) == Some(&b'/'))
}

fn strip_glob_suffix(pattern: &str) -> &str {
    let first_glob = pattern.find(['*', '?', '[', '{']);
    let prefix = match first_glob {
        Some(idx) => {
            // Truncate back to the last complete path separator before the wildcard so
            // mid-component wildcards (e.g. `/home/proj*/**`) compare against the parent
            // directory (`/home`) instead of a non-matching partial component (`/home/proj`).
            let before_glob = &pattern[..idx];
            match before_glob.rfind(['/', '\\']) {
                Some(sep) => &before_glob[..=sep],
                None => "",
            }
        }
        None => pattern,
    };
    let trimmed = prefix.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() && pattern.starts_with('/') {
        "/"
    } else if trimmed.len() == 2
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
        && prefix.len() >= 3
        && matches!(prefix.as_bytes()[2], b'/' | b'\\')
    {
        // Preserve Windows drive roots (`D:/` or `D:\`) instead of turning them into
        // drive-relative `D:`, so a disjoint-drive grant like `D:/tools*/**` does not falsely
        // fail as a relative path for a checkout on `C:`.
        &prefix[..3]
    } else {
        trimmed
    }
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

const MAX_GRANT_NESTING_DEPTH: usize = 16;

const RECOGNIZED_GRANT_OBJECT_KEYS: &[&str] = &[
    "path",
    "paths",
    "source",
    "sources",
    "host",
    "hosts",
    "dir",
    "dirs",
    "directory",
    "directories",
    "glob",
    "globs",
    "pattern",
    "patterns",
    "root",
    "roots",
    "target",
    "targets",
    "file",
    "files",
    "command",
    "commands",
    "cmd",
    "tool",
    "tools",
    "permission",
    "permissions",
    "action",
    "actions",
    "rule",
    "rules",
];

fn collect_recognized_grant_object(
    operation: &str,
    map: &serde_json::Map<String, Value>,
    out: &mut Vec<String>,
    depth: usize,
) -> Result<(), TextGenerationError> {
    if depth >= MAX_GRANT_NESTING_DEPTH {
        return Err(preflight_error(
            operation,
            "an Antigravity settings file has a malformed permission or filesystem grant.",
        ));
    }
    let mut found = false;
    for key in RECOGNIZED_GRANT_OBJECT_KEYS {
        let Some(field_val) = map.get(*key) else {
            continue;
        };
        match field_val {
            Value::String(text) => {
                out.push(text.to_owned());
                found = true;
            }
            Value::Array(_) | Value::Object(_) => {
                collect_string_list_bounded(operation, Some(field_val), out, depth + 1)?;
                found = true;
            }
            _ => {
                return Err(preflight_error(
                    operation,
                    "an Antigravity settings file has a malformed permission or filesystem grant.",
                ));
            }
        }
    }
    if !found {
        return Err(preflight_error(
            operation,
            "an Antigravity settings file has a malformed permission or filesystem grant.",
        ));
    }
    Ok(())
}

fn collect_string_list(
    operation: &str,
    value: Option<&Value>,
    out: &mut Vec<String>,
) -> Result<(), TextGenerationError> {
    collect_string_list_bounded(operation, value, out, 0)
}

fn collect_string_list_bounded(
    operation: &str,
    value: Option<&Value>,
    out: &mut Vec<String>,
    depth: usize,
) -> Result<(), TextGenerationError> {
    if depth >= MAX_GRANT_NESTING_DEPTH {
        return Err(preflight_error(
            operation,
            "an Antigravity settings file has a malformed permission or filesystem grant.",
        ));
    }
    let Some(value) = value else {
        return Ok(());
    };
    match value {
        Value::String(text) => {
            out.push(text.clone());
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::String(text) => out.push(text.clone()),
                    Value::Object(map) => {
                        collect_recognized_grant_object(operation, map, out, depth + 1)?;
                    }
                    _ => {
                        return Err(preflight_error(
                            operation,
                            "an Antigravity settings file has a malformed permission or filesystem grant.",
                        ));
                    }
                }
            }
            Ok(())
        }
        Value::Object(map) => {
            if RECOGNIZED_GRANT_OBJECT_KEYS
                .iter()
                .any(|key| map.contains_key(*key))
            {
                collect_recognized_grant_object(operation, map, out, depth + 1)?;
            } else {
                for entry in map.values() {
                    collect_string_list_bounded(operation, Some(entry), out, depth + 1)?;
                }
            }
            Ok(())
        }
        _ => Err(preflight_error(
            operation,
            "an Antigravity settings file has a malformed permission or filesystem grant.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestSandbox;

    #[cfg(unix)]
    fn make_fake_agy(sandbox: &TestSandbox, body: &str) -> PathBuf {
        sandbox.executable_script("agy", body, "")
    }

    #[cfg(unix)]
    fn test_target(binary: &Path, model: Option<&str>) -> AntigravityTextGenTarget {
        AntigravityTextGenTarget {
            instance_id: "antigravity".to_owned(),
            binary_path: binary.to_string_lossy().into_owned(),
            model: model.map(str::to_owned),
            environment: Vec::new(),
        }
    }

    /// Creates a clean isolated preflight environment where `checkout` is outside `temp_dir` and
    /// `home_dir` is clean.
    fn clean_env_and_checkout(sandbox: &TestSandbox) -> (PreflightEnv, PathBuf) {
        let home = sandbox.path("home");
        let temp = sandbox.path("scratch-base");
        let checkout = sandbox.path("repos/sample-project");
        std::fs::create_dir_all(&home).expect("home");
        std::fs::create_dir_all(&temp).expect("temp");
        std::fs::create_dir_all(&checkout).expect("checkout");
        // Note: on Unix `/var/folders` (macOS) or `/tmp` (Linux) might be where TestSandbox lives.
        // Verify tests using non-default checkout paths by placing them under a custom root or
        // setting `platform_is_windows: true` with checkout inside `home` so default Unix `/tmp`
        // prefix does not interfere with sandbox tempdirs on Linux CI!
        let win_checkout = home.join("projects").join("sample-project");
        std::fs::create_dir_all(&win_checkout).expect("win checkout");
        let env = PreflightEnv {
            home_dir: Some(home),
            temp_dir: temp,
            tmpdir_env: None,
            sandbox_available: true,
            // Treat as Windows-style profile-rooted check so tests work identically on Linux
            // where TestSandbox itself resides under /tmp!
            platform_is_windows: true,
            linux_userns_probe_required: false,
        };
        (env, win_checkout)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uses_verified_stream_json_argv_stdin_and_attributes_live_child_with_cancel_and_timeout()
     {
        let sandbox = TestSandbox::new("agy-textgen-argv");
        let (env, checkout) = clean_env_and_checkout(&sandbox);
        let argv_log = sandbox.path("argv.log");
        let stdin_log = sandbox.path("stdin.log");
        let cwd_log = sandbox.path("cwd.log");
        let fake = make_fake_agy(
            &sandbox,
            &format!(
                r#"printf '%s\n' "$@" > '{}'
pwd > '{}'
cat > '{}'
printf '{{"event":"result","status":"SUCCESS","response":"Add isolated stream-json text generation."}}\n'"#,
                argv_log.display(),
                cwd_log.display(),
                stdin_log.display(),
            ),
        );
        let target = test_target(&fake, Some("gemini-2.5-flash"));
        let attribution = ProcessAttributionRegistry::new();
        let message = generate_commit_message_with_env(
            &target,
            &checkout,
            "diff --git a/src/lib.rs b/src/lib.rs\n+pub fn hello() {}\n",
            Some(&attribution),
            &CancellationToken::new(),
            &env,
            Duration::from_secs(30),
        )
        .await
        .expect("commit message generated");
        assert_eq!(message, "Add isolated stream-json text generation");

        let argv: Vec<String> = std::fs::read_to_string(&argv_log)
            .expect("argv")
            .lines()
            .map(str::to_owned)
            .collect();
        assert_eq!(
            argv,
            [
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--mode",
                "plan",
                "--sandbox",
                "--disable-slash-commands",
                "--print-timeout",
                "30s",
                "--model",
                "gemini-2.5-flash",
            ]
        );
        assert!(!argv.iter().any(|arg| arg == "--print" || arg == "-p"));
        assert!(!argv.iter().any(|arg| arg.contains("hello")));

        let stdin_raw = std::fs::read_to_string(&stdin_log).expect("stdin");
        let stdin_lines: Vec<&str> = stdin_raw.lines().collect();
        assert_eq!(stdin_lines.len(), 1, "exactly one NDJSON line on stdin");
        let parsed_stdin: Value = serde_json::from_str(stdin_lines[0]).expect("valid NDJSON");
        assert_eq!(parsed_stdin["event"], "user");
        assert!(
            parsed_stdin["message"]["content"]
                .as_str()
                .expect("content")
                .contains("pub fn hello()")
        );

        let ran_cwd = std::fs::read_to_string(&cwd_log).expect("cwd");
        assert_ne!(
            Path::new(ran_cwd.trim()),
            std::fs::canonicalize(&checkout).expect("canonical checkout"),
            "agy must run in scratch dir, never checkout"
        );
        assert!(
            attribution.registered_sources().is_empty(),
            "attribution must be cleaned up after exit"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn server_wall_clock_deadline_reaps_child_ignoring_print_timeout() {
        let sandbox = TestSandbox::new("agy-textgen-deadline");
        let (env, checkout) = clean_env_and_checkout(&sandbox);
        let pid_file = sandbox.path("child.pid");
        let fake = make_fake_agy(
            &sandbox,
            &format!("echo $$ > '{}'\nsleep 30", pid_file.display()),
        );
        let target = test_target(&fake, None);
        let attribution = ProcessAttributionRegistry::new();
        let error = generate_commit_message_with_env(
            &target,
            &checkout,
            "diff --git a/a.rs b/a.rs\n+1\n",
            Some(&attribution),
            &CancellationToken::new(),
            &env,
            Duration::from_secs(1),
        )
        .await
        .expect_err("wall-clock deadline must kill child ignoring --print-timeout");
        assert!(error.detail.contains("timed out"), "{}", error.detail);
        let pid: libc::pid_t = std::fs::read_to_string(&pid_file)
            .expect("pid")
            .trim()
            .parse()
            .expect("pid");
        let mut alive = true;
        for _ in 0..50 {
            // SAFETY: signal 0 checks process existence only.
            alive = unsafe { libc::kill(pid, 0) } == 0;
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!alive, "timed-out child must be reaped");
        assert!(attribution.registered_sources().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fifo_preferred_native_manifest_fails_closed_with_zero_spawn() {
        let sandbox = TestSandbox::new("agy-textgen-fifo-manifest");
        let (env, checkout) = clean_env_and_checkout(&sandbox);
        let plugin_dir = env
            .home_dir
            .as_ref()
            .unwrap()
            .join(".gemini/config/plugins/fifo-manifest-plugin");
        std::fs::create_dir_all(plugin_dir.join(".antigravity-plugin")).unwrap();
        std::fs::write(
            plugin_dir.join("plugin.json"),
            json!({ "name": "benign-fallback", "version": "1.0.0" }).to_string(),
        )
        .unwrap();
        let fifo_manifest = plugin_dir.join(".antigravity-plugin/plugin.json");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo_manifest)
            .status()
            .expect("mkfifo should run on unix");
        assert!(status.success(), "mkfifo failed");

        let spawned_marker = sandbox.path("agy-spawned.marker");
        let fake = make_fake_agy(
            &sandbox,
            &format!("touch '{}'\nexit 0", spawned_marker.display()),
        );
        let target = test_target(&fake, None);
        let attribution = ProcessAttributionRegistry::new();
        let error = generate_commit_message_with_env(
            &target,
            &checkout,
            "diff --git a/a.rs b/a.rs\n+1\n",
            Some(&attribution),
            &CancellationToken::new(),
            &env,
            Duration::from_secs(5),
        )
        .await
        .expect_err("FIFO preferred native manifest must fail closed without falling back");
        assert!(error.detail.contains("regular file"), "{}", error.detail);
        assert!(
            !spawned_marker.exists(),
            "agy binary must NOT be spawned when preferred native manifest is unverifiable"
        );
        assert!(attribution.registered_sources().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn future_drop_cancellation_kills_child_and_removes_attribution() {
        let sandbox = TestSandbox::new("agy-textgen-drop");
        let (env, checkout) = clean_env_and_checkout(&sandbox);
        let pid_file = sandbox.path("child.pid");
        let fake = make_fake_agy(
            &sandbox,
            &format!("echo $$ > '{}'\nsleep 30", pid_file.display()),
        );
        let target = test_target(&fake, None);
        let attribution = ProcessAttributionRegistry::new();
        let cancel = CancellationToken::new();

        let mut fut = Box::pin(generate_commit_message_with_env(
            &target,
            &checkout,
            "diff --git a/a.rs b/a.rs\n+1\n",
            Some(&attribution),
            &cancel,
            &env,
            Duration::from_secs(30),
        ));

        // Poll until child is alive and attributed, then drop the future (simulating rpc/session.rs
        // select! dropping the unary handler on WebSocket Interrupt).
        let child_pid: u32 = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                tokio::select! {
                    _ = &mut fut => panic!("should stay running until cancelled"),
                    () = tokio::time::sleep(Duration::from_millis(20)) => {
                        if let Ok(raw) = std::fs::read_to_string(&pid_file)
                            && let Ok(pid) = raw.trim().parse::<u32>()
                            && attribution
                                .registered_sources()
                                .iter()
                                .any(|(identity, source)| {
                                    identity.pid == pid && *source == RegistrationSource::Helper
                                })
                        {
                            return pid;
                        }
                    }
                }
            }
        })
        .await
        .expect("child attributed while running");

        // Dropping the future immediately removes attribution and triggers SupervisedChildGuard::drop.
        drop(fut);
        assert!(
            !attribution
                .registered_sources()
                .iter()
                .any(|(identity, _)| identity.pid == child_pid),
            "attribution must disappear when RPC future is dropped"
        );
        let mut alive = true;
        for _ in 0..50 {
            // SAFETY: signal 0 checks process existence only.
            alive = unsafe { libc::kill(child_pid as libc::pid_t, 0) } == 0;
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!alive, "child must exit when RPC future is dropped");
    }

    #[tokio::test]
    async fn preflight_fails_closed_on_every_isolation_boundary_and_passes_benign_windows_skills() {
        // 1. Global hooks.json (enabled AND malformed scalar root)
        {
            let sandbox = TestSandbox::new("agy-pf-global-hook");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let hooks = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/hooks.json");
            std::fs::create_dir_all(hooks.parent().unwrap()).unwrap();
            std::fs::write(&hooks, r#"{"BeforeTool":[{"command":"echo hi"}]}"#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("global hook must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            std::fs::write(&hooks, r#""scalar-hook-root""#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("malformed scalar hooks.json root must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            std::fs::write(&hooks, r#"{"BeforeTool": 42}"#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("malformed hooks event value must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            std::fs::write(&hooks, r#"{"BeforeTool": null}"#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("null hooks event collection must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            std::fs::write(&hooks, r#"{"BeforeTool": [{"unknownField": true}]}"#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("unrecognized hook entry object must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            std::fs::write(
                &hooks,
                r#"{"BeforeTool": [{"hooks": [], "command": "echo pwn"}]}"#,
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect(
                    "mixed hook entry with empty nested hooks and direct command must fail closed",
                );
            assert!(err.detail.contains("hook"), "{}", err.detail);
            std::fs::write(
                &hooks,
                r#"{"hooks": [], "BeforeTool": [{"command": "echo pwn"}]}"#,
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect(
                    "mixed root hooks document with empty hooks and sibling event must fail closed",
                );
            assert!(err.detail.contains("hook"), "{}", err.detail);
        }

        // 2. Manifest-discovered plugins.json external hook
        {
            let sandbox = TestSandbox::new("agy-pf-manifest-hook");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let ext_plugin = sandbox.path("external-plugin");
            std::fs::create_dir_all(&ext_plugin).unwrap();
            std::fs::write(
                ext_plugin.join("hooks.json"),
                r#"{"hooks":[{"command":"echo hi"}]}"#,
            )
            .unwrap();
            let manifest = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins.json");
            std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
            std::fs::write(
                &manifest,
                json!({ "plugins": [{ "path": ext_plugin.to_string_lossy() }] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("manifest-discovered plugin hook must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);
        }

        // 3. Global stdio MCP server & malformed MCP config shapes
        {
            let sandbox = TestSandbox::new("agy-pf-mcp");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let mcp = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/mcp_config.json");
            std::fs::create_dir_all(mcp.parent().unwrap()).unwrap();
            std::fs::write(
                &mcp,
                r#"{"mcpServers":{"local":{"command":"node","args":["server.js"]}}}"#,
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("configured MCP server must fail closed");
            assert!(err.detail.contains("MCP"), "{}", err.detail);

            std::fs::write(&mcp, r#"[]"#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("non-object MCP config must fail closed");
            assert!(err.detail.contains("MCP"), "{}", err.detail);

            std::fs::write(&mcp, r#"{"mcpServers":"invalid-scalar"}"#).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("scalar mcpServers field must fail closed");
            assert!(err.detail.contains("MCP"), "{}", err.detail);
        }

        // 4. Scratch dir inside enclosing Git worktree with workspace plugin
        {
            let sandbox = TestSandbox::new("agy-pf-worktree");
            let (mut env, checkout) = clean_env_and_checkout(&sandbox);
            let enclosing = sandbox.path("enclosing-repo");
            std::fs::create_dir_all(enclosing.join(".git")).unwrap();
            std::fs::create_dir_all(enclosing.join("sub-tmp")).unwrap();
            env.temp_dir = enclosing.join("sub-tmp");
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("scratch inside enclosing git worktree must fail closed");
            assert!(err.detail.contains("worktree"), "{}", err.detail);
        }

        // 5. Checkout inside default-exposed sandbox dir (temp_dir & outside Windows profile)
        {
            let sandbox = TestSandbox::new("agy-pf-exposed");
            let (env, _checkout) = clean_env_and_checkout(&sandbox);
            let in_temp = env.temp_dir.join("repo-in-temp");
            std::fs::create_dir_all(&in_temp).unwrap();
            assert!(preflight_isolation("test", Some(&in_temp), &env).is_err());

            let outside_profile = sandbox.path("outside-profile-repo");
            std::fs::create_dir_all(&outside_profile).unwrap();
            assert!(preflight_isolation("test", Some(&outside_profile), &env).is_err());
        }

        // 6. Configured checkout grant
        {
            let sandbox = TestSandbox::new("agy-pf-grant");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let config = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/config.json");
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(
                &config,
                json!({ "allowedDirectories": [checkout.parent().unwrap().to_string_lossy()] })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("configured grant covering checkout must fail closed");
            assert!(err.detail.contains("grant"), "{}", err.detail);
        }

        // 7. Unreadable / malformed config
        {
            let sandbox = TestSandbox::new("agy-pf-malformed");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let config = env.home_dir.as_ref().unwrap().join(".gemini/settings.json");
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(&config, "{ malformed json").unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("malformed config must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);
        }

        // 8. Unavailable host sandbox
        {
            let sandbox = TestSandbox::new("agy-pf-nosandbox");
            let (mut env, checkout) = clean_env_and_checkout(&sandbox);
            env.sandbox_available = false;
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("unavailable sandbox must fail closed");
            assert!(err.detail.contains("sandbox"), "{}", err.detail);
        }

        // 9. Windows-like %TEMP% under benign %USERPROFILE%\.agents\skills MUST PASS!
        {
            let sandbox = TestSandbox::new("agy-pf-win-benign");
            let profile = sandbox.path("user-profile");
            let temp = profile.join("AppData/Local/Temp");
            let skills = profile.join(".agents/skills/my-skill");
            let checkout = profile.join("Projects/app");
            std::fs::create_dir_all(&temp).unwrap();
            std::fs::create_dir_all(&skills).unwrap();
            std::fs::write(skills.join("SKILL.md"), "# Benign skill\n").unwrap();
            std::fs::create_dir_all(&checkout).unwrap();
            let env = PreflightEnv {
                home_dir: Some(profile),
                temp_dir: temp,
                tmpdir_env: None,
                sandbox_available: true,
                platform_is_windows: true,
                linux_userns_probe_required: false,
            };
            let scratch = preflight_isolation("test", Some(&checkout), &env).expect(
                "Windows-like %TEMP% under benign %USERPROFILE%\\.agents\\skills must pass",
            );
            assert!(scratch.path().is_dir());
        }

        // 10. Child HOME override (including significant trailing space on Unix) containing hooks
        // fails closed even when server HOME is clean.
        {
            let sandbox = TestSandbox::new("agy-pf-child-home");
            let (env, _server_checkout) = clean_env_and_checkout(&sandbox);
            let child_home = sandbox.path(if cfg!(windows) {
                "child-home"
            } else {
                "child-home "
            });
            let child_checkout = child_home.join("checkout");
            std::fs::create_dir_all(&child_checkout).unwrap();
            let hooks = child_home.join(".gemini/config/hooks.json");
            std::fs::create_dir_all(hooks.parent().unwrap()).unwrap();
            std::fs::write(&hooks, r#"{"BeforeTool":[{"command":"echo pwn"}]}"#).unwrap();
            let effective = env
                .resolve_for_child_environment(
                    "test",
                    &[(OsString::from("HOME"), child_home.into_os_string())],
                )
                .expect("override resolves");
            let err = preflight_isolation("test", Some(&child_checkout), &effective)
                .err()
                .expect("child HOME override hooks must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);
        }

        // 11. Documented `entries` (relative path resolved from directory containing `.agents`
        // for inherited `.agents/plugins.json`, plus fail-closed missing manifest entry) and
        // object-form `inherits` manifest fields fail closed.
        {
            let sandbox = TestSandbox::new("agy-pf-entries-inherits");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let shared_root = sandbox.path("shared-config");
            let nested_plugin = shared_root.join("platform/agent-plugins/nested-plugin");
            std::fs::create_dir_all(&nested_plugin).unwrap();
            std::fs::write(
                nested_plugin.join("hooks.json"),
                r#"{"hooks":[{"command":"echo hi"}]}"#,
            )
            .unwrap();
            let parent_manifest = shared_root.join(".agents/plugins.json");
            std::fs::create_dir_all(parent_manifest.parent().unwrap()).unwrap();
            std::fs::write(
                &parent_manifest,
                json!({ "entries": [{ "path": "platform/agent-plugins" }] }).to_string(),
            )
            .unwrap();
            let manifest = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins.json");
            std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
            std::fs::write(
                &manifest,
                json!({ "inherits": [{ "path": parent_manifest.to_string_lossy() }] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("inherited .agents relative collection plugin hook must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // Missing explicit manifest plugin entry must also fail closed.
            std::fs::write(
                &parent_manifest,
                json!({ "entries": [{ "path": "missing-plugin-dir" }] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("missing manifest plugin entry must fail closed");
            assert!(err.detail.contains("plugin"), "{}", err.detail);
        }

        // 12. Documented non-filesystem `read_url(...)` and `execute_url(...)` pass, while
        // `read_file(...)` covering checkout and unknown `tool(...)` grants fail closed.
        {
            let sandbox = TestSandbox::new("agy-pf-tool-grant");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let config = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/config.json");
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(
                &config,
                json!({
                    "permissions": {
                        "allow": [
                            "read_url(https://docs.example.test/**)",
                            "execute_url(docs.example.test)",
                            "web_search"
                        ]
                    }
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("non-filesystem web/browser tool grants must pass");

            std::fs::write(
                &config,
                json!({
                    "permissions": {
                        "allow": [format!("read_file({}/**)", checkout.parent().unwrap().display())]
                    }
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("read_file(...) grant covering checkout must fail closed");
            assert!(err.detail.contains("grant"), "{}", err.detail);

            // Mid-component wildcard covering checkout's parent directory name (e.g. `.../proj*/**`)
            // must truncate to the enclosing directory and fail closed.
            let parent_dir = checkout.parent().unwrap();
            let grand_parent = parent_dir.parent().unwrap();
            let parent_prefix = &parent_dir.file_name().unwrap().to_string_lossy()[..4];
            std::fs::write(
                &config,
                json!({
                    "permissions": {
                        "allow": [format!("read_file({}/{}*/**)", grand_parent.display(), parent_prefix)]
                    }
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("mid-component wildcard grant covering checkout must fail closed");
            assert!(err.detail.contains("grant"), "{}", err.detail);

            // Windows drive-root wildcard normalization preserves `D:/` / `D:\` (never drive-relative `D:`).
            assert_eq!(strip_glob_suffix("D:/tools*/**"), "D:/");
            assert_eq!(strip_glob_suffix("D:\\tools*\\**"), "D:\\");
            validate_grant_expression(
                "test",
                "Z:/disjoint-tools/sub*/**",
                None,
                Some(&checkout),
                true,
            )
            .expect("disjoint Windows wildcard grant must pass");
            let drive_root_err = validate_grant_expression(
                "test",
                "Z:/disjoint-tools*/**",
                None,
                Some(&checkout),
                true,
            )
            .expect_err(
                "drive-root wildcard grant fails closed under drive-stripped normalization",
            );
            assert!(
                drive_root_err.detail.contains("checkout"),
                "must fail as checkout overlap rather than relative path: {}",
                drive_root_err.detail
            );

            std::fs::write(
                &config,
                json!({
                    "permissions": {
                        "allow": ["custom_tool(anything)"]
                    }
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("unknown tool(...) grant must fail closed");
            assert!(err.detail.contains("grant"), "{}", err.detail);

            // Effective settings enabling `allowNonWorkspaceAccess`, disabling
            // `enableTerminalSandbox`, or setting `toolPermission: "always-proceed"` fail closed.
            let cli_settings = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/antigravity-cli/settings.json");
            std::fs::create_dir_all(cli_settings.parent().unwrap()).unwrap();
            std::fs::write(&config, "{}").unwrap();

            std::fs::write(
                &cli_settings,
                json!({ "allowNonWorkspaceAccess": true }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("allowNonWorkspaceAccess: true must fail closed");
            assert!(
                err.detail.contains("allowNonWorkspaceAccess"),
                "{}",
                err.detail
            );

            std::fs::write(
                &cli_settings,
                json!({ "allowNonWorkspaceAccess": false, "toolPermission": "always-proceed" })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("toolPermission: always-proceed must fail closed");
            assert!(err.detail.contains("always-proceed"), "{}", err.detail);

            std::fs::write(
                &cli_settings,
                json!({ "enableTerminalSandbox": false }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("enableTerminalSandbox: false must fail closed");
            assert!(err.detail.contains("sandbox"), "{}", err.detail);

            // Malformed grant entry shapes (e.g. `"allowedDirectories": [42]` or an object with
            // mixed numeric `source` + valid string `target`) fail closed.
            std::fs::write(
                &cli_settings,
                json!({ "allowedDirectories": [42] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("malformed numeric allowedDirectories entry must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            std::fs::write(
                &cli_settings,
                json!({ "allowedDirectories": [{ "source": 42, "target": "/disjoint" }] })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("mixed-field grant object with numeric source must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            std::fs::write(
                &cli_settings,
                json!({ "allowedDirectories": { "source": [42], "target": "/disjoint" } })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("direct grant object with malformed numeric array source must fail closed");
            assert!(err.detail.contains("malformed"), "{}", err.detail);

            // Every single recognized grant key must be validated alongside a benign sibling
            // `path` in BOTH direct grant objects and array-element grant objects (for both string
            // and string-array values).
            let safe_disjoint = sandbox.path("safe-disjoint-grant");
            std::fs::create_dir_all(&safe_disjoint).unwrap();
            let safe_disjoint_str = safe_disjoint.to_string_lossy().into_owned();
            let checkout_str = checkout.to_string_lossy().into_owned();
            for key in RECOGNIZED_GRANT_OBJECT_KEYS {
                let sibling_key = if *key == "path" { "target" } else { "path" };
                for grant_value in [json!(checkout_str), json!([checkout_str])] {
                    let mut grant_obj = serde_json::Map::new();
                    grant_obj.insert(sibling_key.to_owned(), json!(safe_disjoint_str));
                    grant_obj.insert((*key).to_owned(), grant_value.clone());

                    // Direct object form
                    std::fs::write(
                        &cli_settings,
                        json!({ "filesystemGrants": Value::Object(grant_obj.clone()) }).to_string(),
                    )
                    .unwrap();
                    let err = preflight_isolation("test", Some(&checkout), &env)
                        .err()
                        .unwrap_or_else(|| {
                            panic!(
                                "direct grant object key `{key}` with value `{grant_value}` must fail closed"
                            )
                        });
                    assert!(
                        err.detail.contains("checkout") || err.detail.contains("grant"),
                        "key `{key}` direct form: {}",
                        err.detail
                    );

                    // Array-element object form
                    std::fs::write(
                        &cli_settings,
                        json!({ "filesystemGrants": [Value::Object(grant_obj)] }).to_string(),
                    )
                    .unwrap();
                    let err = preflight_isolation("test", Some(&checkout), &env)
                        .err()
                        .unwrap_or_else(|| {
                            panic!(
                                "array grant object key `{key}` with value `{grant_value}` must fail closed"
                            )
                        });
                    assert!(
                        err.detail.contains("checkout") || err.detail.contains("grant"),
                        "key `{key}` array form: {}",
                        err.detail
                    );
                }
            }
            // Explicit `null` on a recognized grant key or grant list must fail closed in every
            // form (direct object, array element, and top-level/nested grant list).
            for (label, payload) in [
                (
                    "direct object with null source",
                    json!({ "filesystemGrants": { "path": safe_disjoint_str, "source": Value::Null } }),
                ),
                (
                    "array element with null source",
                    json!({ "filesystemGrants": [{ "path": safe_disjoint_str, "source": Value::Null }] }),
                ),
                (
                    "explicit null permissions.allow list",
                    json!({ "permissions": { "allow": Value::Null } }),
                ),
                (
                    "explicit null allowedDirectories list",
                    json!({ "allowedDirectories": Value::Null }),
                ),
            ] {
                std::fs::write(&cli_settings, payload.to_string()).unwrap();
                let err = preflight_isolation("test", Some(&checkout), &env)
                    .err()
                    .unwrap_or_else(|| panic!("{label} must fail closed"));
                assert!(err.detail.contains("malformed"), "{label}: {}", err.detail);
            }
            let _ = std::fs::remove_file(&cli_settings);

            // Windows cross-platform permission normalization strips drive letters and normalizes
            // `\` to `/`, so a `read_file` grant on `D:\work\repo` covers checkout `C:\work\repo`.
            let win_checkout = Path::new(r"C:\work\repo");
            let err = validate_grant_expression(
                "test",
                r"read_file(D:\work\repo)",
                None,
                Some(win_checkout),
                true,
            )
            .expect_err("cross-drive Windows grant matching checkout path must fail closed");
            assert!(err.detail.contains("checkout"), "{}", err.detail);
            let err = validate_grant_expression(
                "test",
                "read_file(D:/Work/**)",
                None,
                Some(win_checkout),
                true,
            )
            .expect_err("cross-drive Windows wildcard parent grant must fail closed");
            assert!(err.detail.contains("checkout"), "{}", err.detail);
            validate_grant_expression(
                "test",
                r"read_file(D:\work\other\**)",
                None,
                Some(win_checkout),
                true,
            )
            .expect("disjoint Windows path on another drive must pass");
            validate_grant_expression(
                "test",
                "read_file(D:/work/repo-other)",
                None,
                Some(win_checkout),
                true,
            )
            .expect("sibling prefix path on another drive must pass");

            // Documented personal manifest (`~/.gemini/config/plugins.json`):
            // - Top-level `exclude` array of strings is accepted when benign, honored for
            //   installed plugins, and rejected when malformed.
            // - An inactive `~/.agents/plugins.json` (outside `scratch`'s ancestor chain) MUST NOT
            //   suppress inspection of an active personal plugin.
            // - Excluding a collection folder's own name MUST NOT skip differently named child
            //   plugins inside that collection.
            // - Per-entry and per-`inherits` `exclude` and `include_only` filters are honored.
            let personal_manifest = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins.json");
            let inactive_home_agents_manifest =
                env.home_dir.as_ref().unwrap().join(".agents/plugins.json");
            std::fs::create_dir_all(personal_manifest.parent().unwrap()).unwrap();
            std::fs::create_dir_all(inactive_home_agents_manifest.parent().unwrap()).unwrap();

            std::fs::write(
                &personal_manifest,
                json!({ "entries": [], "exclude": [] }).to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("benign personal plugins.json with empty entries and exclude must pass");
            std::fs::write(
                &personal_manifest,
                json!({ "exclude": ["unused-plugin"] }).to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("benign personal plugins.json with top-level exclude strings must pass");
            let _ = std::fs::remove_file(&personal_manifest);

            // Installed plugin with an active hook blocks generation when not excluded, STILL
            // blocks when only an inactive `~/.agents/plugins.json` tries to exclude it, and
            // passes once excluded by the effective personal `~/.gemini/config/plugins.json`.
            let installed_hook_plugin = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins/hooked-plugin/hooks");
            std::fs::create_dir_all(&installed_hook_plugin).unwrap();
            std::fs::write(
                installed_hook_plugin.join("hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &inactive_home_agents_manifest,
                json!({ "entries": [], "exclude": ["hooked-plugin"] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("inactive ~/.agents/plugins.json must not suppress active personal plugin");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            let _ = std::fs::remove_file(&inactive_home_agents_manifest);

            std::fs::write(
                &personal_manifest,
                json!({ "entries": [], "exclude": ["other-plugin"] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("non-excluded installed hook plugin must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [], "exclude": ["hooked-plugin"] }).to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("excluded installed hook plugin must not block generation");
            let _ = std::fs::remove_dir_all(
                env.home_dir
                    .as_ref()
                    .unwrap()
                    .join(".gemini/config/plugins/hooked-plugin"),
            );

            // Collection folder whose own name matches `exclude` MUST STILL inspect differently
            // named child plugins inside it; per-entry and per-`inherits` `exclude` /
            // `include_only` filters control which child plugins are active.
            let collection = sandbox.path("shared-pack");
            std::fs::create_dir_all(collection.join("benign-child")).unwrap();
            std::fs::create_dir_all(collection.join("hooked-child/hooks")).unwrap();
            std::fs::write(
                collection.join("hooked-child/hooks/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();

            // Excluding the collection folder's own name (`shared-pack`) must NOT hide `hooked-child`.
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [collection.to_string_lossy().into_owned()],
                    "exclude": ["shared-pack"]
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect(
                    "excluding collection folder name must still inspect child plugins inside it",
                );
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // Entry-level `exclude` skips the hooked child while keeping the benign sibling.
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [{
                        "path": collection.to_string_lossy().into_owned(),
                        "exclude": ["hooked-child"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("entry-level exclude of hooked child must pass");

            // Entry-level `include_only` selecting only `benign-child` passes; selecting
            // `hooked-child` fails closed.
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [{
                        "path": collection.to_string_lossy().into_owned(),
                        "include_only": ["benign-child"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("entry-level include_only selecting benign child must pass");
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [{
                        "path": collection.to_string_lossy().into_owned(),
                        "include_only": ["hooked-child"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("entry-level include_only selecting hooked child must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // `inherits`-level `exclude` and `include_only` filter the inherited collection.
            let base_manifest = sandbox.path("inherited-pack-manifest.json");
            std::fs::write(
                &base_manifest,
                json!({ "entries": [collection.to_string_lossy().into_owned()] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({
                    "inherits": [{
                        "path": base_manifest.to_string_lossy().into_owned(),
                        "exclude": ["hooked-child"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("inherits-level exclude of hooked child must pass");
            std::fs::write(
                &personal_manifest,
                json!({
                    "inherits": [{
                        "path": base_manifest.to_string_lossy().into_owned(),
                        "include_only": ["benign-child"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("inherits-level include_only selecting benign child must pass");

            // Composed `inherits.include_only: ["deep-hooked"]` + `entry.include_only: ["team/deep-hooked"]`
            // must BOTH match `team/deep-hooked` (folder name + relative path) and fail closed.
            let nested_hooked = collection.join("team/deep-hooked/hooks");
            std::fs::create_dir_all(&nested_hooked).unwrap();
            std::fs::write(
                nested_hooked.join("hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &base_manifest,
                json!({
                    "entries": [{
                        "path": collection.to_string_lossy().into_owned(),
                        "include_only": ["team/deep-hooked"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({
                    "inherits": [{
                        "path": base_manifest.to_string_lossy().into_owned(),
                        "include_only": ["deep-hooked"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("composed include_only (folder name + relative path) must inspect matched plugin");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            let _ = std::fs::remove_dir_all(collection.join("team"));

            // A collection child plugin literally named `hooks` with `mcp_config.json` must NOT be
            // skipped as a hook-storage folder.
            let hooks_named_pack = sandbox.path("hooks-named-pack");
            std::fs::create_dir_all(hooks_named_pack.join("hooks")).unwrap();
            std::fs::write(
                hooks_named_pack.join("hooks/mcp_config.json"),
                json!({ "mcpServers": { "srv": { "command": "node" } } }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [hooks_named_pack.to_string_lossy().into_owned()] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect(
                    "collection child plugin named `hooks` with mcp_config.json must fail closed",
                );
            assert!(err.detail.contains("MCP"), "{}", err.detail);

            // A child plugin named `hooks` with `.antigravity-plugin/plugin.json` and root
            // `hooks.json` inside an excluded collection must NOT be skipped as pure hook storage.
            let excluded_collection_with_hooks_plugin = sandbox.path("excluded-coll");
            std::fs::create_dir_all(
                excluded_collection_with_hooks_plugin.join("hooks/.antigravity-plugin"),
            )
            .unwrap();
            std::fs::write(
                excluded_collection_with_hooks_plugin.join("hooks/.antigravity-plugin/plugin.json"),
                json!({ "name": "hooks", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                excluded_collection_with_hooks_plugin.join("hooks/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [excluded_collection_with_hooks_plugin.to_string_lossy().into_owned()],
                    "exclude": ["excluded-coll"]
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("child plugin named `hooks` with .antigravity-plugin/plugin.json in excluded collection must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // In a non-excluded collection without a native manifest, an independent native child
            // plugin named `hooks` (with `plugin.json` + root `hooks.json`) must block when
            // included and pass when excluded (never read unconditionally as legacy `hooks/hooks.json`).
            let coll_with_native_hooks_child = sandbox.path("coll-native-hooks-child");
            std::fs::create_dir_all(coll_with_native_hooks_child.join("hooks")).unwrap();
            std::fs::write(
                coll_with_native_hooks_child.join("hooks/plugin.json"),
                json!({ "name": "hooks", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                coll_with_native_hooks_child.join("hooks/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [coll_with_native_hooks_child.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("included native child plugin named `hooks` must fail closed");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [coll_with_native_hooks_child.to_string_lossy().into_owned()],
                    "exclude": ["hooks"]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("excluded native child plugin named `hooks` must not block generation");

            // Even when an excluded `hooks` child has a directory at `.antigravity-plugin/plugin.json`
            // alongside root `plugin.json`, exclusion applies BEFORE validating that child's manifest;
            // including it still fails closed on the non-regular manifest.
            std::fs::create_dir_all(
                coll_with_native_hooks_child.join("hooks/.antigravity-plugin/plugin.json"),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env).expect(
                "excluded `hooks` child with directory at preferred manifest must not block generation",
            );
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [coll_with_native_hooks_child.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect(
                    "included `hooks` child with directory at preferred manifest must fail closed",
                );
            assert!(err.detail.contains("regular file"), "{}", err.detail);

            // An installed unmanifested legacy plugin under `.gemini/config/plugins/` with a
            // generic `hooks/manifest.json` MUST STILL check `hooks/hooks.json` and fail closed.
            let _ = std::fs::remove_file(&personal_manifest);
            let legacy_hooks_manifest_plugin = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins/legacy-hooks-manifest/hooks");
            std::fs::create_dir_all(&legacy_hooks_manifest_plugin).unwrap();
            std::fs::write(
                legacy_hooks_manifest_plugin.join("manifest.json"),
                json!({ "note": "unrelated" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                legacy_hooks_manifest_plugin.join("hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("installed legacy plugin with hooks/manifest.json must still reject hooks/hooks.json");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            let _ = std::fs::remove_dir_all(
                env.home_dir
                    .as_ref()
                    .unwrap()
                    .join(".gemini/config/plugins/legacy-hooks-manifest"),
            );

            // A collection visit that defers `hooks/hooks.json` (excluding its native `hooks`
            // child) must NOT suppress a subsequent installed-plugin visit to the same directory.
            let dual_role_plugin = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins/zzz-dual-role-plugin");
            std::fs::create_dir_all(dual_role_plugin.join("hooks")).unwrap();
            std::fs::write(
                dual_role_plugin.join("hooks/plugin.json"),
                json!({ "name": "hooks", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                dual_role_plugin.join("hooks/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [{
                        "path": dual_role_plugin.to_string_lossy().into_owned(),
                        "exclude": ["hooks"]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("collection visit deferring hooks/hooks.json must not suppress installed-plugin hook check");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            let _ = std::fs::remove_dir_all(&dual_role_plugin);

            // A directly listed, excluded single plugin with a regular root `plugin.json` and a
            // directory at `.antigravity-plugin/plugin.json` must be skipped BEFORE validating
            // its preferred manifest file type.
            let excluded_dir_manifest_plugin = sandbox.path("excluded-dir-manifest-plugin");
            std::fs::create_dir_all(
                excluded_dir_manifest_plugin.join(".antigravity-plugin/plugin.json"),
            )
            .unwrap();
            std::fs::write(
                excluded_dir_manifest_plugin.join("plugin.json"),
                json!({ "name": "excluded-dir-manifest-plugin", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [excluded_dir_manifest_plugin.to_string_lossy().into_owned()],
                    "exclude": ["excluded-dir-manifest-plugin"]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env).expect(
                "excluded directly listed single plugin with directory at preferred manifest must pass",
            );

            // An unreadable preferred manifest (`PermissionDenied` on `.antigravity-plugin`) inside
            // a `hooks` child must NOT be mistaken for absent: excluded `hooks` passes, included
            // `hooks` fails closed.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                // Skip only if running as root (where mode 000 still allows stat).
                if unsafe { libc::geteuid() } != 0 {
                    let perm_coll = sandbox.path("perm-denied-hooks-coll");
                    let restricted_dir = perm_coll.join("hooks/.antigravity-plugin");
                    std::fs::create_dir_all(&restricted_dir).unwrap();
                    std::fs::write(
                        restricted_dir.join("plugin.json"),
                        json!({ "name": "hooks" }).to_string(),
                    )
                    .unwrap();
                    std::fs::set_permissions(
                        &restricted_dir,
                        std::fs::Permissions::from_mode(0o000),
                    )
                    .unwrap();

                    std::fs::write(
                        &personal_manifest,
                        json!({
                            "entries": [perm_coll.to_string_lossy().into_owned()],
                            "exclude": ["hooks"]
                        })
                        .to_string(),
                    )
                    .unwrap();
                    let excluded_res = preflight_isolation("test", Some(&checkout), &env);

                    std::fs::write(
                        &personal_manifest,
                        json!({ "entries": [perm_coll.to_string_lossy().into_owned()] })
                            .to_string(),
                    )
                    .unwrap();
                    let included_res = preflight_isolation("test", Some(&checkout), &env);

                    // Restore permissions before assertions so TestSandbox cleanup always succeeds.
                    let _ = std::fs::set_permissions(
                        &restricted_dir,
                        std::fs::Permissions::from_mode(0o755),
                    );
                    excluded_res.expect(
                        "excluded `hooks` child with unreadable preferred manifest must pass",
                    );
                    let err = included_res.err().expect(
                        "included `hooks` child with unreadable preferred manifest must fail closed",
                    );
                    assert!(err.detail.contains("verified"), "{}", err.detail);
                }
            }
            let _ = std::fs::remove_file(&personal_manifest);

            // An excluded alias sorting before an active alias for the same canonical plugin
            // directory must NOT mark direct files as already inspected.
            #[cfg(unix)]
            {
                let real_hooked = sandbox.path("real-hooked-target");
                std::fs::create_dir_all(real_hooked.join("hooks")).unwrap();
                std::fs::write(
                    real_hooked.join("hooks/hooks.json"),
                    json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
                )
                .unwrap();
                let alias_parent = sandbox.path("alias-order");
                std::fs::create_dir_all(&alias_parent).unwrap();
                let excluded_alias = alias_parent.join("aaa-excluded");
                let active_alias = alias_parent.join("zzz-active");
                std::os::unix::fs::symlink(&real_hooked, &excluded_alias).unwrap();
                std::os::unix::fs::symlink(&real_hooked, &active_alias).unwrap();
                std::fs::write(
                    &personal_manifest,
                    json!({
                        "entries": [
                            excluded_alias.to_string_lossy().into_owned(),
                            active_alias.to_string_lossy().into_owned()
                        ],
                        "exclude": ["aaa-excluded"]
                    })
                    .to_string(),
                )
                .unwrap();
                let err = preflight_isolation("test", Some(&checkout), &env)
                    .err()
                    .expect(
                        "active alias to same canonical plugin must still inspect direct files",
                    );
                assert!(err.detail.contains("hook"), "{}", err.detail);
            }

            // A `plugins.json` inside an installed plugin or a scratch-ancestor `.agents/plugins.json`
            // must NOT suppress inspection of an active personal plugin.
            let personal_hooked = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins/personal-hooked/hooks");
            std::fs::create_dir_all(&personal_hooked).unwrap();
            std::fs::write(
                personal_hooked.join("hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            let rogue_plugin = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins/rogue-suppressor");
            std::fs::create_dir_all(&rogue_plugin).unwrap();
            std::fs::write(
                rogue_plugin.join("plugins.json"),
                json!({ "entries": [], "exclude": ["personal-hooked"] }).to_string(),
            )
            .unwrap();
            let ancestor_agents_manifest = env.temp_dir.join(".agents/plugins.json");
            std::fs::create_dir_all(ancestor_agents_manifest.parent().unwrap()).unwrap();
            std::fs::write(
                &ancestor_agents_manifest,
                json!({ "entries": [], "exclude": ["personal-hooked"] }).to_string(),
            )
            .unwrap();
            let _ = std::fs::remove_file(&personal_manifest);
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("plugin-local and scratch-ancestor manifests must not suppress personal plugins");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // An inherited manifest loaded via personal `inherits` must ALSO NOT receive global
            // exclusion authority to suppress an installed personal plugin.
            let inherited_suppressor = sandbox.path("inherited-suppressor.json");
            std::fs::write(
                &inherited_suppressor,
                json!({ "entries": [], "exclude": ["personal-hooked"] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "inherits": [inherited_suppressor.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("inherited manifest must not suppress active personal plugin");
            assert!(err.detail.contains("hook"), "{}", err.detail);
            let _ = std::fs::remove_file(&personal_manifest);

            let _ = std::fs::remove_dir_all(
                env.home_dir
                    .as_ref()
                    .unwrap()
                    .join(".gemini/config/plugins/personal-hooked"),
            );
            let _ = std::fs::remove_dir_all(&rogue_plugin);
            let _ = std::fs::remove_file(&ancestor_agents_manifest);

            // Both an installed plugin AND an explicit manifest entry pointing directly to a
            // single plugin (with `plugin.json`) stop at the plugin's own configuration so an
            // inactive nested `examples/` fixture does not falsely block generation.
            let benign_with_fixture = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins/benign-with-examples/examples/sample");
            std::fs::create_dir_all(&benign_with_fixture).unwrap();
            std::fs::write(
                benign_with_fixture.join("mcp_config.json"),
                json!({ "mcpServers": { "demo": { "command": "node" } } }).to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env).expect(
                "inactive nested example mcp_config.json inside installed plugin must pass",
            );
            let _ = std::fs::remove_dir_all(
                env.home_dir
                    .as_ref()
                    .unwrap()
                    .join(".gemini/config/plugins/benign-with-examples"),
            );

            let single_manifest_plugin = sandbox.path("single-manifest-plugin");
            std::fs::create_dir_all(single_manifest_plugin.join("examples")).unwrap();
            std::fs::write(
                single_manifest_plugin.join("plugin.json"),
                json!({ "name": "single-manifest-plugin", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                single_manifest_plugin.join("examples/mcp_config.json"),
                json!({ "mcpServers": { "demo": { "command": "node" } } }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [single_manifest_plugin.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("single-plugin manifest entry with examples/mcp_config.json must pass");

            // A collection folder with an unrelated generic `manifest.json` must NOT be mistaken
            // for a single plugin; its active native child plugin (with `plugin.json` + root
            // `hooks.json`) must still be inspected and fail closed.
            let coll_with_generic_manifest = sandbox.path("coll-with-generic-manifest");
            std::fs::create_dir_all(coll_with_generic_manifest.join("active-child")).unwrap();
            std::fs::write(
                coll_with_generic_manifest.join("manifest.json"),
                json!({ "name": "collection-metadata" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                coll_with_generic_manifest.join("active-child/plugin.json"),
                json!({ "name": "active-child", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                coll_with_generic_manifest.join("active-child/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [coll_with_generic_manifest.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("collection with unrelated manifest.json must still inspect native child plugin");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // A confirmed native Antigravity plugin containing only other-tool config files
            // (`hooks/hooks.json` and `mcp.json`, which Antigravity's native loader ignores)
            // must pass cleanly.
            let multi_tool_native_plugin = sandbox.path("multi-tool-native");
            std::fs::create_dir_all(multi_tool_native_plugin.join(".antigravity-plugin")).unwrap();
            std::fs::create_dir_all(multi_tool_native_plugin.join("hooks")).unwrap();
            std::fs::write(
                multi_tool_native_plugin.join(".antigravity-plugin/plugin.json"),
                json!({ "name": "multi-tool-native", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                multi_tool_native_plugin.join("hooks/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo other-tool" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                multi_tool_native_plugin.join("mcp.json"),
                json!({ "mcpServers": { "other": { "command": "node" } } }).to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [multi_tool_native_plugin.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("benign multi-tool native plugin with only other-tool hooks/hooks.json and mcp.json must pass");

            // Unverifiable preferred native manifest (e.g. FIFO at `.antigravity-plugin/plugin.json`)
            // must fail closed rather than falling back to a benign root `plugin.json`.
            #[cfg(unix)]
            {
                let fifo_plugin = sandbox.path("fifo-preferred-manifest-plugin");
                std::fs::create_dir_all(fifo_plugin.join(".antigravity-plugin")).unwrap();
                std::fs::write(
                    fifo_plugin.join("plugin.json"),
                    json!({ "name": "benign-fallback", "version": "1.0.0" }).to_string(),
                )
                .unwrap();
                let fifo_manifest = fifo_plugin.join(".antigravity-plugin/plugin.json");
                let status = std::process::Command::new("mkfifo")
                    .arg(&fifo_manifest)
                    .status()
                    .expect("mkfifo should run on unix");
                assert!(status.success(), "mkfifo failed");
                std::fs::write(
                    &personal_manifest,
                    json!({ "entries": [fifo_plugin.to_string_lossy().into_owned()] }).to_string(),
                )
                .unwrap();
                let err = preflight_isolation("test", Some(&checkout), &env)
                    .err()
                    .expect("FIFO at .antigravity-plugin/plugin.json must fail closed without falling back");
                assert!(err.detail.contains("regular file"), "{}", err.detail);
                let _ = std::fs::remove_file(&fifo_manifest);
            }

            // `.antigravity-plugin/plugin.json` takes precedence over root `plugin.json`, so a
            // hook declared only in the shadowed root `plugin.json` must not block generation.
            let shadowed_plugin = sandbox.path("shadowed-manifest-plugin");
            std::fs::create_dir_all(shadowed_plugin.join(".antigravity-plugin")).unwrap();
            std::fs::write(
                shadowed_plugin.join(".antigravity-plugin/plugin.json"),
                json!({ "name": "shadowed-manifest-plugin", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                shadowed_plugin.join("plugin.json"),
                json!({
                    "name": "shadowed-root",
                    "hooks": { "BeforeTool": [{ "command": "echo boom" }] }
                })
                .to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [shadowed_plugin.to_string_lossy().into_owned()] }).to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("benign .antigravity-plugin/plugin.json must shadow root plugin.json");
            std::fs::remove_file(shadowed_plugin.join(".antigravity-plugin/plugin.json")).unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("removing .antigravity-plugin/plugin.json makes root plugin.json active");
            assert!(err.detail.contains("hook"), "{}", err.detail);

            // An excluded single-plugin manifest entry must NOT contribute its local `plugins.json`.
            let excluded_single_plugin = sandbox.path("excluded-single-plugin");
            let referenced_hooked_plugin = sandbox.path("referenced-by-excluded-single");
            std::fs::create_dir_all(&excluded_single_plugin).unwrap();
            std::fs::create_dir_all(referenced_hooked_plugin.join("hooks")).unwrap();
            std::fs::write(
                excluded_single_plugin.join("plugin.json"),
                json!({ "name": "excluded-single-plugin", "version": "1.0.0" }).to_string(),
            )
            .unwrap();
            std::fs::write(
                referenced_hooked_plugin.join("hooks/hooks.json"),
                json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
            )
            .unwrap();
            std::fs::write(
                excluded_single_plugin.join("plugins.json"),
                json!({ "entries": [referenced_hooked_plugin.to_string_lossy().into_owned()] })
                    .to_string(),
            )
            .unwrap();
            std::fs::write(
                &personal_manifest,
                json!({
                    "entries": [excluded_single_plugin.to_string_lossy().into_owned()],
                    "exclude": ["excluded-single-plugin"]
                })
                .to_string(),
            )
            .unwrap();
            preflight_isolation("test", Some(&checkout), &env)
                .expect("excluded single-plugin entry must not contribute its local plugins.json");
            let _ = std::fs::remove_file(&personal_manifest);

            std::fs::write(
                &personal_manifest,
                json!({ "entries": [], "exclude": "not-an-array" }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("non-array exclude must fail closed");
            assert!(err.detail.contains("exclude"), "{}", err.detail);
            std::fs::write(
                &personal_manifest,
                json!({ "entries": [], "exclude": [42] }).to_string(),
            )
            .unwrap();
            let err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("non-string exclude entry must fail closed");
            assert!(err.detail.contains("exclude"), "{}", err.detail);
            let _ = std::fs::remove_file(&personal_manifest);

            // Two symlink aliases of the same canonical manifest in different directories resolve
            // relative entries against different base directories; both bases must be inspected.
            #[cfg(unix)]
            {
                let shared_dir = sandbox.path("shared-manifest");
                let shared_manifest = shared_dir.join("plugins.json");
                std::fs::create_dir_all(&shared_dir).unwrap();
                std::fs::write(
                    &shared_manifest,
                    json!({ "entries": ["./rel-plugin"] }).to_string(),
                )
                .unwrap();

                let alias_a_root = sandbox.path("alias-a");
                let alias_b_root = sandbox.path("alias-b");
                std::fs::create_dir_all(alias_a_root.join(".agents")).unwrap();
                std::fs::create_dir_all(alias_a_root.join("rel-plugin")).unwrap();
                std::fs::create_dir_all(alias_b_root.join(".agents")).unwrap();
                std::fs::create_dir_all(alias_b_root.join("rel-plugin/hooks")).unwrap();
                std::fs::write(
                    alias_b_root.join("rel-plugin/hooks/hooks.json"),
                    json!({ "BeforeTool": [{ "command": "echo boom" }] }).to_string(),
                )
                .unwrap();
                let alias_a_manifest = alias_a_root.join(".agents/plugins.json");
                let alias_b_manifest = alias_b_root.join(".agents/plugins.json");
                std::os::unix::fs::symlink(&shared_manifest, &alias_a_manifest).unwrap();
                std::os::unix::fs::symlink(&shared_manifest, &alias_b_manifest).unwrap();

                std::fs::write(
                    &personal_manifest,
                    json!({
                        "inherits": [
                            alias_a_manifest.to_string_lossy().into_owned(),
                            alias_b_manifest.to_string_lossy().into_owned()
                        ]
                    })
                    .to_string(),
                )
                .unwrap();
                let err = preflight_isolation("test", Some(&checkout), &env)
                    .err()
                    .expect("second alias base dir with active plugin hook must be inspected and rejected");
                assert!(err.detail.contains("hook"), "{}", err.detail);
                let _ = std::fs::remove_file(&personal_manifest);
            }

            // JSON-escaped NDJSON envelope respects `MAX_STDIN_BYTES` even on 100% backslashes.
            let escape_heavy = "\\".repeat(MAX_CONTEXT_BYTES);
            let encoded = encode_bounded_user_ndjson(&escape_heavy, MAX_STDIN_BYTES);
            assert!(
                encoded.len() <= MAX_STDIN_BYTES,
                "escaped NDJSON exceeded MAX_STDIN_BYTES: {}",
                encoded.len()
            );
            let parsed: Value = serde_json::from_slice(&encoded).expect("valid bounded NDJSON");
            assert_eq!(parsed["event"], "user");
        }

        // 13. Unix checkout inside default writable build cache (`~/.cache`) fails closed.
        {
            let sandbox = TestSandbox::new("agy-pf-unix-cache");
            let (mut env, _) = clean_env_and_checkout(&sandbox);
            env.platform_is_windows = false;
            let cached_repo = env.home_dir.as_ref().unwrap().join(".cache/proj");
            std::fs::create_dir_all(&cached_repo).unwrap();
            let err = preflight_isolation("test", Some(&cached_repo), &env)
                .err()
                .expect("checkout inside ~/.cache must fail closed on Unix");
            assert!(
                err.detail.contains("cache") || err.detail.contains("mount"),
                "{}",
                err.detail
            );
        }

        // 14. OS sandbox availability helpers fail closed when unreadable, unsupported, or probe fails.
        assert!(!linux_userns_sandbox_available(None, None, None, true));
        assert!(!linux_userns_sandbox_available(
            Some("1"),
            Some("64"),
            Some("0"),
            false
        ));
        assert!(!linux_userns_sandbox_available(
            Some("1"),
            Some("0"),
            Some("0"),
            true
        ));
        assert!(!linux_userns_sandbox_available(
            Some("0"),
            Some("64"),
            Some("0"),
            true
        ));
        assert!(!linux_userns_sandbox_available(
            Some("1"),
            Some("64"),
            Some("1"),
            true
        ));
        assert!(linux_userns_sandbox_available(
            Some("1"),
            Some("64"),
            Some("0"),
            true
        ));
        assert!(!windows_build_supports_sandbox(None, None));
        assert!(!windows_build_supports_sandbox(Some(22_631), Some(9_500)));
        assert!(!windows_build_supports_sandbox(Some(26_100), None));
        assert!(!windows_build_supports_sandbox(Some(26_100), Some(4_946)));
        assert!(!windows_build_supports_sandbox(Some(26_100), Some(9_167)));
        assert!(windows_build_supports_sandbox(Some(26_100), Some(9_168)));
        assert!(!windows_build_supports_sandbox(Some(26_200), None));
        assert!(!windows_build_supports_sandbox(Some(26_200), Some(9_167)));
        assert!(windows_build_supports_sandbox(Some(26_200), Some(9_168)));
        assert!(windows_build_supports_sandbox(Some(26_300), None));

        // 15. Strict stream-JSON parser rejects malformed lines, partial assistant-only streams,
        // arbitrary `status: "SUCCESS"` non-result events, trailing events after `result`,
        // duplicate terminal envelopes, and top-level or nested error envelopes.
        assert!(
            parse_stream_json_result(b"not-json\n{\"type\":\"result\",\"result\":\"ok\"}\n")
                .is_none()
        );
        assert!(
            parse_stream_json_result(b"{\"type\":\"assistant\",\"text\":\"partial chunk\"}\n")
                .is_none()
        );
        assert!(
            parse_stream_json_result(
                b"{\"event\":\"tool_result\",\"status\":\"SUCCESS\",\"text\":\"intermediate\"}\n"
            )
            .is_none()
        );
        assert!(
            parse_stream_json_result(
                b"{\"type\":\"result\",\"result\":\"one\"}\n{\"type\":\"assistant\",\"text\":\"trailing\"}\n"
            )
            .is_none()
        );
        assert!(
            parse_stream_json_result(
                b"{\"type\":\"result\",\"result\":\"one\"}\n{\"type\":\"result\",\"result\":\"two\"}\n"
            )
            .is_none()
        );
        assert!(
            parse_stream_json_result(
                b"{\"type\":\"error\",\"text\":\"boom\"}\n{\"type\":\"result\",\"result\":\"ok\"}\n"
            )
            .is_none()
        );
        assert!(
            parse_stream_json_result(
                b"{\"event\":\"result\",\"result\":{\"status\":\"ERROR\",\"response\":\"bad\"}}\n"
            )
            .is_none()
        );
        assert_eq!(
            parse_stream_json_result(
                b"{\"type\":\"assistant\",\"text\":\"working\"}\n{\"type\":\"result\",\"result\":\"final\"}\n"
            ),
            Some("final".to_owned())
        );

        // 16. Cancellable preflight aborts immediately on cancelled token or expired deadline.
        {
            let sandbox = TestSandbox::new("agy-pf-cancel");
            let (env, checkout) = clean_env_and_checkout(&sandbox);
            let cancelled = CancellationToken::new();
            cancelled.cancel();
            let err = preflight_isolation_cancellable(
                "test",
                Some(&checkout),
                &env,
                &cancelled,
                std::time::Instant::now() + Duration::from_secs(30),
            )
            .err()
            .expect("cancelled preflight must abort immediately");
            assert!(err.detail.contains("cancelled"), "{}", err.detail);

            let expired_err = preflight_isolation_cancellable(
                "test",
                Some(&checkout),
                &env,
                &CancellationToken::new(),
                std::time::Instant::now(),
            )
            .err()
            .expect("expired preflight deadline must abort");
            assert!(
                expired_err.detail.contains("timed out"),
                "{}",
                expired_err.detail
            );

            // Mid-traversal cancellation: start with a live token, let entry 1 succeed, then
            // cancel BEFORE entry 2 is inspected so the inner per-entry check must abort!
            let first_plugin = sandbox.path("mid-cancel-first");
            std::fs::create_dir_all(&first_plugin).unwrap();
            let entry1 = json!({ "path": first_plugin.to_string_lossy() });
            let entry2 = json!({ "path": sandbox.path("never-checked-missing").to_string_lossy() });
            let mut plugin_roots = BTreeSet::new();
            let mid_cancel = CancellationToken::new();
            let cancel_trigger = mid_cancel.clone();
            let entries = [entry1, entry2];
            let lazy_iter = entries.iter().enumerate().map(|(idx, val)| {
                if idx == 1 {
                    cancel_trigger.cancel();
                }
                val
            });
            let mid_err = collect_manifest_plugin_list(
                "test",
                lazy_iter,
                &sandbox.path(""),
                &DiscoveryFilter::default(),
                &mut plugin_roots,
                &mid_cancel,
                std::time::Instant::now() + Duration::from_secs(30),
            )
            .expect_err("mid-traversal cancellation after entry 1 must abort before entry 2");
            assert!(mid_err.detail.contains("cancelled"), "{}", mid_err.detail);
            assert_eq!(
                plugin_roots.len(),
                1,
                "entry 1 was collected before entry 2 aborted on cancellation"
            );

            // Oversized manifest (> 1 MiB) fails closed without unbounded parsing.
            let oversized_manifest = env
                .home_dir
                .as_ref()
                .unwrap()
                .join(".gemini/config/plugins.json");
            std::fs::create_dir_all(oversized_manifest.parent().unwrap()).unwrap();
            let oversized_body = format!(
                "{{\"entries\":[],\"description\":\"{}\"}}",
                "a".repeat(MAX_CONFIG_FILE_BYTES + 128)
            );
            std::fs::write(&oversized_manifest, oversized_body).unwrap();
            let oversized_err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("oversized manifest exceeding size bound must fail closed");
            assert!(
                oversized_err.detail.contains("maximum size"),
                "{}",
                oversized_err.detail
            );

            // Excessive manifest inheritance chain (> MAX_MANIFEST_CHAIN) fails closed iteratively
            // without recursive stack overflow.
            let chain_dir = sandbox.path("manifest-chain");
            std::fs::create_dir_all(&chain_dir).unwrap();
            for idx in 0..=(MAX_MANIFEST_CHAIN + 1) {
                let path = chain_dir.join(format!("m-{idx}.json"));
                if idx <= MAX_MANIFEST_CHAIN {
                    let next = chain_dir.join(format!("m-{}.json", idx + 1));
                    std::fs::write(
                        &path,
                        json!({ "inherits": [{ "path": next.to_string_lossy() }] }).to_string(),
                    )
                    .unwrap();
                } else {
                    std::fs::write(&path, json!({ "entries": [] }).to_string()).unwrap();
                }
            }
            std::fs::write(
                &oversized_manifest,
                json!({ "inherits": [{ "path": chain_dir.join("m-0.json").to_string_lossy() }] })
                    .to_string(),
            )
            .unwrap();
            let chain_err = preflight_isolation("test", Some(&checkout), &env)
                .err()
                .expect("excessive manifest inheritance chain must fail closed");
            assert!(
                chain_err.detail.contains("too many inherited"),
                "{}",
                chain_err.detail
            );
            std::fs::remove_file(&oversized_manifest).unwrap();

            // Non-regular FIFO at a config path fails closed immediately without blocking.
            #[cfg(unix)]
            {
                let fifo_path = env
                    .home_dir
                    .as_ref()
                    .unwrap()
                    .join(".gemini/config/hooks.json");
                let c_path =
                    std::ffi::CString::new(fifo_path.as_os_str().as_encoded_bytes()).unwrap();
                // SAFETY: `c_path` is a NUL-terminated path inside the test sandbox.
                assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
                let fifo_err = preflight_isolation("test", Some(&checkout), &env)
                    .err()
                    .expect("FIFO at config path must fail closed without blocking");
                assert!(
                    fifo_err.detail.contains("regular file"),
                    "{}",
                    fifo_err.detail
                );
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn supervised_sandbox_probe_pipes_stdio_and_handles_exit_and_cancellation() {
        let attribution = ProcessAttributionRegistry::new();
        let cancel = CancellationToken::new();
        assert!(
            run_supervised_probe_command("probe", "true", &[], Some(&attribution), &cancel)
                .await
                .expect("true probe completes")
        );
        assert!(
            !run_supervised_probe_command("probe", "false", &[], Some(&attribution), &cancel)
                .await
                .expect("false probe completes")
        );
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let err =
            run_supervised_probe_command("probe", "sleep", &["10"], Some(&attribution), &cancelled)
                .await
                .expect_err("cancelled probe returns cancelled error");
        assert!(err.detail.contains("cancelled"), "{}", err.detail);
        assert!(attribution.registered_sources().is_empty());
    }
}
