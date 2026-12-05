use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::{fs, io::AsyncWriteExt, sync::Mutex};
use uuid::Uuid;

/// The one source both settings readers fill missing built-in provider fields from.
pub(crate) fn built_in_provider_defaults() -> Value {
    serde_json::json!({
        "codex": { "enabled": true, "binaryPath": "codex", "homePath": "", "shadowHomePath": "", "customModels": [] },
        "claudeAgent": { "enabled": true, "binaryPath": "claude", "homePath": "", "customModels": [], "launchArgs": "" },
        "cursor": { "enabled": true, "binaryPath": "cursor-agent", "apiEndpoint": "", "customModels": [] },
        "grok": { "enabled": false, "binaryPath": "grok", "customModels": [] },
        "opencode": { "enabled": true, "binaryPath": "opencode", "serverUrl": "", "serverPassword": "", "customModels": [] },
        "antigravity": { "enabled": true, "binaryPath": "agy", "customModels": [] },
    })
}

/// Whether provider instance `instance_id` is on, read from a settings document: the instance's
/// own `enabled`, else its driver's legacy `providers.<driver>.enabled`. For Antigravity (on by
/// default) that falls back to its built-in default, a missing instance being off, and it is the
/// one rule for the inventory, usage, chat and terminal launches. Every other driver keeps the
/// inventory's earlier reading (on when neither says), and its typed decode is left as it was.
pub(crate) fn provider_instance_enabled(document: &Value, instance_id: &str) -> bool {
    let instance = document
        .get("providerInstances")
        .and_then(|instances| instances.get(instance_id));
    let driver = instance
        .and_then(|instance| instance.get("driver"))
        .and_then(Value::as_str)
        .unwrap_or(instance_id);
    instance
        .and_then(|instance| instance.get("enabled"))
        .and_then(Value::as_bool)
        .or_else(|| {
            document
                .get("providers")
                .and_then(|providers| providers.get(driver))
                .and_then(|legacy| legacy.get("enabled"))
                .and_then(Value::as_bool)
        })
        .or_else(|| {
            if driver == "antigravity" {
                built_in_provider_defaults()[driver]["enabled"].as_bool()
            } else {
                Some(true)
            }
        })
        .unwrap_or(instance.is_some())
}

/// Writes the resolved `enabled` into every Antigravity instance that omits it, before the typed
/// decode; other drivers' instances decode as before.
fn resolve_instance_enabled(settings: &mut Value) {
    let resolved = settings
        .get("providerInstances")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|instances| instances.iter())
        .filter(|(_, instance)| {
            instance.get("enabled").is_none() && instance["driver"] == "antigravity"
        })
        .map(|(id, _)| (id.clone(), provider_instance_enabled(settings, id)))
        .collect::<Vec<_>>();
    for (id, enabled) in resolved {
        if let Some(Value::Object(instance)) = settings
            .get_mut("providerInstances")
            .and_then(|instances| instances.get_mut(&id))
        {
            instance.insert("enabled".to_owned(), Value::Bool(enabled));
        }
    }
}

/// Recursively fills missing keys in `target` from `defaults` without overwriting existing values.
pub(crate) fn merge_missing(target: &mut Value, defaults: &Value) {
    if let (Some(target), Some(defaults)) = (target.as_object_mut(), defaults.as_object()) {
        for (key, default) in defaults {
            match target.get_mut(key) {
                Some(value) if value.is_object() && default.is_object() => {
                    merge_missing(value, default)
                }
                Some(_) => {}
                None => {
                    target.insert(key.clone(), default.clone());
                }
            }
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBinarySettingsState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub binary_path: String,
    #[serde(default)]
    pub server_url: String,
    #[serde(default)]
    pub server_password: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProvidersState {
    pub codex: ProviderBinarySettingsState,
    pub claude_agent: ProviderBinarySettingsState,
    pub cursor: ProviderBinarySettingsState,
    pub grok: ProviderBinarySettingsState,
    pub opencode: ProviderBinarySettingsState,
    pub antigravity: ProviderBinarySettingsState,
}

impl ProvidersState {
    fn with_defaults() -> Self {
        let mut defaults = built_in_provider_defaults();
        // Decode entries separately: ProvidersState's container-level serde
        // default would recurse back here even for a complete document.
        let mut provider = |driver: &str| {
            serde_json::from_value(defaults[driver].take())
                .expect("built-in provider defaults must decode")
        };
        Self {
            codex: provider("codex"),
            claude_agent: provider("claudeAgent"),
            cursor: provider("cursor"),
            grok: provider("grok"),
            opencode: provider("opencode"),
            antigravity: provider("antigravity"),
        }
    }
}

impl Default for ProvidersState {
    fn default() -> Self {
        Self::with_defaults()
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEnvironmentVariableState {
    pub name: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub value_redacted: bool,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstanceState {
    pub driver: String,
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub environment: Vec<ProviderEnvironmentVariableState>,
    #[serde(default)]
    pub config: Value,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ProviderOptionSelectionValueState {
    String(String),
    Boolean(bool),
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionSelectionState {
    pub id: String,
    pub value: ProviderOptionSelectionValueState,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSessionDefaultState {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<ProviderOptionSelectionState>>,
}

const fn enabled_by_default() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderUsageAccess {
    #[default]
    Ask,
    Allow,
    Deny,
}

impl ProviderUsageAccess {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Allow => "allow",
            Self::Deny => "deny",
        }
    }

    #[must_use]
    pub fn parse_lossy(value: &Value) -> Self {
        match value.as_str() {
            Some("allow") => Self::Allow,
            Some("deny") => Self::Deny,
            _ => Self::Ask,
        }
    }
}

fn deserialize_usage_access_or_ask<'de, D>(deserializer: D) -> Result<ProviderUsageAccess, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(ProviderUsageAccess::parse_lossy(&value))
}

fn deserialize_usage_access_settings_or_default<'de, D>(
    deserializer: D,
) -> Result<UsageAccessSettings, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    let Some(object) = value.as_object() else {
        return Ok(UsageAccessSettings::default());
    };
    Ok(UsageAccessSettings {
        claude: object
            .get("claude")
            .map(ProviderUsageAccess::parse_lossy)
            .unwrap_or_default(),
        codex: object
            .get("codex")
            .map(ProviderUsageAccess::parse_lossy)
            .unwrap_or_default(),
        antigravity: object
            .get("antigravity")
            .map(ProviderUsageAccess::parse_lossy)
            .unwrap_or_default(),
    })
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UsageAccessSettings {
    #[serde(deserialize_with = "deserialize_usage_access_or_ask")]
    pub claude: ProviderUsageAccess,
    #[serde(deserialize_with = "deserialize_usage_access_or_ask")]
    pub codex: ProviderUsageAccess,
    #[serde(deserialize_with = "deserialize_usage_access_or_ask")]
    pub antigravity: ProviderUsageAccess,
}

impl UsageAccessSettings {
    #[must_use]
    pub const fn all_allowed() -> Self {
        Self {
            claude: ProviderUsageAccess::Allow,
            codex: ProviderUsageAccess::Allow,
            antigravity: ProviderUsageAccess::Allow,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct UsageAccessPatch {
    pub claude: Option<ProviderUsageAccess>,
    pub codex: Option<ProviderUsageAccess>,
    pub antigravity: Option<ProviderUsageAccess>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProviderSettingsState {
    #[serde(default = "enabled_by_default")]
    pub enable_chat_agent_activity: bool,
    #[serde(default)]
    pub enable_terminal_agent_activity: bool,
    #[serde(default = "default_git_fetch_interval")]
    pub automatic_git_fetch_interval: u64,
    #[serde(default)]
    pub add_project_base_directory: String,
    #[serde(default)]
    pub worktree_base_directory: String,
    #[serde(default)]
    pub providers: ProvidersState,
    #[serde(default)]
    pub provider_instances: BTreeMap<String, ProviderInstanceState>,
    #[serde(default)]
    pub provider_session_defaults: BTreeMap<String, ProviderSessionDefaultState>,
    #[serde(
        default,
        deserialize_with = "deserialize_usage_access_settings_or_default"
    )]
    pub usage_access: UsageAccessSettings,
}

impl Default for ProviderSettingsState {
    fn default() -> Self {
        Self {
            enable_chat_agent_activity: true,
            enable_terminal_agent_activity: false,
            automatic_git_fetch_interval: default_git_fetch_interval(),
            add_project_base_directory: String::new(),
            worktree_base_directory: String::new(),
            providers: ProvidersState::default(),
            provider_instances: BTreeMap::new(),
            provider_session_defaults: BTreeMap::new(),
            usage_access: UsageAccessSettings::default(),
        }
    }
}

const fn default_git_fetch_interval() -> u64 {
    180_000
}

#[derive(Clone, Debug, Default)]
pub struct ProviderSettingsPatch {
    pub enabled: Option<bool>,
    pub binary_path: Option<String>,
    pub server_url: Option<String>,
    pub server_password: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ProvidersPatch {
    pub codex: Option<ProviderSettingsPatch>,
    pub claude_agent: Option<ProviderSettingsPatch>,
    pub cursor: Option<ProviderSettingsPatch>,
    pub grok: Option<ProviderSettingsPatch>,
    pub opencode: Option<ProviderSettingsPatch>,
    pub antigravity: Option<ProviderSettingsPatch>,
}

#[derive(Clone, Debug, Default)]
pub struct ProviderEnvironmentVariableInput {
    pub name: String,
    pub value: String,
    pub sensitive: bool,
    pub value_redacted: bool,
}

#[derive(Clone, Debug, Default)]
pub struct ProviderInstanceInput {
    pub driver: String,
    pub enabled: bool,
    pub display_name: Option<String>,
    pub environment: Vec<ProviderEnvironmentVariableInput>,
    pub config: Value,
}

#[derive(Clone, Debug, Default)]
pub struct ServerSettingsPatch {
    pub enable_chat_agent_activity: Option<bool>,
    pub enable_terminal_agent_activity: Option<bool>,
    pub automatic_git_fetch_interval_ms: Option<u64>,
    pub add_project_base_directory: Option<String>,
    pub worktree_base_directory: Option<String>,
    pub providers: Option<ProvidersPatch>,
    pub provider_instances: Option<BTreeMap<String, ProviderInstanceInput>>,
    pub provider_session_defaults: Option<BTreeMap<String, ProviderSessionDefaultState>>,
    pub usage_access: Option<UsageAccessPatch>,
}

#[derive(Debug, Error)]
pub enum ServerSettingsReadError {
    #[error("failed to read settings from {path}")]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to decode settings from {path}")]
    Decode {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("failed to persist settings to {path}")]
    Persist {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error(
        "missing secret for provider instance {instance_id} and environment variable {environment_variable}"
    )]
    MissingSecret {
        instance_id: String,
        environment_variable: String,
        path: PathBuf,
    },
}

#[derive(Clone)]
pub struct ProviderSettingsStore {
    root: PathBuf,
    lock: ArcMutex,
}

type ArcMutex = std::sync::Arc<Mutex<()>>;

impl ProviderSettingsStore {
    #[must_use]
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            root: root.as_ref().to_path_buf(),
            lock: std::sync::Arc::new(Mutex::new(())),
        }
    }

    pub async fn get(&self) -> Result<ProviderSettingsState, ServerSettingsReadError> {
        let _guard = self.lock.lock().await;
        let persisted = self.read_persisted().await?;
        self.materialize_secrets(persisted).await
    }

    pub async fn update(
        &self,
        patch: ServerSettingsPatch,
    ) -> Result<ProviderSettingsState, ServerSettingsReadError> {
        let _guard = self.lock.lock().await;
        let current = self.read_persisted().await?;
        let next = apply_patch(current, patch);
        let materialized = self.materialize_and_persist(next).await?;
        Ok(materialized)
    }

    fn settings_path(&self) -> PathBuf {
        self.root.join("settings.json")
    }

    fn secrets_dir(&self) -> PathBuf {
        self.root.join("secrets")
    }

    /// The settings document as persisted, read without its secrets: a sensitive environment
    /// value stays redacted. It also keeps the fields the typed state leaves out, such as a
    /// provider's custom models. A missing file reads as an empty document.
    pub(crate) async fn get_document(&self) -> Result<Value, ServerSettingsReadError> {
        let _guard = self.lock.lock().await;
        let Some(bytes) = self.read_bytes().await? else {
            return Ok(Value::Object(serde_json::Map::new()));
        };
        serde_json::from_slice(&bytes).map_err(|source| ServerSettingsReadError::Decode {
            path: self.settings_path(),
            source,
        })
    }

    /// The settings file's bytes, or `None` when it does not exist.
    async fn read_bytes(&self) -> Result<Option<Vec<u8>>, ServerSettingsReadError> {
        let path = self.settings_path();
        match fs::read(&path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(source) if source.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(ServerSettingsReadError::Read { path, source }),
        }
    }

    async fn read_persisted(&self) -> Result<ProviderSettingsState, ServerSettingsReadError> {
        let path = self.settings_path();
        let Some(bytes) = self.read_bytes().await? else {
            return Ok(ProviderSettingsState::default());
        };
        let mut settings =
            serde_json::from_slice(&bytes).map_err(|source| ServerSettingsReadError::Decode {
                path: path.clone(),
                source,
            })?;
        normalize_agent_activity_settings(&mut settings);
        resolve_instance_enabled(&mut settings);
        if let Some(providers) = settings.get_mut("providers") {
            merge_missing(providers, &built_in_provider_defaults());
        }
        serde_json::from_value(settings)
            .map_err(|source| ServerSettingsReadError::Decode { path, source })
    }

    async fn materialize_and_persist(
        &self,
        mut settings: ProviderSettingsState,
    ) -> Result<ProviderSettingsState, ServerSettingsReadError> {
        fs::create_dir_all(self.secrets_dir())
            .await
            .map_err(|source| ServerSettingsReadError::Persist {
                path: self.secrets_dir(),
                source,
            })?;

        let mut persisted = settings.clone();
        for (instance_id, instance) in &mut settings.provider_instances {
            let Some(persisted_instance) = persisted.provider_instances.get_mut(instance_id) else {
                continue;
            };
            for (index, variable) in instance.environment.iter_mut().enumerate() {
                let persisted_variable = &mut persisted_instance.environment[index];
                if !variable.sensitive {
                    persisted_variable.value_redacted = false;
                    variable.value_redacted = false;
                    continue;
                }
                if !variable.value.is_empty() {
                    let secret_path = self.secret_path(instance_id, &variable.name);
                    write_bytes_atomically(&secret_path, variable.value.as_bytes())
                        .await
                        .map_err(|source| ServerSettingsReadError::Persist {
                            path: secret_path.clone(),
                            source,
                        })?;
                    persisted_variable.value.clear();
                    persisted_variable.value_redacted = true;
                    variable.value_redacted = false;
                    continue;
                }
                if variable.value_redacted {
                    let secret_path = self.secret_path(instance_id, &variable.name);
                    let secret = fs::read_to_string(&secret_path).await.map_err(|source| {
                        match source.kind() {
                            std::io::ErrorKind::NotFound => {
                                ServerSettingsReadError::MissingSecret {
                                    instance_id: instance_id.clone(),
                                    environment_variable: variable.name.clone(),
                                    path: secret_path.clone(),
                                }
                            }
                            _ => ServerSettingsReadError::Read {
                                path: secret_path.clone(),
                                source,
                            },
                        }
                    })?;
                    variable.value = secret;
                    variable.value_redacted = false;
                    persisted_variable.value.clear();
                    persisted_variable.value_redacted = true;
                }
            }
        }

        let persisted_value =
            serde_json::to_value(&persisted).map_err(|source| ServerSettingsReadError::Decode {
                path: self.settings_path(),
                source,
            })?;
        let defaults =
            serde_json::to_value(ProviderSettingsState::default()).map_err(|source| {
                ServerSettingsReadError::Decode {
                    path: self.settings_path(),
                    source,
                }
            })?;
        let stripped = strip_defaults(&persisted_value, &defaults)
            .unwrap_or(Value::Object(Default::default()));
        write_json_atomically(&self.settings_path(), &stripped).await?;
        Ok(settings)
    }

    async fn materialize_secrets(
        &self,
        mut settings: ProviderSettingsState,
    ) -> Result<ProviderSettingsState, ServerSettingsReadError> {
        for (instance_id, instance) in &mut settings.provider_instances {
            for variable in &mut instance.environment {
                if variable.sensitive && variable.value_redacted {
                    let secret_path = self.secret_path(instance_id, &variable.name);
                    variable.value = fs::read_to_string(&secret_path).await.map_err(|source| {
                        match source.kind() {
                            std::io::ErrorKind::NotFound => {
                                ServerSettingsReadError::MissingSecret {
                                    instance_id: instance_id.clone(),
                                    environment_variable: variable.name.clone(),
                                    path: secret_path.clone(),
                                }
                            }
                            _ => ServerSettingsReadError::Read {
                                path: secret_path.clone(),
                                source,
                            },
                        }
                    })?;
                    variable.value_redacted = false;
                }
            }
        }
        Ok(settings)
    }

    /// The stored value of instance `instance_id`'s sensitive variable `name`.
    pub(crate) async fn stored_secret(
        &self,
        instance_id: &str,
        name: &str,
    ) -> std::io::Result<String> {
        fs::read_to_string(self.secret_path(instance_id, name)).await
    }

    fn secret_path(&self, instance_id: &str, name: &str) -> PathBuf {
        self.secrets_dir().join(format!(
            "provider-env-{}-{}",
            URL_SAFE_NO_PAD.encode(instance_id),
            URL_SAFE_NO_PAD.encode(name)
        ))
    }
}

fn apply_patch(
    mut current: ProviderSettingsState,
    patch: ServerSettingsPatch,
) -> ProviderSettingsState {
    if let Some(value) = patch.enable_chat_agent_activity {
        current.enable_chat_agent_activity = value;
    }
    if let Some(value) = patch.enable_terminal_agent_activity {
        current.enable_terminal_agent_activity = value;
    }
    if let Some(value) = patch.automatic_git_fetch_interval_ms {
        current.automatic_git_fetch_interval = value;
    }
    if let Some(value) = patch.add_project_base_directory {
        current.add_project_base_directory = value.trim().to_owned();
    }
    if let Some(value) = patch.worktree_base_directory {
        current.worktree_base_directory = value.trim().to_owned();
    }
    if let Some(providers) = patch.providers {
        apply_provider_patch(&mut current.providers.codex, providers.codex, "codex");
        apply_provider_patch(
            &mut current.providers.claude_agent,
            providers.claude_agent,
            "claude",
        );
        apply_provider_patch(
            &mut current.providers.cursor,
            providers.cursor,
            "cursor-agent",
        );
        apply_provider_patch(&mut current.providers.grok, providers.grok, "grok");
        apply_provider_patch(
            &mut current.providers.opencode,
            providers.opencode,
            "opencode",
        );
        apply_provider_patch(
            &mut current.providers.antigravity,
            providers.antigravity,
            "agy",
        );
    }
    if let Some(instances) = patch.provider_instances {
        current.provider_instances = instances
            .into_iter()
            .map(|(instance_id, instance)| {
                (
                    instance_id,
                    ProviderInstanceState {
                        driver: instance.driver,
                        enabled: instance.enabled,
                        display_name: instance.display_name,
                        environment: instance
                            .environment
                            .into_iter()
                            .map(|variable| ProviderEnvironmentVariableState {
                                name: variable.name,
                                value: variable.value,
                                sensitive: variable.sensitive,
                                value_redacted: variable.value_redacted,
                            })
                            .collect(),
                        config: instance.config,
                    },
                )
            })
            .collect();
    }
    if let Some(defaults) = patch.provider_session_defaults {
        current.provider_session_defaults = defaults;
    }
    if let Some(usage_access) = patch.usage_access {
        if let Some(claude) = usage_access.claude {
            current.usage_access.claude = claude;
        }
        if let Some(codex) = usage_access.codex {
            current.usage_access.codex = codex;
        }
        if let Some(antigravity) = usage_access.antigravity {
            current.usage_access.antigravity = antigravity;
        }
    }
    current
}

pub(crate) fn normalize_agent_activity_settings(settings: &mut Value) {
    let Some(object) = settings.as_object_mut() else {
        return;
    };
    let legacy = object.remove("enableAgentActivity");
    if !object.contains_key("enableChatAgentActivity") {
        object.insert(
            "enableChatAgentActivity".to_owned(),
            legacy.unwrap_or(Value::Bool(true)),
        );
    }
    object
        .entry("enableTerminalAgentActivity")
        .or_insert(Value::Bool(false));
}

fn apply_provider_patch(
    current: &mut ProviderBinarySettingsState,
    patch: Option<ProviderSettingsPatch>,
    default_binary: &str,
) {
    let Some(patch) = patch else {
        return;
    };
    if let Some(enabled) = patch.enabled {
        current.enabled = enabled;
    }
    if let Some(binary_path) = patch.binary_path {
        let trimmed = binary_path.trim();
        current.binary_path = if trimmed.is_empty() {
            default_binary.to_owned()
        } else {
            trimmed.to_owned()
        };
    }
    if let Some(server_url) = patch.server_url {
        current.server_url = server_url.trim().to_owned();
    }
    if let Some(server_password) = patch.server_password {
        current.server_password = server_password.trim().to_owned();
    }
}

fn strip_defaults(current: &Value, defaults: &Value) -> Option<Value> {
    match (current, defaults) {
        (Value::Object(current), Value::Object(defaults)) => {
            let mut next = serde_json::Map::new();
            for (key, value) in current {
                let stripped = strip_defaults(value, defaults.get(key).unwrap_or(&Value::Null));
                if let Some(value) = stripped {
                    next.insert(key.clone(), value);
                }
            }
            (!next.is_empty()).then_some(Value::Object(next))
        }
        (Value::Array(_), Value::Array(_)) if current == defaults => None,
        _ if current == defaults => None,
        _ => Some(current.clone()),
    }
}

async fn write_json_atomically(path: &Path, value: &Value) -> Result<(), ServerSettingsReadError> {
    let mut encoded =
        serde_json::to_vec_pretty(value).map_err(|source| ServerSettingsReadError::Decode {
            path: path.to_path_buf(),
            source,
        })?;
    encoded.push(b'\n');
    write_bytes_atomically(path, &encoded)
        .await
        .map_err(|source| ServerSettingsReadError::Persist {
            path: path.to_path_buf(),
            source,
        })
}

async fn write_bytes_atomically(path: &Path, contents: &[u8]) -> Result<(), std::io::Error> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).await?;
    let temporary_dir = parent.join(format!(
        "{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("settings"),
        Uuid::new_v4()
    ));
    fs::create_dir(&temporary_dir).await?;
    let temporary_path = temporary_dir.join("contents.tmp");
    let result = async {
        let mut file = fs::File::create(&temporary_path).await?;
        file.write_all(contents).await?;
        file.sync_all().await?;
        drop(file);
        if fs::rename(&temporary_path, path).await.is_err() {
            let _ = fs::remove_file(path).await;
            fs::rename(&temporary_path, path).await?;
        }
        Ok(())
    }
    .await;
    let _ = fs::remove_dir_all(&temporary_dir).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const BUILTIN_DEFAULTS: &[(&str, bool, &str)] = &[
        ("codex", true, "codex"),
        ("claudeAgent", true, "claude"),
        ("cursor", true, "cursor-agent"),
        ("grok", false, "grok"),
        ("opencode", true, "opencode"),
        ("antigravity", true, "agy"),
    ];

    #[tokio::test]
    async fn antigravity_explicit_enable_survives_a_reload() {
        let temp = tempfile::tempdir().expect("settings root");
        fs::write(
            temp.path().join("settings.json"),
            serde_json::to_vec(&serde_json::json!({
                "providers": { "antigravity": { "enabled": true } }
            }))
            .expect("enabled settings JSON"),
        )
        .await
        .expect("enabled settings file");

        let settings = ProviderSettingsStore::new(temp.path())
            .get()
            .await
            .expect("enabled settings load");
        let providers = serde_json::to_value(settings.providers).expect("providers JSON");
        assert_eq!(providers["antigravity"]["enabled"], true);
        assert_eq!(providers["antigravity"]["binaryPath"], "agy");
    }

    #[tokio::test]
    async fn partial_builtin_provider_objects_preserve_enabled_defaults_and_custom_paths() {
        let temp = tempfile::tempdir().expect("settings root");
        let store = ProviderSettingsStore::new(temp.path());
        let mut actual = Vec::new();
        let mut expected = Vec::new();
        for &(driver, enabled, _) in BUILTIN_DEFAULTS {
            let binary = temp.path().join(format!("custom-{driver}"));
            fs::write(
                temp.path().join("settings.json"),
                serde_json::to_vec(&serde_json::json!({
                    "providers": { driver: { "binaryPath": binary } }
                }))
                .expect("partial settings JSON"),
            )
            .await
            .expect("partial settings file");

            let settings = store.get().await.expect("partial settings load");
            let providers = serde_json::to_value(settings.providers).expect("providers JSON");
            actual.push((driver, providers[driver]["enabled"].clone()));
            expected.push((driver, Value::Bool(enabled)));
            assert_eq!(providers[driver]["binaryPath"], serde_json::json!(binary));
        }
        assert_eq!(actual, expected);
    }

    #[tokio::test]
    async fn absent_settings_file_uses_all_builtin_provider_defaults() {
        let temp = tempfile::tempdir().expect("settings root");
        let settings = ProviderSettingsStore::new(temp.path())
            .get()
            .await
            .expect("absent settings load");
        let providers = serde_json::to_value(settings.providers).expect("providers JSON");
        for &(driver, enabled, binary) in BUILTIN_DEFAULTS {
            assert_eq!(providers[driver]["enabled"], enabled, "{driver}");
            assert_eq!(providers[driver]["binaryPath"], binary, "{driver}");
        }
        assert!(!temp.path().join("settings.json").exists());
    }

    #[tokio::test]
    async fn explicit_builtin_provider_disable_preserves_default_binary_paths() {
        let temp = tempfile::tempdir().expect("settings root");
        let store = ProviderSettingsStore::new(temp.path());
        for &(driver, _, binary) in BUILTIN_DEFAULTS {
            fs::write(
                temp.path().join("settings.json"),
                serde_json::to_vec(&serde_json::json!({
                    "providers": { driver: { "enabled": false } }
                }))
                .expect("disabled settings JSON"),
            )
            .await
            .expect("disabled settings file");

            let settings = store.get().await.expect("disabled settings load");
            let providers = serde_json::to_value(settings.providers).expect("providers JSON");
            assert_eq!(providers[driver]["enabled"], false, "{driver}");
            assert_eq!(providers[driver]["binaryPath"], binary, "{driver}");
        }
    }

    #[tokio::test]
    async fn codex_custom_path_update_roundtrip_preserves_enabled_default() {
        let temp = tempfile::tempdir().expect("settings root");
        let store = ProviderSettingsStore::new(temp.path());
        let updated = store
            .update(ServerSettingsPatch {
                providers: Some(ProvidersPatch {
                    codex: Some(ProviderSettingsPatch {
                        binary_path: Some("custom-codex".to_owned()),
                        ..ProviderSettingsPatch::default()
                    }),
                    ..ProvidersPatch::default()
                }),
                ..ServerSettingsPatch::default()
            })
            .await
            .expect("update Codex binary");
        assert!(updated.providers.codex.enabled);

        let reloaded = store.get().await.expect("reload Codex settings");
        assert!(reloaded.providers.codex.enabled);
        assert_eq!(reloaded.providers.codex.binary_path, "custom-codex");
        assert_eq!(reloaded, updated);
    }

    #[tokio::test]
    async fn antigravity_disable_and_enable_patches_persist_with_the_agy_binary() {
        let temp = tempfile::tempdir().expect("settings root");
        let store = ProviderSettingsStore::new(temp.path());
        assert!(
            store
                .get()
                .await
                .expect("defaults")
                .providers
                .antigravity
                .enabled
        );
        store
            .update(ServerSettingsPatch {
                providers: Some(ProvidersPatch {
                    antigravity: Some(ProviderSettingsPatch {
                        enabled: Some(false),
                        ..ProviderSettingsPatch::default()
                    }),
                    ..ProvidersPatch::default()
                }),
                ..ServerSettingsPatch::default()
            })
            .await
            .expect("disable Antigravity");

        let disabled = store
            .get()
            .await
            .expect("reload disabled Antigravity settings");
        assert!(!disabled.providers.antigravity.enabled);
        assert_eq!(disabled.providers.antigravity.binary_path, "agy");

        store
            .update(ServerSettingsPatch {
                providers: Some(ProvidersPatch {
                    antigravity: Some(ProviderSettingsPatch {
                        enabled: Some(true),
                        ..ProviderSettingsPatch::default()
                    }),
                    ..ProvidersPatch::default()
                }),
                ..ServerSettingsPatch::default()
            })
            .await
            .expect("enable Antigravity");

        let reloaded = store.get().await.expect("reload Antigravity settings");
        assert!(reloaded.providers.antigravity.enabled);
        assert_eq!(reloaded.providers.antigravity.binary_path, "agy");
    }

    #[tokio::test]
    async fn antigravity_instance_and_partial_legacy_settings_default_enabled_and_preserve_explicit_false()
     {
        let temp = tempfile::tempdir().expect("settings root");
        let store = ProviderSettingsStore::new(temp.path());

        fs::write(
            temp.path().join("settings.json"),
            serde_json::to_vec(&serde_json::json!({
                "providers": {
                    "antigravity": {
                        "binaryPath": "custom-agy",
                        "customModels": ["gemini-pro"],
                        "unknownExtraKey": "preserved"
                    }
                },
                "providerInstances": {
                    "antigravity": {
                        "driver": "antigravity",
                        "config": { "binaryPath": "custom-agy" }
                    }
                }
            }))
            .expect("partial Antigravity JSON"),
        )
        .await
        .expect("write partial Antigravity settings");

        let partial = store
            .get()
            .await
            .expect("load partial Antigravity settings");
        assert!(partial.providers.antigravity.enabled);
        assert_eq!(partial.providers.antigravity.binary_path, "custom-agy");
        assert!(partial.provider_instances["antigravity"].enabled);
        let document = store
            .get_document()
            .await
            .expect("load partial Antigravity document");
        assert_eq!(
            document["providers"]["antigravity"]["customModels"],
            serde_json::json!(["gemini-pro"])
        );
        assert_eq!(
            document["providers"]["antigravity"]["unknownExtraKey"],
            "preserved"
        );

        let updated = store
            .update(ServerSettingsPatch {
                enable_terminal_agent_activity: Some(true),
                ..Default::default()
            })
            .await
            .expect("update unrelated field");
        assert!(updated.providers.antigravity.enabled);
        assert_eq!(updated.providers.antigravity.binary_path, "custom-agy");
        let after_update_doc = store
            .get_document()
            .await
            .expect("reload document after unrelated update");
        assert_eq!(
            after_update_doc["providers"]["antigravity"]["binaryPath"],
            "custom-agy"
        );
        assert_eq!(
            after_update_doc["providers"]["antigravity"]["customModels"],
            serde_json::json!(["gemini-pro"])
        );
        assert_eq!(
            after_update_doc["providers"]["antigravity"]["unknownExtraKey"],
            "preserved"
        );

        fs::write(
            temp.path().join("settings.json"),
            serde_json::to_vec(&serde_json::json!({
                "providers": { "antigravity": { "enabled": false } },
                "providerInstances": {
                    "antigravity": { "driver": "antigravity" },
                    "antigravity_explicit": { "driver": "antigravity", "enabled": false }
                }
            }))
            .expect("disabled Antigravity JSON"),
        )
        .await
        .expect("write disabled Antigravity settings");

        let disabled = store
            .get()
            .await
            .expect("load disabled Antigravity settings");
        assert!(!disabled.providers.antigravity.enabled);
        assert!(!disabled.provider_instances["antigravity"].enabled);
        assert!(!disabled.provider_instances["antigravity_explicit"].enabled);
    }

    #[test]
    fn grok_is_disabled_by_default() {
        assert!(!ProviderSettingsState::default().providers.grok.enabled);
    }

    #[test]
    fn cursor_is_enabled_by_default_and_explicit_disable_is_preserved() {
        let defaults = ProviderSettingsState::default();
        assert!(defaults.providers.cursor.enabled);
        assert_eq!(defaults.providers.cursor.binary_path, "cursor-agent");

        let explicit: ProviderSettingsState = serde_json::from_value(serde_json::json!({
            "providers": {
                "cursor": {
                    "enabled": false,
                    "binaryPath": "cursor-agent"
                }
            }
        }))
        .expect("explicit Cursor settings");
        assert!(!explicit.providers.cursor.enabled);
    }

    #[tokio::test]
    async fn filesystem_and_patch_boundaries_cover_settings_failure_contracts() {
        assert_eq!(
            ProviderSettingsState::default()
                .providers
                .cursor
                .binary_path,
            "cursor-agent"
        );

        let temporary = tempfile::tempdir().unwrap();
        let unreadable_settings = temporary.path().join("unreadable");
        fs::create_dir_all(unreadable_settings.join("settings.json"))
            .await
            .unwrap();
        assert!(matches!(
            ProviderSettingsStore::new(&unreadable_settings)
                .read_persisted()
                .await,
            Err(ServerSettingsReadError::Read { .. })
        ));

        let malformed_root = temporary.path().join("malformed-settings");
        fs::create_dir_all(&malformed_root).await.unwrap();
        let malformed_path = malformed_root.join("settings.json");
        fs::write(&malformed_path, b"{not-json").await.unwrap();
        let malformed_store = ProviderSettingsStore::new(&malformed_root);
        assert!(matches!(
            malformed_store
                .update(ServerSettingsPatch {
                    add_project_base_directory: Some("/should-not-persist".to_owned()),
                    ..ServerSettingsPatch::default()
                })
                .await,
            Err(ServerSettingsReadError::Decode { .. })
        ));
        assert_eq!(fs::read(&malformed_path).await.unwrap(), b"{not-json");

        let blocked_root = temporary.path().join("blocked-root");
        fs::write(&blocked_root, "file").await.unwrap();
        assert!(matches!(
            ProviderSettingsStore::new(&blocked_root)
                .materialize_and_persist(ProviderSettingsState::default())
                .await,
            Err(ServerSettingsReadError::Persist { .. })
        ));
        assert!(
            write_json_atomically(&blocked_root.join("settings.json"), &Value::Null)
                .await
                .is_err()
        );

        let secret_root = temporary.path().join("secret-root");
        let store = ProviderSettingsStore::new(&secret_root);
        fs::create_dir_all(store.secret_path("instance", "TOKEN"))
            .await
            .unwrap();
        let mut settings = ProviderSettingsState::default();
        settings.provider_instances.insert(
            "instance".to_owned(),
            ProviderInstanceState {
                driver: "codex".to_owned(),
                enabled: true,
                display_name: None,
                environment: vec![ProviderEnvironmentVariableState {
                    name: "TOKEN".to_owned(),
                    value: String::new(),
                    sensitive: true,
                    value_redacted: true,
                }],
                config: Value::Null,
            },
        );
        assert!(matches!(
            store.materialize_secrets(settings).await,
            Err(ServerSettingsReadError::Read { .. })
        ));

        let mut provider = ProviderBinarySettingsState::default();
        apply_provider_patch(
            &mut provider,
            Some(ProviderSettingsPatch {
                enabled: Some(true),
                binary_path: Some(" custom ".to_owned()),
                server_url: Some(" http://localhost ".to_owned()),
                server_password: Some(" secret ".to_owned()),
            }),
            "default",
        );
        assert!(provider.enabled);
        assert_eq!(provider.binary_path, "custom");
        assert_eq!(provider.server_url, "http://localhost");
        assert_eq!(provider.server_password, "secret");
        assert_eq!(strip_defaults(&Value::Null, &Value::Null), None);
        assert_eq!(
            strip_defaults(&Value::String("value".to_owned()), &Value::Null),
            Some(Value::String("value".to_owned()))
        );
    }

    #[tokio::test]
    async fn usage_access_defaults_to_ask_falls_back_on_corrupt_disk_values_and_merges_patches() {
        let defaults = ProviderSettingsState::default();
        assert_eq!(
            defaults.usage_access,
            UsageAccessSettings {
                claude: ProviderUsageAccess::Ask,
                codex: ProviderUsageAccess::Ask,
                antigravity: ProviderUsageAccess::Ask,
            }
        );

        let temp = tempfile::tempdir().expect("tempdir");
        let store = ProviderSettingsStore::new(temp.path());
        fs::write(
            temp.path().join("settings.json"),
            serde_json::to_vec(&serde_json::json!({
                "usageAccess": {
                    "claude": "bogus",
                    "codex": "deny",
                    "antigravity": "allow"
                }
            }))
            .expect("json"),
        )
        .await
        .expect("write settings");

        let loaded = store.get().await.expect("corrupt usageAccess falls back");
        assert_eq!(loaded.usage_access.claude, ProviderUsageAccess::Ask);
        assert_eq!(loaded.usage_access.codex, ProviderUsageAccess::Deny);
        assert_eq!(loaded.usage_access.antigravity, ProviderUsageAccess::Allow);

        let patched = store
            .update(ServerSettingsPatch {
                usage_access: Some(UsageAccessPatch {
                    claude: Some(ProviderUsageAccess::Allow),
                    codex: None,
                    antigravity: Some(ProviderUsageAccess::Deny),
                }),
                ..Default::default()
            })
            .await
            .expect("partial patch");
        assert_eq!(patched.usage_access.claude, ProviderUsageAccess::Allow);
        assert_eq!(patched.usage_access.codex, ProviderUsageAccess::Deny);
        assert_eq!(patched.usage_access.antigravity, ProviderUsageAccess::Deny);

        let reloaded = ProviderSettingsStore::new(temp.path())
            .get()
            .await
            .expect("reload");
        assert_eq!(reloaded.usage_access.claude, ProviderUsageAccess::Allow);
        assert_eq!(reloaded.usage_access.codex, ProviderUsageAccess::Deny);
        assert_eq!(reloaded.usage_access.antigravity, ProviderUsageAccess::Deny);
    }
}
