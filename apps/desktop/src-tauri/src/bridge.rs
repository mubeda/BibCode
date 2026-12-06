use bibcode_server::diagnostic_bundle::MAX_DIAGNOSTIC_ARCHIVE_BYTES;
use bibcode_server::process::configure_background_std_command;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

use crate::backend::{
    BackendPlanError, BackendRunConfig, BackendShutdownConfig, BackendSupervisor,
};
use crate::config::{
    app_branding, read_json_file, resolve_pick_folder_default_path, state_dir, write_json_file,
};
use crate::context_menu::{
    ContextMenuPosition, NativeContextMenuManager, context_menu_request_from_values,
    context_menu_request_has_selectable_items, show_native_context_menu,
};
use crate::data_safety;
use crate::network_interfaces::{
    AdvertisedAddressLabelKind, AdvertisedAddressReachability, NetworkAddress,
    classify_advertised_address, enumerate_system_advertised_addresses,
};
use crate::security::{
    CONNECTION_CATALOG_PROTECTION_KIND, protect_string as protect_catalog_string,
    unprotect_string as unprotect_catalog_string,
};
use crate::server_exposure::{
    BoxFuture, ExposureOperations, ServerExposureCoordinator, apply_exposure_after, recover_local,
};
#[cfg(not(test))]
use crate::ssh::default_home_dir;
use crate::ssh::{
    SshEnvironmentEnsureOptions, SshEnvironmentManager, SshEnvironmentTarget,
    SshPasswordPromptManager, SshPasswordPromptResolution, discover_ssh_hosts,
};
use crate::tailscale::{
    TailscaleStatus, build_tailscale_https_base_url, probe_tailscale_https_endpoint,
    read_tailscale_status,
};
use crate::updates::{DesktopUpdateInstallInput, DesktopUpdateManager};
use crate::window::{CloseGuard, CloseReply};

#[cfg(test)]
pub(crate) type DesktopRuntime = tauri::test::MockRuntime;
#[cfg(not(test))]
pub(crate) type DesktopRuntime = tauri::Wry;

#[cfg(all(test, target_os = "linux"))]
struct TestSystemThemeReader(std::sync::Arc<dyn Fn() -> Option<tauri::Theme> + Send + Sync>);

const AUTH_ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
const AUTH_ENVIRONMENT_BOOTSTRAP_TOKEN_TYPE: &str =
    "urn:bibcode:params:oauth:token-type:environment-bootstrap";
const AUTH_TOKEN_EXCHANGE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
const CLIENT_SETTINGS_FILE_NAME: &str = "client-settings.json";
const CONNECTION_CATALOG_FILE_NAME: &str = "connection-catalog.tauri.json";
pub(crate) const DESKTOP_SETTINGS_FILE_NAME: &str = "desktop-settings.json";
/// Tailscale Serve's default HTTPS port. BiBCode only probes it; it never configures Serve.
const TAILSCALE_SERVE_HTTPS_PORT: u16 = 443;
const PRIMARY_LOCAL_ENVIRONMENT_ID: &str = "primary";
const WSL_INSTANCE_ID_PREFIX: &str = "wsl:";
const REMOTE_API_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const TAURI_DESKTOP_BRIDGE_VERSION: u16 = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
struct DesktopSettings {
    server_exposure_mode: String,
    wsl_backend_enabled: bool,
    wsl_distro: Option<String>,
    wsl_only: bool,
    #[cfg(target_os = "linux")]
    linux_software_rendering: bool,
}

/// Keys an earlier version wrote, such as `tailscaleServeEnabled`, are ignored on read and
/// dropped on the next write.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettingsDocument {
    server_exposure_mode: Option<String>,
    wsl_backend_enabled: Option<bool>,
    wsl_mode: Option<String>,
    wsl_distro: Option<String>,
    wsl_only: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionCatalogDocument {
    version: Option<u64>,
    catalog: Option<String>,
    encrypted_catalog: Option<String>,
    protection: Option<String>,
}

pub(crate) struct ConnectionCatalogCoordinator {
    catalog: Mutex<()>,
}

impl ConnectionCatalogCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            catalog: Mutex::new(()),
        }
    }

    fn with_lock<T>(&self, operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let _guard = self
            .catalog
            .lock()
            .map_err(|_| "The connection catalog coordinator is unavailable.".to_string())?;
        operation()
    }

    fn read_with(
        &self,
        read: impl FnOnce() -> Result<Option<String>, String>,
    ) -> Result<Option<String>, String> {
        self.with_lock(read)
    }

    fn compare_with(
        &self,
        expected: Option<&str>,
        read: impl FnOnce() -> Result<Option<String>, String>,
    ) -> Result<bool, String> {
        self.with_lock(|| Ok(read()?.as_deref() == expected))
    }

    fn compare_and_set_with(
        &self,
        expected: Option<&str>,
        next: &str,
        read: impl FnOnce() -> Result<Option<String>, String>,
        write: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<bool, String> {
        self.with_lock(|| {
            if read()?.as_deref() != expected {
                return Ok(false);
            }
            write(next)?;
            Ok(true)
        })
    }
}

fn connection_catalog_command_error(operation: &str) -> String {
    format!("Could not {operation} the protected connection catalog.")
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct WslDistro {
    name: String,
    is_default: bool,
    version: u8,
}

fn bridge_error(context: &str, error: impl std::fmt::Display) -> String {
    format!("{context}: {error}")
}

fn environment_endpoint_url(http_base_url: &str, pathname: &str) -> Result<url::Url, String> {
    let mut url = url::Url::parse(http_base_url)
        .map_err(|error| bridge_error("Could not parse the environment base URL", error))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "Environment base URL must use HTTP or HTTPS. Received {}:",
            url.scheme()
        ));
    }
    url.set_path(pathname);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn remote_api_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REMOTE_API_REQUEST_TIMEOUT)
        .build()
        .map_err(|error| bridge_error("Could not create the environment HTTP client", error))
}

async fn remote_json_response(
    operation: &str,
    response: reqwest::Response,
) -> Result<Value, String> {
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "[ssh_http:{}] SSH remote API request failed during {operation}.",
            status.as_u16()
        ));
    }

    response
        .json::<Value>()
        .await
        .map_err(|error| bridge_error("Could not decode the environment API response", error))
}

async fn remote_get_json(
    operation: &str,
    http_base_url: String,
    pathname: &str,
    bearer_token: Option<String>,
) -> Result<Value, String> {
    let client = remote_api_client()?;
    let mut request = client.get(environment_endpoint_url(&http_base_url, pathname)?);
    if let Some(token) = bearer_token {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|error| bridge_error("Could not reach the environment API", error))?;
    remote_json_response(operation, response).await
}

async fn remote_post_json(
    operation: &str,
    http_base_url: String,
    pathname: &str,
    bearer_token: Option<String>,
) -> Result<Value, String> {
    let client = remote_api_client()?;
    let mut request = client.post(environment_endpoint_url(&http_base_url, pathname)?);
    if let Some(token) = bearer_token {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|error| bridge_error("Could not reach the environment API", error))?;
    remote_json_response(operation, response).await
}

fn client_settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(state_dir(app)?.join(CLIENT_SETTINGS_FILE_NAME))
}

fn connection_catalog_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(state_dir(app)?.join(CONNECTION_CATALOG_FILE_NAME))
}

fn desktop_settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(state_dir(app)?.join(DESKTOP_SETTINGS_FILE_NAME))
}

fn default_desktop_settings() -> DesktopSettings {
    DesktopSettings {
        server_exposure_mode: "local-only".to_string(),
        wsl_backend_enabled: false,
        wsl_distro: None,
        wsl_only: false,
        #[cfg(target_os = "linux")]
        linux_software_rendering: false,
    }
}

fn normalize_server_exposure_mode(value: Option<&str>) -> String {
    match value {
        Some("network-accessible") => "network-accessible".to_string(),
        _ => "local-only".to_string(),
    }
}

fn is_valid_distro_name(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let Some(last) = value.chars().last() else {
        return false;
    };

    fn is_edge_char(c: char) -> bool {
        c.is_ascii_alphanumeric() || c == '_'
    }

    is_edge_char(first)
        && is_edge_char(last)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ' ' || c == '-' || c == '.')
}

fn normalize_wsl_distro(value: Option<String>) -> Option<String> {
    value.filter(|name| is_valid_distro_name(name))
}

fn normalize_desktop_settings_document(document: DesktopSettingsDocument) -> DesktopSettings {
    let wsl_only = document.wsl_only.unwrap_or(false);
    let wsl_backend_enabled = wsl_only
        || document
            .wsl_backend_enabled
            .unwrap_or_else(|| document.wsl_mode.as_deref() == Some("wsl"));

    DesktopSettings {
        server_exposure_mode: normalize_server_exposure_mode(
            document.server_exposure_mode.as_deref(),
        ),
        wsl_backend_enabled,
        wsl_distro: normalize_wsl_distro(document.wsl_distro),
        wsl_only,
        #[cfg(target_os = "linux")]
        linux_software_rendering: false,
    }
}

fn desktop_settings_to_value(settings: &DesktopSettings) -> Value {
    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    let mut value = json!({
        "serverExposureMode": &settings.server_exposure_mode,
        "wslBackendEnabled": settings.wsl_backend_enabled,
        "wslDistro": &settings.wsl_distro,
        "wslOnly": settings.wsl_only,
    });
    #[cfg(target_os = "linux")]
    {
        value[crate::software_rendering::SETTING_KEY] = json!(settings.linux_software_rendering);
    }
    value
}

fn normalize_client_settings_document(value: Value) -> Value {
    match value {
        Value::Object(mut object) => match object.remove("settings") {
            Some(settings @ Value::Object(_)) => settings,
            _ => Value::Object(object),
        },
        other => other,
    }
}

fn connection_catalog_to_value(catalog: &str) -> Result<Value, String> {
    let encrypted_catalog = protect_catalog_string(catalog)?;
    Ok(json!({
        "version": 1,
        "protection": CONNECTION_CATALOG_PROTECTION_KIND,
        "encryptedCatalog": encrypted_catalog,
    }))
}

fn normalize_connection_catalog_document(value: Value) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(catalog) => Ok(Some(catalog)),
        value => {
            let document =
                serde_json::from_value::<ConnectionCatalogDocument>(value).map_err(|error| {
                    bridge_error(
                        "Could not decode the Tauri connection catalog document",
                        error,
                    )
                })?;
            match document.version.unwrap_or(1) {
                1 => {
                    if let Some(encrypted_catalog) = document.encrypted_catalog {
                        let Some(protection) = document.protection else {
                            return Ok(None);
                        };
                        if protection != CONNECTION_CATALOG_PROTECTION_KIND {
                            return Err(format!(
                                "Unsupported Tauri connection catalog protection: {protection}"
                            ));
                        }
                        return unprotect_catalog_string(&encrypted_catalog).map(Some);
                    }
                    Ok(document.catalog)
                }
                version => Err(format!(
                    "Unsupported Tauri connection catalog document version: {version}"
                )),
            }
        }
    }
}

fn read_connection_catalog_document(path: &Path) -> Result<Option<String>, String> {
    let Some(value) = read_json_file(path)? else {
        return Ok(None);
    };
    normalize_connection_catalog_document(value)
}

fn write_connection_catalog_document(path: &Path, catalog: &str) -> Result<bool, String> {
    write_json_file(path, &connection_catalog_to_value(catalog)?)?;
    Ok(true)
}

fn clear_connection_catalog_document(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(bridge_error(
            &format!("Could not remove {}", path.display()),
            error,
        )),
    }
}

fn read_desktop_settings<R: Runtime>(app: &AppHandle<R>) -> Result<DesktopSettings, String> {
    let path = desktop_settings_path(app)?;
    let Some(value) = read_json_file(&path)? else {
        return Ok(default_desktop_settings());
    };
    Ok(desktop_settings_from_value(value))
}

/// The Linux software rendering key is decoded on its own: a bad value for it cannot reset
/// the rest, and a bad value elsewhere, which resets the other fields, cannot reset it.
fn desktop_settings_from_value(value: Value) -> DesktopSettings {
    #[cfg(target_os = "linux")]
    let linux_software_rendering = crate::software_rendering::setting_from_document(&value);
    let document = serde_json::from_value::<DesktopSettingsDocument>(value).unwrap_or_default();
    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    let mut settings = normalize_desktop_settings_document(document);
    #[cfg(target_os = "linux")]
    {
        settings.linux_software_rendering = linux_software_rendering;
    }
    settings
}

fn write_desktop_settings<R: Runtime>(
    app: &AppHandle<R>,
    settings: &DesktopSettings,
) -> Result<(), String> {
    let path = desktop_settings_path(app)?;
    write_json_file(&path, &desktop_settings_to_value(settings))
}

fn update_desktop_settings<R: Runtime>(
    app: &AppHandle<R>,
    update: impl FnOnce(&mut DesktopSettings),
) -> Result<DesktopSettings, String> {
    let mut settings = read_desktop_settings(app)?;
    update(&mut settings);
    write_desktop_settings(app, &settings)?;
    Ok(settings)
}

fn server_exposure_state(settings: &DesktopSettings, config: Option<&BackendRunConfig>) -> Value {
    if let Some(config) = config {
        let management = if settings.wsl_only || config.running_distro.is_some() {
            "external"
        } else {
            "native"
        };
        let actual_mode = config
            .bind_host
            .parse::<std::net::IpAddr>()
            .ok()
            .filter(|host| !host.is_loopback())
            .map_or(
                config.server_exposure_mode.as_str(),
                |_| "network-accessible",
            );
        return json!({
            "mode": actual_mode,
            "configuredMode": &settings.server_exposure_mode,
            "management": management,
            "endpointUrl": &config.endpoint_url,
            "advertisedHost": &config.advertised_host,
        });
    }

    json!({
        "mode": &settings.server_exposure_mode,
        "configuredMode": &settings.server_exposure_mode,
        "management": if settings.wsl_only { "external" } else { "native" },
        "endpointUrl": null,
        "advertisedHost": null,
    })
}

fn normalize_http_base_url(raw_value: &str) -> Result<String, String> {
    let mut url = url::Url::parse(raw_value)
        .map_err(|error| bridge_error("Could not parse advertised endpoint URL", error))?;
    match url.scheme() {
        "ws" => {
            url.set_scheme("http")
                .map_err(|_| "Could not normalize ws endpoint URL.".to_string())?;
        }
        "wss" => {
            url.set_scheme("https")
                .map_err(|_| "Could not normalize wss endpoint URL.".to_string())?;
        }
        "http" | "https" => {}
        scheme => {
            return Err(format!(
                "Endpoint must use HTTP or HTTPS. Received {scheme}:"
            ));
        }
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

fn derive_ws_base_url(http_base_url: &str) -> Result<String, String> {
    let mut url = url::Url::parse(http_base_url).map_err(|error| {
        bridge_error("Could not derive advertised endpoint websocket URL", error)
    })?;
    let scheme = match url.scheme() {
        "https" => "wss",
        "http" => "ws",
        scheme => {
            return Err(format!(
                "Endpoint must use HTTP or HTTPS. Received {scheme}:"
            ));
        }
    };
    url.set_scheme(scheme)
        .map_err(|_| "Could not derive advertised endpoint websocket URL.".to_string())?;
    Ok(url.to_string())
}

fn hosted_https_compatibility(http_base_url: &str) -> Result<&'static str, String> {
    let url = url::Url::parse(http_base_url).map_err(|error| {
        bridge_error(
            "Could not inspect advertised endpoint HTTPS compatibility",
            error,
        )
    })?;
    Ok(if url.scheme() == "http" {
        "mixed-content-blocked"
    } else {
        "unknown"
    })
}

fn advertised_endpoint(
    id: String,
    label: &str,
    http_base_url: String,
    reachability: &str,
    status: &str,
    is_default: Option<bool>,
    description: &str,
) -> Result<Value, String> {
    let http_base_url = normalize_http_base_url(&http_base_url)?;
    let ws_base_url = derive_ws_base_url(&http_base_url)?;
    let hosted_https_app = hosted_https_compatibility(&http_base_url)?;
    let mut endpoint = json!({
        "id": id,
        "label": label,
        "provider": {
            "id": "desktop-core",
            "label": "Desktop",
            "kind": "core",
            "isAddon": false,
        },
        "httpBaseUrl": http_base_url,
        "wsBaseUrl": ws_base_url,
        "reachability": reachability,
        "compatibility": {
            "hostedHttpsApp": hosted_https_app,
            "desktopApp": "compatible",
        },
        "source": "desktop-core",
        "status": status,
        "description": description,
    });
    if let Some(is_default) = is_default {
        endpoint["isDefault"] = Value::Bool(is_default);
    }
    Ok(endpoint)
}

fn tailscale_advertised_endpoint(
    id: String,
    label: &str,
    http_base_url: String,
    status: &str,
    hosted_https_app: &str,
    description: &str,
) -> Result<Value, String> {
    let http_base_url = normalize_http_base_url(&http_base_url)?;
    let ws_base_url = derive_ws_base_url(&http_base_url)?;
    Ok(json!({
        "id": id,
        "label": label,
        "provider": {
            "id": "tailscale",
            "label": "Tailscale",
            "kind": "private-network",
            "isAddon": true,
        },
        "httpBaseUrl": http_base_url,
        "wsBaseUrl": ws_base_url,
        "reachability": "private-network",
        "compatibility": {
            "hostedHttpsApp": hosted_https_app,
            "desktopApp": "compatible",
        },
        "source": "desktop-addon",
        "status": status,
        "description": description,
    }))
}

fn advertised_endpoints_for_config(
    config: &BackendRunConfig,
    network_addresses: &[NetworkAddress],
) -> Result<Vec<Value>, String> {
    let mut endpoints = vec![advertised_endpoint(
        format!("desktop-loopback:{}", config.port),
        AdvertisedAddressLabelKind::ThisMachine.as_str(),
        config.http_base_url(),
        "loopback",
        "available",
        None,
        "Loopback endpoint for this desktop app.",
    )?];

    let network_status = if config.server_exposure_mode == "network-accessible" {
        "available"
    } else {
        "unavailable"
    };
    for address in network_addresses {
        let classification = classify_advertised_address(address.ip);
        if !classification.advertise_with_ipv4_listener {
            continue;
        }
        let socket = std::net::SocketAddr::new(address.ip, config.port);
        let is_default = address.is_default_route && classification.default_eligible;
        let description = if classification.reachability == AdvertisedAddressReachability::Public {
            if config.server_exposure_mode == "network-accessible" {
                #[cfg(target_os = "windows")]
                {
                    format!(
                        "Observed public address through network interface {}. Native sharing never selects it; use only through an externally managed listener or reverse proxy with reviewed firewall policy.",
                        address.interface_name
                    )
                }
                #[cfg(not(target_os = "windows"))]
                {
                    format!(
                        "Observed public address through network interface {}. Native sharing never selects it; use only through an externally managed listener or reverse proxy. BiBCode does not manage this platform's firewall.",
                        address.interface_name
                    )
                }
            } else {
                format!(
                    "Observed public address through network interface {}. Native sharing requires a private default route; use an externally managed listener or reverse proxy.",
                    address.interface_name
                )
            }
        } else if network_status == "available" {
            format!(
                "Reachable through network interface {}.",
                address.interface_name
            )
        } else {
            format!(
                "Observed private address through network interface {}. Enabling native remote access can make it reachable.",
                address.interface_name
            )
        };
        let mut endpoint = advertised_endpoint(
            format!("desktop-network:{socket}"),
            classification.label_kind.as_str(),
            format!("http://{socket}"),
            classification.reachability.as_str(),
            network_status,
            Some(is_default),
            &description,
        )?;
        if network_status == "unavailable"
            && classification.reachability != AdvertisedAddressReachability::Public
        {
            endpoint["unavailableReason"] = json!("local-only");
        }
        endpoints.push(endpoint);
    }

    Ok(endpoints)
}

fn tailscale_endpoints_for_status(
    config: &BackendRunConfig,
    status: &TailscaleStatus,
    magic_dns_reachable: bool,
) -> Result<Vec<Value>, String> {
    let mut endpoints = Vec::new();
    for address in &status.tailnet_ipv4_addresses {
        let Ok(ip) = address.parse::<std::net::IpAddr>() else {
            continue;
        };
        let classification = classify_advertised_address(ip);
        if !classification.advertise_with_ipv4_listener
            || classification.reachability != AdvertisedAddressReachability::PrivateNetwork
        {
            continue;
        }
        let http_base_url = format!("http://{ip}:{}", config.port);
        let status = if config.server_exposure_mode == "network-accessible" {
            "available"
        } else {
            "unavailable"
        };
        let mut endpoint = tailscale_advertised_endpoint(
            format!("tailscale-ip:{http_base_url}"),
            "Tailscale IP",
            http_base_url,
            status,
            "mixed-content-blocked",
            "Reachable from devices on the same Tailnet.",
        )?;
        if status == "unavailable" {
            endpoint["unavailableReason"] = json!("local-only");
        }
        endpoints.push(endpoint);
    }

    // BiBCode does not manage Tailscale Serve. A MagicDNS name is offered only when the
    // person's own Serve already answers BiBCode's well-known endpoint over HTTPS.
    if let Some(magic_dns_name) = &status.magic_dns_name
        && magic_dns_reachable
    {
        let http_base_url =
            build_tailscale_https_base_url(magic_dns_name, TAILSCALE_SERVE_HTTPS_PORT)?;
        endpoints.push(tailscale_advertised_endpoint(
            format!("tailscale-magicdns:{http_base_url}"),
            "Tailscale HTTPS",
            http_base_url,
            "available",
            "compatible",
            "HTTPS address served by Tailscale Serve, set up outside BiBCode.",
        )?);
    }

    Ok(endpoints)
}

async fn tailscale_advertised_endpoints_for_config(
    config: &BackendRunConfig,
) -> Result<Vec<Value>, String> {
    tailscale_advertised_endpoints_with(config, read_tailscale_status, |base_url| async move {
        probe_tailscale_https_endpoint(&base_url).await
    })
    .await
}

/// Reads Tailscale only: `tailscale status --json` and one HTTPS probe of the MagicDNS name.
async fn tailscale_advertised_endpoints_with<F, Fut, P, ProbeFut>(
    config: &BackendRunConfig,
    read_status: F,
    probe: P,
) -> Result<Vec<Value>, String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<TailscaleStatus, String>>,
    P: FnOnce(String) -> ProbeFut,
    ProbeFut: std::future::Future<Output = bool>,
{
    let status = match read_status().await {
        Ok(status) => status,
        Err(error) => {
            tracing::debug!("Tailscale advertised endpoint discovery skipped: {error}");
            return Ok(Vec::new());
        }
    };
    let magic_dns_reachable = match status.magic_dns_name.as_ref() {
        Some(magic_dns_name) => {
            probe(build_tailscale_https_base_url(
                magic_dns_name,
                TAILSCALE_SERVE_HTTPS_PORT,
            )?)
            .await
        }
        None => false,
    };

    tailscale_endpoints_for_status(config, &status, magic_dns_reachable)
}

fn decode_command_output(bytes: &[u8]) -> String {
    let has_utf16_bom = bytes.starts_with(&[0xff, 0xfe]);
    let likely_utf16_le = has_utf16_bom
        || bytes
            .iter()
            .take(80)
            .enumerate()
            .filter(|(index, byte)| index % 2 == 1 && **byte == 0)
            .count()
            > 10;

    if likely_utf16_le {
        let code_units = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect::<Vec<_>>();
        String::from_utf16_lossy(&code_units)
            .trim_start_matches('\u{feff}')
            .to_string()
    } else {
        String::from_utf8_lossy(bytes).to_string()
    }
}

fn parse_wsl_distro_list(stdout: &[u8]) -> Vec<WslDistro> {
    decode_command_output(stdout)
        .lines()
        .skip(1)
        .filter_map(|line| {
            let raw = line.trim_end();
            if raw.trim().is_empty() {
                return None;
            }
            let is_default = raw.trim_start().starts_with('*');
            let cleaned = raw.trim_start().trim_start_matches('*').trim();
            let fields = cleaned.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 3 {
                return None;
            }
            let version = match fields.last().copied() {
                Some("1") => 1,
                Some("2") => 2,
                _ => return None,
            };
            let name = fields[..fields.len() - 2].join(" ");
            if name.is_empty() {
                return None;
            }
            Some(WslDistro {
                name,
                is_default,
                version,
            })
        })
        .collect()
}

fn read_wsl_environment_with(command: impl FnOnce() -> Command) -> (bool, Vec<WslDistro>) {
    if !cfg!(target_os = "windows") {
        return (false, Vec::new());
    }

    let mut command = command();
    configure_background_std_command(&mut command);
    match command.args(["-l", "-v"]).output() {
        Ok(output) if output.status.success() => (true, parse_wsl_distro_list(&output.stdout)),
        _ => (false, Vec::new()),
    }
}

fn read_wsl_environment() -> (bool, Vec<WslDistro>) {
    read_wsl_environment_with(|| Command::new("wsl.exe"))
}

fn extract_wsl_distro_from_environment_id(environment_id: &str) -> Option<String> {
    let suffix = environment_id.strip_prefix(WSL_INSTANCE_ID_PREFIX)?;
    if suffix.is_empty() || suffix == "default" {
        return None;
    }
    normalize_wsl_distro(Some(suffix.to_string()))
}

fn is_wsl_pick_folder_target(raw_options: Option<&Value>) -> bool {
    let Some(target_id) = raw_options
        .and_then(|options| options.get("targetEnvironmentId"))
        .and_then(Value::as_str)
    else {
        return false;
    };

    target_id != PRIMARY_LOCAL_ENVIRONMENT_ID && target_id.starts_with(WSL_INSTANCE_ID_PREFIX)
}

fn resolve_wsl_home_unc_path(config_distro: Option<&str>, distros: &[WslDistro]) -> Option<String> {
    let distro_name = config_distro.map(str::to_string).or_else(|| {
        distros
            .iter()
            .find(|distro| distro.is_default)
            .map(|distro| distro.name.clone())
    })?;
    Some(format!("\\\\wsl.localhost\\{distro_name}\\home"))
}

fn wsl_linux_path_to_unc_path(distro_name: &str, linux_path: &str) -> String {
    let path = linux_path.replace('/', "\\");
    format!("\\\\wsl.localhost\\{distro_name}{path}")
}

fn resolve_wsl_pick_folder_default_path(
    raw_options: Option<&Value>,
    config_distro: Option<&str>,
    distros: &[WslDistro],
    user_home: Option<&str>,
) -> Option<PathBuf> {
    let home_path = resolve_wsl_home_unc_path(config_distro, distros);
    let initial_path = raw_options
        .and_then(|options| options.get("initialPath"))
        .and_then(Value::as_str)
        .map(str::trim);
    let Some(initial_path) = initial_path else {
        return home_path.map(PathBuf::from);
    };
    if initial_path.is_empty() {
        return home_path.map(PathBuf::from);
    }
    if initial_path.starts_with("\\\\") {
        return Some(PathBuf::from(initial_path));
    }

    let distro_name = config_distro.map(str::to_string).or_else(|| {
        distros
            .iter()
            .find(|distro| distro.is_default)
            .map(|distro| distro.name.clone())
    })?;
    let normalized_user_home = user_home.filter(|home| home.starts_with('/'));

    if initial_path == "~" {
        return Some(PathBuf::from(match normalized_user_home {
            Some(home) => wsl_linux_path_to_unc_path(&distro_name, home),
            None => home_path?,
        }));
    }
    if let Some(remainder) = initial_path.strip_prefix("~/") {
        return Some(PathBuf::from(match normalized_user_home {
            Some(home) => wsl_linux_path_to_unc_path(&distro_name, &format!("{home}/{remainder}")),
            None => format!("{}\\{}", home_path?, remainder.replace('/', "\\")),
        }));
    }
    if initial_path.starts_with('/') {
        return Some(PathBuf::from(wsl_linux_path_to_unc_path(
            &distro_name,
            initial_path,
        )));
    }

    home_path.map(PathBuf::from)
}

fn wsl_unc_path_to_linux_path(windows_path: &str) -> Option<String> {
    let trimmed = windows_path.trim();
    let without_prefix = trimmed
        .strip_prefix("\\\\wsl.localhost\\")
        .or_else(|| trimmed.strip_prefix("\\\\WSL.LOCALHOST\\"))
        .or_else(|| trimmed.strip_prefix("\\\\wsl$\\"))
        .or_else(|| trimmed.strip_prefix("\\\\WSL$\\"))?;
    let mut parts = without_prefix.split('\\');
    let distro = parts.next()?;
    if !is_valid_distro_name(distro) {
        return None;
    }
    let rest = parts.filter(|part| !part.is_empty()).collect::<Vec<_>>();
    if rest.is_empty() {
        Some("/".to_string())
    } else {
        Some(format!("/{}", rest.join("/")))
    }
}

fn resolve_pick_folder_dialog_default_path<R: Runtime>(
    app: &AppHandle<R>,
    settings: &DesktopSettings,
    raw_options: Option<&Value>,
) -> Option<PathBuf> {
    if !is_wsl_pick_folder_target(raw_options) {
        return resolve_pick_folder_default_path(app, raw_options);
    }

    let target_distro = raw_options
        .and_then(|options| options.get("targetEnvironmentId"))
        .and_then(Value::as_str)
        .and_then(extract_wsl_distro_from_environment_id)
        .or_else(|| settings.wsl_distro.clone());
    let (_, distros) = read_wsl_environment();
    resolve_wsl_pick_folder_default_path(raw_options, target_distro.as_deref(), &distros, None)
}

fn wsl_state(settings: &DesktopSettings, backend: &BackendSupervisor) -> Value {
    let (available, distros) = read_wsl_environment_with(|| backend.wsl_command());
    let preflight_error = match backend.primary_plan_error() {
        Some(BackendPlanError::WslPrimaryUnavailable { detail }) => Some(json!({
            "kind": "wsl-primary-unavailable",
            "detail": detail,
        })),
        Some(BackendPlanError::Other { .. }) => None,
        None => backend
            .secondary_unavailable_environment()
            .map(|unavailable| {
                json!({
                    "kind": "wsl-secondary-unavailable",
                    "detail": unavailable.detail,
                })
            }),
    };
    json!({
        "enabled": settings.wsl_backend_enabled,
        "distro": &settings.wsl_distro,
        "available": available,
        "wslOnly": settings.wsl_only,
        "distros": distros,
        "preflightError": preflight_error,
    })
}

fn desktop_theme_to_tauri_theme(theme: &str) -> Result<Option<tauri::Theme>, String> {
    match theme {
        "system" => Ok(None),
        "light" => Ok(Some(tauri::Theme::Light)),
        "dark" => Ok(Some(tauri::Theme::Dark)),
        _ => Err(format!("Unsupported desktop theme: {theme}")),
    }
}

#[tauri::command]
pub fn desktop_bridge_get_bridge_metadata(app: AppHandle<DesktopRuntime>) -> Value {
    json!({
        "host": "tauri",
        "bridgeVersion": TAURI_DESKTOP_BRIDGE_VERSION,
        "features": {
            "localBackend": true,
            "localBearerToken": true,
            "clientSettings": true,
            "serverExposure": true,
            "wslDiscovery": true,
            "sshRemoteHttp": true,
            "connectionCatalog": true,
            "protectedConnectionCatalog": cfg!(target_os = "windows"),
            "sshProvisioning": true,
            "preview": crate::preview::host::is_supported(),
            // Remote environments' previews route through SOCKS (#69); WebKitGTK only so far.
            "previewTunnels": cfg!(target_os = "linux") && crate::preview::host::is_supported(),
            "updater": app.updater().is_ok(),
            "menuEvents": true,
        },
    })
}

#[tauri::command]
pub fn desktop_bridge_get_app_branding(app: AppHandle<DesktopRuntime>) -> Option<Value> {
    Some(app_branding(&app))
}

#[tauri::command]
pub fn desktop_bridge_get_local_environment_bootstraps(
    backend: State<'_, BackendSupervisor>,
) -> Vec<Value> {
    backend.local_environment_bootstraps()
}

#[tauri::command]
pub async fn desktop_bridge_get_project_data_statuses(
    backend: State<'_, BackendSupervisor>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        serde_json::to_value(data_safety::get_project_data_statuses(backend.inner()).await?)
            .map_err(|error| format!("Could not encode project-data status: {error}"))
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_restore_project_data(
    backend: State<'_, BackendSupervisor>,
    environment_id: String,
    backup_id: String,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        serde_json::to_value(
            data_safety::restore_project_data(backend.inner(), &environment_id, &backup_id).await?,
        )
        .map_err(|error| format!("Could not encode project-data recovery: {error}"))
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_start_empty_project_data(
    backend: State<'_, BackendSupervisor>,
    environment_id: String,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        serde_json::to_value(
            data_safety::start_empty_project_data(backend.inner(), &environment_id).await?,
        )
        .map_err(|error| format!("Could not encode project-data recovery: {error}"))
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_retry_project_data(
    backend: State<'_, BackendSupervisor>,
    environment_id: String,
) -> Result<(), String> {
    crate::box_desktop_command(async move {
        data_safety::retry_project_data(backend.inner(), &environment_id)
            .await
            .map_err(|error| error.to_string())
    })
    .await
}

fn ensure_app_restart_allowed(
    update_coordination: bool,
    install_in_flight: bool,
) -> Result<(), String> {
    if update_coordination || install_in_flight {
        return Err(
            "BiBCode can't restart while an update or project-data operation is running."
                .to_owned(),
        );
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_bridge_restart_app(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    updates: State<'_, DesktopUpdateManager>,
) -> Result<(), String> {
    ensure_app_restart_allowed(
        backend.update_coordination_in_progress(),
        updates.install_in_flight(),
    )?;
    // If requesting exit fails, Tauri restarts without RunEvent::Exit.
    crate::relaunch::prepare_descriptors_for_relaunch();
    // The exit callback then relaunches through the systemd scope handoff when needed, and
    // without the software rendering variables BiBCode set itself.
    crate::relaunch::note_relaunch_requested();
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub async fn desktop_bridge_open_project_data_path(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    environment_id: String,
) -> Result<(), String> {
    crate::box_desktop_command(async move {
        let root = data_safety::project_data_root(backend.inner(), &environment_id).await?;
        app.opener()
            .open_path(root, None::<&str>)
            .map_err(|error| format!("Could not open the project-data folder: {error}"))
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_export_project_data_diagnostics(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    environment_id: String,
) -> Result<String, String> {
    crate::box_desktop_command(async move {
        let diagnostics =
            data_safety::project_data_diagnostics(backend.inner(), &environment_id).await?;
        let directory = state_dir(&app)?.join("diagnostics");
        fs::create_dir_all(&directory)
            .map_err(|error| format!("Could not create the diagnostics directory: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
                .map_err(|error| format!("Could not protect the diagnostics directory: {error}"))?;
        }
        let path = directory.join(format!("project-data-{}.json", uuid::Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(&diagnostics)
            .map_err(|error| format!("Could not encode project-data diagnostics: {error}"))?;
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&path)
            .map_err(|error| format!("Could not create project-data diagnostics: {error}"))?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|error| format!("Could not write project-data diagnostics: {error}"))?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub fn desktop_bridge_get_client_settings(
    app: AppHandle<DesktopRuntime>,
) -> Result<Option<Value>, String> {
    let path = client_settings_path(&app)?;
    read_json_file(&path).map(|value| value.map(normalize_client_settings_document))
}

#[tauri::command]
pub fn desktop_bridge_set_client_settings(
    app: AppHandle<DesktopRuntime>,
    settings: Value,
) -> Result<(), String> {
    let path = client_settings_path(&app)?;
    write_json_file(&path, &settings)
}

#[tauri::command]
pub fn desktop_bridge_get_connection_catalog(
    app: AppHandle<DesktopRuntime>,
    catalogs: State<'_, ConnectionCatalogCoordinator>,
) -> Result<Option<String>, String> {
    let path =
        connection_catalog_path(&app).map_err(|_| connection_catalog_command_error("load"))?;
    catalogs
        .read_with(|| read_connection_catalog_document(&path))
        .map_err(|_| connection_catalog_command_error("load"))
}

#[tauri::command]
pub fn desktop_bridge_set_connection_catalog(
    app: AppHandle<DesktopRuntime>,
    catalogs: State<'_, ConnectionCatalogCoordinator>,
    catalog: String,
) -> Result<bool, String> {
    let path =
        connection_catalog_path(&app).map_err(|_| connection_catalog_command_error("save"))?;
    catalogs
        .with_lock(|| write_connection_catalog_document(&path, &catalog))
        .map_err(|_| connection_catalog_command_error("save"))
}

#[tauri::command]
pub fn desktop_bridge_compare_and_set_connection_catalog(
    app: AppHandle<DesktopRuntime>,
    catalogs: State<'_, ConnectionCatalogCoordinator>,
    expected_catalog: Option<String>,
    next_catalog: String,
) -> Result<bool, String> {
    let path =
        connection_catalog_path(&app).map_err(|_| connection_catalog_command_error("update"))?;
    catalogs
        .compare_and_set_with(
            expected_catalog.as_deref(),
            &next_catalog,
            || read_connection_catalog_document(&path),
            |catalog| write_connection_catalog_document(&path, catalog).map(|_| ()),
        )
        .map_err(|_| connection_catalog_command_error("update"))
}

#[tauri::command]
pub fn desktop_bridge_compare_connection_catalog(
    app: AppHandle<DesktopRuntime>,
    catalogs: State<'_, ConnectionCatalogCoordinator>,
    expected_catalog: Option<String>,
) -> Result<bool, String> {
    let path =
        connection_catalog_path(&app).map_err(|_| connection_catalog_command_error("compare"))?;
    catalogs
        .compare_with(expected_catalog.as_deref(), || {
            read_connection_catalog_document(&path)
        })
        .map_err(|_| connection_catalog_command_error("compare"))
}

#[tauri::command]
pub fn desktop_bridge_clear_connection_catalog(
    app: AppHandle<DesktopRuntime>,
    catalogs: State<'_, ConnectionCatalogCoordinator>,
) -> Result<(), String> {
    let path =
        connection_catalog_path(&app).map_err(|_| connection_catalog_command_error("clear"))?;
    catalogs
        .with_lock(|| clear_connection_catalog_document(&path))
        .map_err(|_| connection_catalog_command_error("clear"))
}

#[tauri::command]
pub async fn desktop_bridge_fetch_environment_descriptor(
    http_base_url: String,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        remote_get_json(
            "fetch-environment-descriptor",
            http_base_url,
            "/.well-known/bibcode/environment",
            None,
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_bootstrap_ssh_bearer_session(
    http_base_url: String,
    credential: String,
    scopes: Option<Vec<String>>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        let client = remote_api_client()?;
        let mut form = vec![
            ("grant_type", AUTH_TOKEN_EXCHANGE_GRANT_TYPE.to_string()),
            ("subject_token", credential),
            (
                "subject_token_type",
                AUTH_ENVIRONMENT_BOOTSTRAP_TOKEN_TYPE.to_string(),
            ),
            ("requested_token_type", AUTH_ACCESS_TOKEN_TYPE.to_string()),
            ("client_label", "BiBCode Tauri Desktop".to_string()),
            ("client_device_type", "desktop".to_string()),
        ];
        // Without `scope` the exchange grants everything the bootstrap allows,
        // administrative scopes included; the renderer narrows it explicitly.
        if let Some(scopes) = scopes.filter(|scopes| !scopes.is_empty()) {
            form.push(("scope", scopes.join(" ")));
        }
        let response = client
            .post(environment_endpoint_url(&http_base_url, "/oauth/token")?)
            .form(&form)
            .send()
            .await
            .map_err(|error| bridge_error("Could not reach the environment API", error))?;
        remote_json_response("bootstrap-bearer-session", response).await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_fetch_ssh_session_state(
    http_base_url: String,
    bearer_token: String,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        remote_get_json(
            "fetch-session-state",
            http_base_url,
            "/api/auth/session",
            Some(bearer_token),
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_issue_ssh_web_socket_ticket(
    http_base_url: String,
    bearer_token: String,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        remote_post_json(
            "issue-websocket-ticket",
            http_base_url,
            "/api/auth/websocket-ticket",
            Some(bearer_token),
        )
        .await
    })
    .await
}

#[tauri::command]
pub fn desktop_bridge_get_server_exposure_state(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
) -> Result<Value, String> {
    read_desktop_settings(&app)
        .map(|settings| server_exposure_state(&settings, backend.current_run_config().as_ref()))
}

struct DesktopExposureOperations<'a> {
    app: &'a AppHandle<DesktopRuntime>,
    backend: &'a BackendSupervisor,
}

impl ExposureOperations for DesktopExposureOperations<'_> {
    fn native_exposure_available(&self) -> Result<bool, String> {
        read_desktop_settings(self.app).map(|settings| !settings.wsl_only)
    }

    fn persisted_mode(&self) -> Result<String, String> {
        read_desktop_settings(self.app).map(|settings| settings.server_exposure_mode)
    }

    fn persist_mode<'a>(&'a self, mode: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            update_desktop_settings(self.app, |settings| {
                settings.server_exposure_mode = mode.to_owned();
            })
            .map(|_| ())
        })
    }

    fn current_config(&self) -> Option<BackendRunConfig> {
        self.backend.current_run_config()
    }

    fn restart_with_mode<'a>(
        &'a self,
        mode: &'a str,
    ) -> BoxFuture<'a, Result<Option<BackendRunConfig>, String>> {
        Box::pin(async move {
            self.backend
                .restart_default_if_active_with_exposure(self.app.clone(), mode)
                .await
        })
    }

    fn sync_firewall(&self, enabled: bool) -> BoxFuture<'_, Result<(), String>> {
        // Inside the exposure lock nothing waits for a person.
        Box::pin(crate::firewall::sync_remote_access_rule(enabled, false))
    }

    fn stop_backend(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.backend.stop(BackendShutdownConfig::default()).await })
    }
}

trait WslOnlyTransitionOperations: ExposureOperations {
    fn persist_wsl_only(&self, enabled: bool) -> BoxFuture<'_, Result<(), String>>;
    fn restart_topology_local(&self) -> BoxFuture<'_, Result<(), String>>;
}

impl WslOnlyTransitionOperations for DesktopExposureOperations<'_> {
    fn persist_wsl_only(&self, enabled: bool) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            update_desktop_settings(self.app, |settings| {
                // The exposure mode is owned by the recover-local flow, which
                // the enable transition runs before this persists; writing it
                // here would duplicate that ownership.
                settings.wsl_only = enabled;
                if enabled {
                    settings.wsl_backend_enabled = true;
                }
            })
            .map(|_| ())
        })
    }

    fn restart_topology_local(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.backend
                .restart_default_if_active_with_exposure(self.app.clone(), "local-only")
                .await
                .map(|_| ())
        })
    }
}

async fn transition_wsl_only(
    operations: &impl WslOnlyTransitionOperations,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        recover_local(operations).await?;
    }
    operations.persist_wsl_only(enabled).await?;
    operations.restart_topology_local().await
}

#[tauri::command]
pub async fn desktop_bridge_apply_server_exposure(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    coordinator: State<'_, ServerExposureCoordinator>,
    desired: String,
    allow_elevation_prompt: Option<bool>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        let operations = DesktopExposureOperations {
            app: &app,
            backend: backend.inner(),
        };
        // Only a widen the person started in Share this host may raise the Windows prompt.
        let prompt_first = async {
            if allow_elevation_prompt == Some(true) {
                crate::firewall::sync_remote_access_rule(true, true).await
            } else {
                Ok(())
            }
        };
        let transition =
            apply_exposure_after(coordinator.inner(), &operations, &desired, prompt_first).await?;
        let settings = read_desktop_settings(&app)?;
        Ok(server_exposure_state(
            &settings,
            transition.current_config.as_ref(),
        ))
    })
    .await
}

/// Removed: BiBCode no longer manages Tailscale Serve. Kept registered so an older web
/// bundle gets the `tauri_capability_unsupported` payload the web bridge already treats as
/// unsupported, instead of an unknown-command error. It changes nothing, neither the desktop
/// settings nor Tailscale.
#[tauri::command]
pub fn desktop_bridge_set_tailscale_serve_enabled(_input: Value) -> Result<Value, Value> {
    Err(json!({
        "code": "tauri_capability_unsupported",
        "method": "setTailscaleServeEnabled",
        "capability": "Tailscale Serve management",
        "message": "setTailscaleServeEnabled was removed: BiBCode no longer manages Tailscale Serve.",
    }))
}

#[tauri::command]
pub fn desktop_bridge_get_wsl_state(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
) -> Result<Value, String> {
    read_desktop_settings(&app).map(|settings| wsl_state(&settings, &backend))
}

#[tauri::command]
pub async fn desktop_bridge_set_wsl_backend_enabled(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    coordinator: State<'_, ServerExposureCoordinator>,
    enabled: bool,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        coordinator
            .run_exclusive(async {
                let settings = update_desktop_settings(&app, |settings| {
                    settings.wsl_backend_enabled = enabled;
                    if !enabled {
                        settings.wsl_only = false;
                    }
                })?;
                backend
                    .restart_default_if_active_preserving_exposure(app.clone())
                    .await?;
                Ok(wsl_state(&settings, &backend))
            })
            .await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_set_wsl_distro(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    coordinator: State<'_, ServerExposureCoordinator>,
    distro: Option<String>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        coordinator
            .run_exclusive(async {
                let settings = update_desktop_settings(&app, |settings| {
                    settings.wsl_distro = normalize_wsl_distro(distro);
                })?;
                backend
                    .restart_default_if_active_preserving_exposure(app.clone())
                    .await?;
                Ok(wsl_state(&settings, &backend))
            })
            .await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_set_wsl_only(
    app: AppHandle<DesktopRuntime>,
    backend: State<'_, BackendSupervisor>,
    coordinator: State<'_, ServerExposureCoordinator>,
    enabled: bool,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        coordinator
            .run_exclusive(async {
                let operations = DesktopExposureOperations {
                    app: &app,
                    backend: backend.inner(),
                };
                transition_wsl_only(&operations, enabled).await?;
                let settings = read_desktop_settings(&app)?;
                Ok(wsl_state(&settings, &backend))
            })
            .await
    })
    .await
}

/// The Linux setting that disables GPU compositing (#411), with this launch's state.
#[cfg(target_os = "linux")]
fn linux_software_rendering_state(enabled: bool) -> Value {
    use crate::software_rendering::{
        Override, gpu_compositing_disabled, restart_applies, startup_decision, user_variables,
    };
    let decision = startup_decision();
    let user_variables: Vec<Value> = user_variables(&decision.set, |name| std::env::var_os(name))
        .into_iter()
        .map(|(name, value)| json!({ "name": name, "value": value.to_string_lossy() }))
        .collect();
    json!({
        "enabled": enabled,
        "override": decision.override_value.map(Override::as_str),
        "userVariables": user_variables,
        "gpuCompositingDisabled": gpu_compositing_disabled(|name| std::env::var_os(name)),
        "restartApplies": restart_applies(enabled, &decision, |name| {
            std::env::var_os(name).is_some()
        }),
    })
}

#[cfg(not(target_os = "linux"))]
fn linux_software_rendering_unsupported(method: &str) -> Value {
    json!({
        "code": "tauri_capability_unsupported",
        "method": method,
        "capability": "Linux software rendering",
        "message": format!("{method} is available on Linux only."),
    })
}

/// Saves the setting into `desktop-settings.json`; returns the stored value.
#[cfg(target_os = "linux")]
fn write_linux_software_rendering<R: Runtime>(
    app: &AppHandle<R>,
    enabled: bool,
) -> Result<bool, String> {
    let path = desktop_settings_path(app)?;
    // Only the one key changes, so a bad value or a key from another version survives.
    let document = crate::software_rendering::patch_setting(read_json_file(&path)?, enabled)?;
    write_json_file(&path, &document)?;
    Ok(enabled)
}

#[tauri::command]
pub fn desktop_bridge_get_linux_software_rendering(
    app: AppHandle<DesktopRuntime>,
) -> Result<Value, Value> {
    #[cfg(target_os = "linux")]
    return desktop_settings_path(&app)
        .and_then(|path| read_json_file(&path))
        .and_then(crate::software_rendering::stored_setting_for_settings)
        .map(linux_software_rendering_state)
        .map_err(Value::String);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        Err(linux_software_rendering_unsupported(
            "getLinuxSoftwareRendering",
        ))
    }
}

#[tauri::command]
pub async fn desktop_bridge_set_linux_software_rendering(
    app: AppHandle<DesktopRuntime>,
    coordinator: State<'_, ServerExposureCoordinator>,
    enabled: bool,
) -> Result<Value, Value> {
    crate::box_desktop_command(async move {
        #[cfg(target_os = "linux")]
        {
            coordinator
                .run_exclusive(async { write_linux_software_rendering(&app, enabled) })
                .await
                .map(linux_software_rendering_state)
                .map_err(Value::String)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (app, coordinator, enabled);
            Err(linux_software_rendering_unsupported(
                "setLinuxSoftwareRendering",
            ))
        }
    })
    .await
}

#[tauri::command]
pub fn desktop_bridge_get_update_state(
    app: AppHandle<DesktopRuntime>,
    updates: State<'_, DesktopUpdateManager>,
) -> Result<Value, String> {
    Ok(updates.state(&app))
}

fn dialog_file_path_to_string(path: tauri_plugin_dialog::FilePath) -> Result<String, String> {
    path.simplified()
        .into_path()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| bridge_error("Could not normalize the selected path", error))
}

/// Waits for a native dialog's answer without holding a thread of the async runtime. The
/// dialog plugin's `blocking_*` calls park their caller until the dialog closes: inside an
/// async command that is one of Tauri's runtime workers, and on the main thread it is the
/// whole UI. Tauri serves its protocol responses, a reloaded page's scripts included, from
/// those workers, so two dialogs left open on a four-core runner kept the next page from ever
/// loading (#177's Windows reload hang).
async fn await_dialog<T: Send + 'static>(
    open: impl FnOnce(Box<dyn FnOnce(T) + Send>),
) -> Result<T, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    open(Box::new(move |answer| {
        let _ = sender.send(answer);
    }));
    receiver
        .await
        .map_err(|_| "The dialog closed without an answer.".to_owned())
}

#[tauri::command]
pub async fn desktop_bridge_pick_folder(
    app: AppHandle<DesktopRuntime>,
    options: Option<Value>,
) -> Result<Option<String>, String> {
    crate::box_desktop_command(async move {
        let title = options
            .as_ref()
            .and_then(|value| value.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("Select Folder");

        let settings = read_desktop_settings(&app)?;
        let use_wsl = is_wsl_pick_folder_target(options.as_ref());
        let mut dialog = app.dialog().file().set_title(title);
        if let Some(default_path) =
            resolve_pick_folder_dialog_default_path(&app, &settings, options.as_ref())
        {
            dialog = dialog.set_directory(default_path);
        }

        let selected = await_dialog(|answer| dialog.pick_folder(answer))
            .await?
            .map(dialog_file_path_to_string)
            .transpose()?;

        Ok(selected.map(|path| {
            if use_wsl {
                wsl_unc_path_to_linux_path(&path).unwrap_or(path)
            } else {
                path
            }
        }))
    })
    .await
}

fn validate_diagnostic_archive_filename(filename: &str) -> Result<(), String> {
    let is_plain_name = !filename.is_empty()
        && filename.len() <= 255
        && !filename.contains(['/', '\\'])
        && Path::new(filename)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("zip"));
    if is_plain_name {
        Ok(())
    } else {
        Err("Diagnostic archive filename must be a plain .zip filename.".to_owned())
    }
}

fn validate_diagnostic_archive_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_DIAGNOSTIC_ARCHIVE_BYTES {
        return Err("Diagnostic archive exceeds the desktop save limit.".to_owned());
    }
    if !bytes.starts_with(b"PK") {
        return Err("Diagnostic archive is not a ZIP file.".to_owned());
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_bridge_save_diagnostic_logs(
    app: AppHandle<DesktopRuntime>,
    filename: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    crate::box_desktop_command(async move {
        validate_diagnostic_archive_filename(&filename)?;
        validate_diagnostic_archive_bytes(&bytes)?;

        let mut dialog = app
            .dialog()
            .file()
            .set_title("Save diagnostic logs")
            .set_file_name(filename)
            .add_filter("ZIP archive", &["zip"]);
        if let Ok(download_dir) = app.path().download_dir() {
            dialog = dialog.set_directory(download_dir);
        }

        let Some(selected) = await_dialog(|answer| dialog.save_file(answer)).await? else {
            return Ok(None);
        };
        let path = selected.simplified().into_path().map_err(|error| {
            bridge_error("Could not normalize the diagnostic archive path", error)
        })?;
        fs::write(&path, bytes)
            .map_err(|error| bridge_error("Could not save diagnostic logs", error))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

/// The largest text `desktop_bridge_save_text_file` writes.
const MAX_SAVED_TEXT_BYTES: usize = 8 * 1024 * 1024;

/// Checks the web's suggested name and contents, and returns the name's extension for the
/// dialog filter. The name cannot carry a directory, so only the dialog picks where it goes.
fn validate_saved_text(suggested_name: &str, contents: &str) -> Result<String, String> {
    let plain = !suggested_name.is_empty()
        && suggested_name.len() <= 255
        && !suggested_name.contains(['/', '\\'])
        && !suggested_name.chars().any(char::is_control);
    let extension = Path::new(suggested_name)
        .extension()
        .and_then(|extension| extension.to_str())
        .filter(|extension| !extension.is_empty());
    let Some(extension) = extension.filter(|_| plain) else {
        return Err("The file name must be a plain name with an extension.".to_owned());
    };
    if contents.len() > MAX_SAVED_TEXT_BYTES {
        return Err("The file is larger than the desktop save limit.".to_owned());
    }
    Ok(extension.to_owned())
}

/// Writes `contents` where `choose` says. `None` from `choose` means the person cancelled.
async fn save_text_to_chosen_path(
    choose: impl std::future::Future<Output = Result<Option<PathBuf>, String>>,
    contents: &str,
) -> Result<Option<String>, String> {
    let Some(path) = choose.await? else {
        return Ok(None);
    };
    fs::write(&path, contents).map_err(|error| {
        tracing::warn!(%error, "could not save a text file the person chose");
        bridge_error("Could not save the file", error)
    })?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn desktop_bridge_save_text_file(
    app: AppHandle<DesktopRuntime>,
    suggested_name: String,
    contents: String,
) -> Result<Option<String>, String> {
    crate::box_desktop_command(async move {
        let extension = validate_saved_text(&suggested_name, &contents)?;
        // End-to-end builds only: replaces the native picker, which WebDriver cannot drive. A release
        // build compiles without the feature, so no variable can redirect a write there.
        #[cfg(feature = "desktop-e2e")]
        if let Some(path) = std::env::var_os("BIBCODE_E2E_SAVE_TEXT_PATH") {
            return save_text_to_chosen_path(async { Ok(Some(PathBuf::from(path))) }, &contents)
                .await;
        }
        let mut dialog = app
            .dialog()
            .file()
            .set_title("Save file")
            .set_file_name(&suggested_name)
            .add_filter(extension.to_uppercase(), &[extension.as_str()]);
        if let Ok(download_dir) = app.path().download_dir() {
            dialog = dialog.set_directory(download_dir);
        }
        save_text_to_chosen_path(
            async move {
                let Some(selected) = await_dialog(|answer| dialog.save_file(answer)).await? else {
                    return Ok(None);
                };
                selected
                    .simplified()
                    .into_path()
                    .map(Some)
                    .map_err(|error| bridge_error("Could not normalize the chosen path", error))
            },
            &contents,
        )
        .await
    })
    .await
}

/// The web's answer to a close or quit request (R62).
#[tauri::command]
pub fn desktop_bridge_reply_close_request(
    guard: State<'_, CloseGuard>,
    request_id: u64,
    reply: CloseReply,
) {
    guard.reply(request_id, reply, std::time::Instant::now());
}

fn validate_transfer_url(url: &str) -> Result<reqwest::Url, String> {
    let parsed =
        reqwest::Url::parse(url).map_err(|error| bridge_error("Transfer URL is invalid", error))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(format!("Transfer URL scheme '{other}' is not allowed.")),
    }
}

/// The tail `desktop_bridge_download_to_folder` gives its partial files.
const DOWNLOAD_PARTIAL_SUFFIX: &str = "bibcode-download.part";

/// One path component may hold 255 bytes on every filesystem BiBCode supports.
const MAX_PATH_COMPONENT_BYTES: usize = bibcode_server::transfer::upload::MAX_PATH_COMPONENT_BYTES;

/// The longest tail still treated as an extension worth preserving when a name is shortened.
/// Past this it is not an extension, it is the name.
const MAX_KEPT_EXTENSION_BYTES: usize = 16;

/// The name this host will write to its own disk.
///
/// A download name comes from the *server's* filesystem, which may be a Linux one holding a file
/// legitimately called `report:v2.txt` or `nul`. Refusing to save it would leave the user with an
/// error they cannot act on -- they cannot rename a remote file from a save dialog -- so a
/// Windows host renames instead: the file still arrives, under a name Windows can store. Only the
/// rules that hold everywhere (a plain, non-empty, control-free name that fits a path component)
/// can refuse the download, because those signal a bad name rather than an unportable one.
fn validate_download_file_name(name: &str) -> Result<String, String> {
    download_file_name_for(name, cfg!(windows))
}

/// [`validate_download_file_name`] with the host decision made explicit, so both branches are
/// reachable from a test whatever the host running it.
fn download_file_name_for(name: &str, windows_rules: bool) -> Result<String, String> {
    // Length never refuses a download: an over-long name is shortened below, because the name
    // came from the server's filesystem and the user has no way to change it. Only a name that
    // is not a plain file name at all -- empty, `.`/`..`, a separator, a control byte -- refuses,
    // because that means something is wrong rather than merely unportable.
    if !bibcode_server::transfer::upload::is_plain_transfer_file_name(name, usize::MAX, false) {
        return Err(
            "Download file name must be a plain file name: no / or \\ and no control characters."
                .to_owned(),
        );
    }
    // Shortened before the Windows rewrite so the extension survives it; the rewrite re-applies
    // the component budget itself, because its device prefix is the one step that lengthens.
    let fitted = fit_within_component(name);
    Ok(if windows_rules {
        windows_safe_file_name(&fitted, MAX_PATH_COMPONENT_BYTES)
    } else {
        fitted
    })
}

/// One path component may hold 255 bytes, so a longer name is shortened to fit rather than
/// refused. The extension is kept when there is a plausible one, so the saved file still opens
/// with the application the user expects; the "Download saved" toast reports the path written.
fn fit_within_component(name: &str) -> String {
    if name.len() <= MAX_PATH_COMPONENT_BYTES {
        return name.to_owned();
    }
    let extension = name
        .rfind('.')
        .filter(|dot| *dot > 0)
        .map(|dot| &name[dot..])
        .filter(|extension| extension.len() <= MAX_KEPT_EXTENSION_BYTES)
        .unwrap_or("");
    let stem = &name[..name.len() - extension.len()];
    let kept = bibcode_server::transfer::upload::truncate_on_char_boundary(
        stem,
        MAX_PATH_COMPONENT_BYTES - extension.len(),
    );
    format!("{kept}{extension}")
}

/// Rewrites a name a Windows filesystem cannot store into the closest one it can: the characters
/// Windows forbids become `_`, trailing dots and spaces go (Windows would strip them anyway), and
/// a reserved device name gains a `_` prefix so `NUL` saves as `_NUL` rather than vanishing into
/// the device.
fn windows_safe_file_name(name: &str, max_bytes: usize) -> String {
    let replaced: String = name
        .chars()
        .map(|character| {
            if bibcode_server::transfer::upload::WINDOWS_FORBIDDEN_CHARACTERS.contains(&character) {
                '_'
            } else {
                character
            }
        })
        .collect();
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    let mut safe = trimmed.to_owned();
    if bibcode_server::transfer::upload::is_windows_device_name(&safe) {
        safe.insert(0, '_');
    }
    // The device prefix is the one step that can lengthen the name, so the budget is re-applied;
    // trimming again keeps a cut that lands after a dot from reintroducing a trailing one.
    let fitted = bibcode_server::transfer::upload::truncate_on_char_boundary(&safe, max_bytes)
        .trim_end_matches(['.', ' ']);
    if fitted.is_empty() {
        "download".to_owned()
    } else {
        fitted.to_owned()
    }
}

/// Builds an HTTP client for the download/upload transfer commands. These
/// streams can run for as long as the transfer takes, so only the initial
/// connection is bounded; an overall request timeout would abort large
/// in-flight transfers.
fn transfer_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|error| bridge_error("Could not create the transfer HTTP client", error))
}

/// Reserves a collision-free destination path for `file_name` inside
/// `directory` by atomically creating the file (`name`, then `name (2).ext`,
/// `name (3).ext`, ...) with `create_new`, which fails rather than silently
/// overwriting an existing or concurrently reserved path. The caller renames
/// the finished download over the returned (now-existing, empty) path.
fn unique_destination(directory: &Path, file_name: &str) -> Result<PathBuf, String> {
    let (stem, extension) = match file_name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem.to_owned(), format!(".{extension}")),
        _ => (file_name.to_owned(), String::new()),
    };
    let mut candidate = directory.join(file_name);
    let mut index = 2u32;
    loop {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(_) => return Ok(candidate),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                candidate = directory.join(format!("{stem} ({index}){extension}"));
                index += 1;
            }
            Err(error) => {
                return Err(bridge_error(
                    "Could not reserve the download destination",
                    error,
                ));
            }
        }
    }
}

#[tauri::command]
pub async fn desktop_bridge_pick_files(
    app: AppHandle<DesktopRuntime>,
    options: Option<Value>,
) -> Result<Vec<String>, String> {
    crate::box_desktop_command(async move {
        let title = options
            .as_ref()
            .and_then(|value| value.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("Select files to upload");
        let dialog = app.dialog().file().set_title(title);
        let selected = await_dialog(|answer| dialog.pick_files(answer))
            .await?
            .unwrap_or_default();
        selected
            .into_iter()
            .map(dialog_file_path_to_string)
            .collect()
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_download_to_folder(
    url: String,
    directory: String,
    file_name: String,
) -> Result<String, String> {
    crate::box_desktop_command(async move {
        let url = validate_transfer_url(&url)?;
        // A Windows host may have renamed the file to something it can store; everything below uses
        // the name that will actually be written.
        let file_name = validate_download_file_name(&file_name)?;
        let directory = PathBuf::from(directory);
        if !directory.is_dir() {
            return Err("Download folder does not exist.".to_owned());
        }
        let mut response = transfer_http_client()?
            .get(url)
            .send()
            .await
            .map_err(|error| {
                let error = error.without_url();
                tracing::warn!(?error, "desktop download request failed");
                format!("Download request failed: {error}. Check the connection and try again.")
            })?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            tracing::warn!(status, "desktop download request was refused");
            // Error bodies can come from proxies too. Bound the read, display only JSON messages,
            // and never put the signed URL or an arbitrary HTML response in diagnostics.
            let message = tokio::time::timeout(Duration::from_secs(5), async {
                let mut body = Vec::new();
                while let Some(chunk) = response.chunk().await.ok()? {
                    if body.len() + chunk.len() > 16 * 1024 {
                        return None;
                    }
                    body.extend_from_slice(&chunk);
                }
                let body: Value = serde_json::from_slice(&body).ok()?;
                let message = body.get("message")?.as_str()?.trim();
                (!message.is_empty()).then(|| message.chars().take(1024).collect::<String>())
            })
            .await
            .ok()
            .flatten();
            let recovery = match status {
                401 | 403 => "Reconnect to this environment and try again.",
                404 => "Refresh Files and try again.",
                413 => "Download a smaller subfolder instead.",
                _ => "Try again. If it keeps failing, check the server diagnostics.",
            };
            return Err(format!(
                "Download failed with HTTP {status}. {}{recovery}",
                message.map_or_else(String::new, |message| format!("{message} ")),
            ));
        }
        // The partial-name shape and its stem budget both come from the server crate, so the two
        // sides of a transfer cannot drift into writing different partials.
        let partial = directory.join(
            bibcode_server::transfer::upload::partial_transfer_file_name(
                &file_name,
                DOWNLOAD_PARTIAL_SUFFIX,
            ),
        );
        let mut file = tokio::fs::File::create(&partial).await.map_err(|error| {
            tracing::warn!(%error, "could not create desktop download file");
            bridge_error("Could not create the download file", error)
        })?;
        let mut stream = response.bytes_stream();
        let outcome: Result<(), String> = async {
            use futures_util::StreamExt as _;
            use tokio::io::AsyncWriteExt as _;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|error| {
                    format!(
                        "Download stream failed: {}. Check the connection and try again. If it keeps failing, check the server diagnostics.",
                        error.without_url(),
                    )
                })?;
                file.write_all(&chunk)
                    .await
                    .map_err(|error| bridge_error("Could not write the download file", error))?;
            }
            file.flush()
                .await
                .map_err(|error| bridge_error("Could not finish the download file", error))
        }
        .await;
        drop(file);
        if let Err(error) = outcome {
            tracing::warn!(%error, "desktop download failed before completion");
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(error);
        }
        let destination = match unique_destination(&directory, &file_name) {
            Ok(destination) => destination,
            Err(error) => {
                tracing::warn!(%error, "could not reserve desktop download destination");
                let _ = tokio::fs::remove_file(&partial).await;
                return Err(error);
            }
        };
        if let Err(error) = tokio::fs::rename(&partial, &destination).await {
            tracing::warn!(%error, "could not place desktop download file");
            let _ = tokio::fs::remove_file(&partial).await;
            let _ = tokio::fs::remove_file(&destination).await;
            return Err(bridge_error("Could not place the download file", error));
        }
        Ok(destination.to_string_lossy().into_owned())
    })
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadFileOutcome {
    pub status: u16,
    pub body: String,
}

#[tauri::command]
pub async fn desktop_bridge_upload_file(
    url: String,
    path: String,
) -> Result<UploadFileOutcome, String> {
    crate::box_desktop_command(async move {
        let url = validate_transfer_url(&url)?;
        let file = tokio::fs::File::open(&path)
            .await
            .map_err(|error| bridge_error("Could not open the file to upload", error))?;
        let length = file
            .metadata()
            .await
            .map_err(|error| bridge_error("Could not read the file to upload", error))?
            .len();
        let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(file));
        let response = transfer_http_client()?
            .post(url)
            .header(reqwest::header::CONTENT_LENGTH, length)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .send()
            .await
            .map_err(|error| bridge_error("Upload request failed", error))?;
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        Ok(UploadFileOutcome { status, body })
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_confirm(
    app: AppHandle<DesktopRuntime>,
    message: String,
) -> Result<bool, String> {
    crate::box_desktop_command(async move {
        let dialog = app
            .dialog()
            .message(message)
            .title("BiBCode")
            .buttons(MessageDialogButtons::OkCancel);
        await_dialog(|answer| dialog.show(answer)).await
    })
    .await
}

#[tauri::command]
pub fn desktop_bridge_open_external(
    app: AppHandle<DesktopRuntime>,
    url: String,
) -> Result<bool, String> {
    let parsed = url::Url::parse(&url).map_err(|error| error.to_string())?;
    match parsed.scheme() {
        "http" | "https" => app
            .opener()
            .open_url(parsed.as_str(), None::<&str>)
            .map(|_| true)
            .map_err(|error| error.to_string()),
        _ => Ok(false),
    }
}

#[tauri::command]
pub fn desktop_bridge_open_in_file_manager(
    app: AppHandle<DesktopRuntime>,
    path: String,
    is_directory: bool,
) -> Result<(), String> {
    if is_directory {
        app.opener().open_path(path, None::<&str>)
    } else {
        app.opener().reveal_item_in_dir(path)
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn desktop_bridge_discover_ssh_hosts(
    app: AppHandle<DesktopRuntime>,
) -> Result<Vec<Value>, String> {
    // Mock apps must never fall back to the host's SSH directory. Reuse the
    // required per-app isolated root, including its fail-closed missing fixture.
    #[cfg(test)]
    let home_dir = Some(crate::config::base_dir(&app)?.join("home"));
    #[cfg(not(test))]
    let home_dir = app.path().home_dir().ok().or_else(default_home_dir);
    discover_ssh_hosts(home_dir)
        .map(|hosts| hosts.into_iter().map(|host| host.to_value()).collect())
}

#[tauri::command]
pub async fn desktop_bridge_ensure_ssh_environment(
    app: AppHandle<DesktopRuntime>,
    ssh: State<'_, SshEnvironmentManager>,
    prompts: State<'_, SshPasswordPromptManager>,
    target: SshEnvironmentTarget,
    options: Option<SshEnvironmentEnsureOptions>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        let bootstrap = ssh
            .ensure_environment(&app, &prompts, target, options)
            .await?;
        serde_json::to_value(bootstrap)
            .map_err(|error| bridge_error("Could not encode SSH environment bootstrap", error))
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_disconnect_ssh_environment(
    app: AppHandle<DesktopRuntime>,
    ssh: State<'_, SshEnvironmentManager>,
    prompts: State<'_, SshPasswordPromptManager>,
    target: SshEnvironmentTarget,
) -> Result<(), String> {
    crate::box_desktop_command(
        async move { ssh.disconnect_environment(&app, &prompts, target).await },
    )
    .await
}

#[tauri::command]
pub async fn desktop_bridge_ssh_forward(
    app: AppHandle<DesktopRuntime>,
    ssh: State<'_, SshEnvironmentManager>,
    prompts: State<'_, SshPasswordPromptManager>,
    target: SshEnvironmentTarget,
    remote_port: u16,
    preferred_local_port: Option<u16>,
) -> Result<u16, String> {
    crate::box_desktop_command(async move {
        ssh.ensure_port_forward(&app, &prompts, target, remote_port, preferred_local_port)
            .await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_release_ssh_forward(
    ssh: State<'_, SshEnvironmentManager>,
    target: SshEnvironmentTarget,
    remote_port: u16,
) -> Result<(), String> {
    crate::box_desktop_command(async move { ssh.release_port_forward(target, remote_port).await })
        .await
}

#[tauri::command]
pub fn desktop_bridge_resolve_ssh_password_prompt(
    prompts: State<'_, SshPasswordPromptManager>,
    request_id: String,
    password: Option<String>,
) -> Result<(), String> {
    prompts
        .resolve(SshPasswordPromptResolution {
            request_id,
            password,
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn desktop_bridge_get_advertised_endpoints(
    backend: State<'_, BackendSupervisor>,
) -> Result<Vec<Value>, String> {
    crate::box_desktop_command(async move {
        let Some(config) = backend.current_run_config() else {
            return Ok(Vec::new());
        };
        let network_addresses = match enumerate_system_advertised_addresses() {
            Ok(addresses) => addresses,
            Err(error) => {
                tracing::warn!(%error, "native advertised endpoint enumeration failed");
                Vec::new()
            }
        };
        let mut endpoints = advertised_endpoints_for_config(&config, &network_addresses)?;
        endpoints.extend(tailscale_advertised_endpoints_for_config(&config).await?);
        Ok(endpoints)
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_set_theme(
    app: AppHandle<DesktopRuntime>,
    theme: String,
) -> Result<(), String> {
    crate::box_desktop_command(async move {
        let native_theme = desktop_theme_to_tauri_theme(&theme)?;
        #[cfg(target_os = "linux")]
        let theme_state = app.state::<crate::linux_theme::LinuxThemeState>();
        #[cfg(target_os = "linux")]
        let _request = theme_state.request_lock.lock().await;
        #[cfg(target_os = "linux")]
        theme_state.remember(native_theme);

        #[cfg(target_os = "linux")]
        let native_theme = match native_theme {
            Some(theme) => Some(theme),
            None => {
                // Tao's SetTheme(None) forces light. Query the portal directly on a
                // worker: a window theme getter would dispatch that blocking read
                // back to the main thread and would need its explicit theme cleared.
                #[cfg(test)]
                let reader = app
                    .try_state::<TestSystemThemeReader>()
                    .ok_or("mock Tauri apps must install an isolated system theme reader")?
                    .0
                    .clone();
                #[cfg(test)]
                let system_theme = crate::linux_theme::read_system_theme_with(move || reader())
                    .await
                    .map_err(|error| {
                        bridge_error("Could not update the Tauri window theme", error)
                    })?;
                #[cfg(not(test))]
                let system_theme =
                    crate::linux_theme::read_system_theme()
                        .await
                        .map_err(|error| {
                            bridge_error("Could not update the Tauri window theme", error)
                        })?;
                Some(crate::linux_theme::resolve_theme_to_apply(
                    native_theme,
                    system_theme,
                ))
            }
        };
        for window in app.windows().values() {
            window
                .set_theme(native_theme)
                .map_err(|error| bridge_error("Could not update the Tauri window theme", error))?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_show_context_menu(
    app: AppHandle<DesktopRuntime>,
    context_menus: State<'_, NativeContextMenuManager>,
    items: Vec<Value>,
    position: Option<ContextMenuPosition>,
) -> Result<Option<String>, String> {
    crate::box_desktop_command(async move {
        let request = context_menu_request_from_values(items);
        if !context_menu_request_has_selectable_items(&request) {
            return Ok(None);
        }

        let Some(window) = crate::window::main_window(&app) else {
            return Ok(None);
        };
        let ticket = context_menus.begin(&request)?;
        if let Err(error) = show_native_context_menu(&window, &request, position) {
            context_menus.cancel(&ticket.request_id);
            return Err(error);
        }

        Ok(context_menus.finish_after_popup(ticket).await)
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_write_clipboard_image(
    app: AppHandle<DesktopRuntime>,
    input: crate::clipboard_image::ClipboardImageInput,
) -> Result<(), String> {
    crate::box_desktop_command(async move {
        crate::clipboard_image::write_clipboard_image(app, input).await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_write_clipboard_text(
    app: AppHandle<DesktopRuntime>,
    text: String,
) -> Result<(), String> {
    crate::box_desktop_command(async move {
        crate::clipboard_text::write_clipboard_text(app, text).await
    })
    .await
}

#[tauri::command]
pub async fn desktop_bridge_read_clipboard_text(
    app: AppHandle<DesktopRuntime>,
) -> Result<String, String> {
    crate::box_desktop_command(async move { crate::clipboard_text::read_clipboard_text(app).await })
        .await
}

#[tauri::command]
pub async fn desktop_bridge_check_for_update(
    app: AppHandle<DesktopRuntime>,
    updates: State<'_, DesktopUpdateManager>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move { Ok(updates.check_for_update(app).await) }).await
}

#[tauri::command]
pub async fn desktop_bridge_download_update(
    app: AppHandle<DesktopRuntime>,
    updates: State<'_, DesktopUpdateManager>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move { Ok(updates.download_update(app).await) }).await
}

#[tauri::command]
pub async fn desktop_bridge_install_update(
    app: AppHandle<DesktopRuntime>,
    updates: State<'_, DesktopUpdateManager>,
    backend: State<'_, BackendSupervisor>,
    input: Option<DesktopUpdateInstallInput>,
) -> Result<Value, String> {
    crate::box_desktop_command(async move {
        Ok(updates
            .install_update(&app, backend.inner(), input.unwrap_or_default())
            .await)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::{BackendUnavailableEnvironment, WslCommandResolver};
    use std::future::Future;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{
        Arc, Barrier, Mutex,
        atomic::{AtomicUsize, Ordering as AtomicOrdering},
        mpsc,
    };
    use std::time::{SystemTime, UNIX_EPOCH};

    #[tokio::test]
    async fn save_text_file_writes_the_contents_to_the_chosen_path() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("mine.theme.json");
        let chosen = path.clone();
        let saved = save_text_to_chosen_path(async move { Ok(Some(chosen)) }, "{\"id\":\"mine\"}")
            .await
            .unwrap();
        assert_eq!(saved, Some(path.to_string_lossy().into_owned()));
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\"id\":\"mine\"}");
    }

    #[tokio::test]
    async fn save_text_file_returns_none_when_cancelled() {
        let temp = tempfile::tempdir().unwrap();
        let saved = save_text_to_chosen_path(async { Ok(None) }, "contents")
            .await
            .unwrap();
        assert_eq!(saved, None);
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn save_text_file_reports_a_failed_write() {
        let temp = tempfile::tempdir().unwrap();
        // A directory cannot be written as a file.
        let chosen = temp.path().to_path_buf();
        let error = save_text_to_chosen_path(async move { Ok(Some(chosen)) }, "contents")
            .await
            .unwrap_err();
        assert!(error.starts_with("Could not save the file: "), "{error}");
    }

    #[test]
    fn save_text_file_accepts_only_plain_names_with_an_extension() {
        assert_eq!(
            validate_saved_text("mine.theme.json", "{}").unwrap(),
            "json"
        );
        assert_eq!(validate_saved_text("plan.md", "# Plan").unwrap(), "md");
        for name in [
            "",
            "../plan.md",
            "dir/plan.md",
            "dir\\plan.md",
            "plan",
            "plan.",
            "a\u{7}.md",
        ] {
            assert!(validate_saved_text(name, "x").is_err(), "{name:?}");
        }
        assert!(validate_saved_text(&format!("{}.md", "a".repeat(253)), "x").is_err());
        assert!(validate_saved_text("big.md", &"x".repeat(MAX_SAVED_TEXT_BYTES + 1)).is_err());
    }

    #[derive(Default)]
    struct FakeWslOnlyTransitionState {
        calls: Vec<String>,
        current_config: Option<BackendRunConfig>,
    }

    #[derive(Clone, Default)]
    struct FakeWslOnlyTransitionOperations {
        state: Arc<Mutex<FakeWslOnlyTransitionState>>,
    }

    impl FakeWslOnlyTransitionOperations {
        fn with_current_mode(mode: &str) -> Self {
            let operations = Self::default();
            operations.state.lock().expect("fake state").current_config =
                Some(test_backend_config_for_exposure(mode));
            operations
        }

        fn calls(&self) -> Vec<String> {
            self.state.lock().expect("fake state").calls.clone()
        }
    }

    impl ExposureOperations for FakeWslOnlyTransitionOperations {
        fn native_exposure_available(&self) -> Result<bool, String> {
            Ok(true)
        }

        fn persisted_mode(&self) -> Result<String, String> {
            Ok("network-accessible".to_owned())
        }

        fn persist_mode<'a>(&'a self, mode: &'a str) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                self.state
                    .lock()
                    .expect("fake state")
                    .calls
                    .push(format!("persist:{mode}"));
                Ok(())
            })
        }

        fn current_config(&self) -> Option<BackendRunConfig> {
            let mut state = self.state.lock().expect("fake state");
            state.calls.push("verify:local-only".to_owned());
            state.current_config.clone()
        }

        fn restart_with_mode<'a>(
            &'a self,
            mode: &'a str,
        ) -> BoxFuture<'a, Result<Option<BackendRunConfig>, String>> {
            Box::pin(async move {
                let config = test_backend_config_for_exposure(mode);
                let mut state = self.state.lock().expect("fake state");
                state.calls.push(format!("restart-native:{mode}"));
                state.current_config = Some(config.clone());
                Ok(Some(config))
            })
        }

        fn sync_firewall(&self, enabled: bool) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.state
                    .lock()
                    .expect("fake state")
                    .calls
                    .push(format!("firewall:{enabled}"));
                Ok(())
            })
        }

        fn stop_backend(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.state
                    .lock()
                    .expect("fake state")
                    .calls
                    .push("stop".to_owned());
                Ok(())
            })
        }
    }

    impl WslOnlyTransitionOperations for FakeWslOnlyTransitionOperations {
        fn persist_wsl_only(&self, enabled: bool) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.state
                    .lock()
                    .expect("fake state")
                    .calls
                    .push(format!("persist-wsl-only:{enabled}"));
                Ok(())
            })
        }

        fn restart_topology_local(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.state
                    .lock()
                    .expect("fake state")
                    .calls
                    .push("restart-topology:local-only".to_owned());
                Ok(())
            })
        }
    }

    fn test_backend_config_for_exposure(mode: &str) -> BackendRunConfig {
        let wide = mode == "network-accessible";
        BackendRunConfig {
            environment_id: "primary".to_owned(),
            label: "Local".to_owned(),
            running_distro: None,
            port: 13773,
            bind_host: if wide { "0.0.0.0" } else { "127.0.0.1" }.to_owned(),
            local_host: "127.0.0.1".to_owned(),
            desktop_bootstrap_token: "desktop-token".to_owned(),
            server_exposure_mode: mode.to_owned(),
            endpoint_url: wide.then(|| "http://192.168.1.25:13773".to_owned()),
            advertised_host: wide.then(|| "192.168.1.25".to_owned()),
        }
    }

    #[tokio::test]
    async fn entering_wsl_only_recovers_native_exposure_before_switching_topology() {
        let operations = FakeWslOnlyTransitionOperations::with_current_mode("network-accessible");

        transition_wsl_only(&operations, true)
            .await
            .expect("WSL-only transition should succeed");

        assert_eq!(
            operations.calls(),
            [
                "persist:local-only",
                "restart-native:local-only",
                "firewall:false",
                "verify:local-only",
                "persist-wsl-only:true",
                "restart-topology:local-only",
            ]
        );
        assert!(
            !operations
                .calls()
                .iter()
                .any(|call| call == "restart-native:network-accessible")
        );
    }

    #[tokio::test]
    async fn leaving_wsl_only_restarts_the_native_topology_explicitly_local_only() {
        let operations = FakeWslOnlyTransitionOperations::default();

        transition_wsl_only(&operations, false)
            .await
            .expect("native transition should succeed");

        assert_eq!(
            operations.calls(),
            ["persist-wsl-only:false", "restart-topology:local-only"]
        );
    }

    #[test]
    fn pick_folder_command_is_async() {
        fn assert_async_command<Command, CommandFuture>(_: Command)
        where
            Command: Fn(AppHandle<DesktopRuntime>, Option<Value>) -> CommandFuture,
            CommandFuture: Future<Output = Result<Option<String>, String>> + Send,
        {
        }

        assert_async_command(desktop_bridge_pick_folder);
    }

    #[test]
    fn diagnostic_archive_filename_accepts_only_plain_zip_names() {
        assert!(validate_diagnostic_archive_filename("bibcode-diagnostics-20260716.zip").is_ok());
        assert!(validate_diagnostic_archive_filename("../diagnostics.zip").is_err());
        assert!(validate_diagnostic_archive_filename("diagnostics.txt").is_err());
    }

    #[test]
    fn diagnostic_archive_bytes_require_a_bounded_zip_payload() {
        assert!(validate_diagnostic_archive_bytes(b"PK\x03\x04archive").is_ok());
        assert!(validate_diagnostic_archive_bytes(b"not a zip").is_err());
        assert!(
            validate_diagnostic_archive_bytes(&vec![0_u8; MAX_DIAGNOSTIC_ARCHIVE_BYTES + 1])
                .is_err()
        );
    }

    #[test]
    fn transfer_urls_must_be_http_or_https() {
        assert!(validate_transfer_url("https://host:3773/api/transfers/a.b").is_ok());
        assert!(validate_transfer_url("http://127.0.0.1:3773/api/transfers/a.b").is_ok());
        assert!(validate_transfer_url("file:///etc/passwd").is_err());
        assert!(validate_transfer_url("not a url").is_err());
    }

    #[test]
    fn download_file_names_must_be_plain_on_every_host() {
        for good in [
            "src.zip",
            ".gitignore",
            "a b.txt",
            "CONTACTS.txt",
            "COM0.zip",
            // Past what a partial name can echo, but a perfectly good name to save under.
            &format!("{}.txt", "x".repeat(196)),
            &"x".repeat(MAX_PATH_COMPONENT_BYTES),
        ] {
            for windows_rules in [false, true] {
                assert_eq!(
                    download_file_name_for(good, windows_rules).as_deref(),
                    Ok(good),
                    "{good} ({windows_rules})"
                );
            }
        }
        // Only a name that is not a plain file name anywhere refuses the download. Length is
        // never a refusal; see the shortening test below.
        for bad in ["", ".", "..", "a/b", "a\\b", "a\0b", "a\nb"] {
            for windows_rules in [false, true] {
                assert!(
                    download_file_name_for(bad, windows_rules).is_err(),
                    "{bad:?} ({windows_rules})"
                );
            }
        }
    }

    #[test]
    fn an_over_long_download_name_is_shortened_rather_than_refused() {
        // The name comes from the server's filesystem, so the user cannot shorten it; refusing
        // would strand the file. The partial sibling is sized by the shared builder, so only the
        // saved name has to fit here.
        for (name, expected_extension) in [
            (format!("{}.txt", "x".repeat(296)), ".txt"),
            (format!("{}.tar.gz", "\u{2603}".repeat(100)), ".gz"),
            // No plausible extension: the whole name is stem.
            ("x".repeat(300), ""),
            (format!(".{}", "x".repeat(299)), ""),
        ] {
            for windows_rules in [false, true] {
                let saved = download_file_name_for(&name, windows_rules)
                    .expect("an over-long name is shortened, not refused");
                assert!(
                    saved.len() <= MAX_PATH_COMPONENT_BYTES,
                    "{saved} ({windows_rules})"
                );
                assert!(
                    saved.ends_with(expected_extension),
                    "{saved} ({windows_rules})"
                );
                assert!(!saved.is_empty(), "{name} ({windows_rules})");
                let partial = bibcode_server::transfer::upload::partial_transfer_file_name(
                    &saved,
                    DOWNLOAD_PARTIAL_SUFFIX,
                );
                assert!(
                    partial.len() <= MAX_PATH_COMPONENT_BYTES,
                    "{partial} ({windows_rules})"
                );
            }
        }
    }

    #[test]
    fn a_windows_host_renames_an_unstorable_download_instead_of_refusing_it() {
        // These are legal names on the Linux or macOS workspace the file came from. A POSIX host
        // saves them verbatim; a Windows host saves the file under a name Windows can store,
        // because the user cannot rename a remote file from a save dialog.
        for (name, windows_name) in [
            ("report:v2.txt", "report_v2.txt"),
            ("a<b>c|d?e*f\"g.txt", "a_b_c_d_e_f_g.txt"),
            ("notes.", "notes"),
            ("notes ", "notes"),
            ("...", "download"),
            ("NUL", "_NUL"),
            ("con.txt", "_con.txt"),
            ("COM1", "_COM1"),
            ("lpt9.log", "_lpt9.log"),
        ] {
            assert_eq!(
                download_file_name_for(name, false).as_deref(),
                Ok(name),
                "{name:?} is a legal POSIX name"
            );
            assert_eq!(
                download_file_name_for(name, true).as_deref(),
                Ok(windows_name),
                "{name:?} on Windows"
            );
        }
    }

    #[test]
    fn a_renamed_download_still_fits_one_path_component() {
        // The device prefix is the one rewrite that lengthens a name, so a device name already at
        // the cap must still come back within it.
        let name = format!("CON.{}", "x".repeat(MAX_PATH_COMPONENT_BYTES - 4));
        assert_eq!(name.len(), MAX_PATH_COMPONENT_BYTES);
        let saved = download_file_name_for(&name, true).expect("renamed rather than refused");
        assert!(saved.starts_with("_CON."), "{saved}");
        assert!(saved.len() <= MAX_PATH_COMPONENT_BYTES, "{saved}");
    }

    #[test]
    fn unique_destination_suffixes_on_collision() {
        let temp = tempfile::tempdir().unwrap();

        let first = unique_destination(temp.path(), "a.txt").expect("first reservation");
        assert_eq!(first, temp.path().join("a.txt"));
        assert!(
            first.exists(),
            "unique_destination should reserve the path it returns"
        );

        let second = unique_destination(temp.path(), "a.txt").expect("second reservation");
        assert_eq!(second, temp.path().join("a (2).txt"));
        assert!(second.exists());

        let third = unique_destination(temp.path(), "a.txt").expect("third reservation");
        assert_eq!(third, temp.path().join("a (3).txt"));

        std::fs::write(temp.path().join("src.zip"), b"").unwrap();
        assert_eq!(
            unique_destination(temp.path(), "src.zip").expect("src.zip reservation"),
            temp.path().join("src (2).zip")
        );
        assert_eq!(
            unique_destination(temp.path(), "Makefile").expect("Makefile reservation"),
            temp.path().join("Makefile")
        );
    }

    fn temp_dir_entry_names(directory: &Path) -> Vec<String> {
        let mut names = fs::read_dir(directory)
            .expect("directory should be readable")
            .map(|entry| entry.expect("entry should be readable").file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    #[tokio::test]
    async fn download_to_folder_streams_the_response_body_to_a_unique_file() {
        let (base_url, requests) = spawn_json_test_server("hello download");
        let temp = tempfile::tempdir().unwrap();

        let destination = desktop_bridge_download_to_folder(
            format!("{base_url}/api/transfers/token"),
            temp.path().to_string_lossy().into_owned(),
            "greeting.txt".to_owned(),
        )
        .await
        .expect("download should succeed");

        assert_eq!(
            destination,
            temp.path().join("greeting.txt").to_string_lossy()
        );
        assert_eq!(
            std::fs::read_to_string(&destination).expect("downloaded file should be readable"),
            "hello download"
        );
        assert_eq!(temp_dir_entry_names(temp.path()), vec!["greeting.txt"]);

        let request = requests
            .recv_timeout(Duration::from_secs(2))
            .expect("request should be observed");
        assert!(request.starts_with("GET /api/transfers/token"));
    }

    #[tokio::test]
    async fn download_to_folder_reports_http_failure_and_leaves_no_files() {
        let (base_url, _requests) = spawn_http_test_server(404, "Not Found", "missing");
        let temp = tempfile::tempdir().unwrap();

        let error = desktop_bridge_download_to_folder(
            format!("{base_url}/api/transfers/missing"),
            temp.path().to_string_lossy().into_owned(),
            "greeting.txt".to_owned(),
        )
        .await
        .expect_err("download should fail for a non-success status");

        assert!(error.contains("404"), "unexpected error: {error}");
        assert!(
            temp_dir_entry_names(temp.path()).is_empty(),
            "a failed download should leave no files, including no partial file",
        );
    }

    #[tokio::test]
    async fn download_to_folder_preserves_the_server_failure_reason() {
        let (base_url, _requests) = spawn_http_test_server(
            404,
            "Not Found",
            r#"{"_tag":"TransferNotFoundError","message":"Transfer was not found or its access token expired."}"#,
        );
        let temp = tempfile::tempdir().unwrap();
        let error = desktop_bridge_download_to_folder(
            format!("{base_url}/api/transfers/secret-token"),
            temp.path().to_string_lossy().into_owned(),
            "folder.zip".to_owned(),
        )
        .await
        .unwrap_err();

        assert!(error.contains("404"), "{error}");
        assert!(error.contains("expired"), "{error}");
        assert!(error.contains("try again"), "{error}");
        assert!(!error.contains("secret-token"), "{error}");
        assert!(temp_dir_entry_names(temp.path()).is_empty());
    }

    #[tokio::test]
    async fn download_rejections_hide_raw_or_oversized_error_bodies() {
        for (status, body) in [
            (502, "<html>proxy error detail</html>".to_owned()),
            (
                500,
                format!(r#"{{"message":"{}"}}"#, "server detail".repeat(2048)),
            ),
        ] {
            let (base_url, _requests) = spawn_http_test_server(status, "Failure", body);
            let temp = tempfile::tempdir().unwrap();
            let error = desktop_bridge_download_to_folder(
                format!("{base_url}/api/transfers/token"),
                temp.path().to_string_lossy().into_owned(),
                "folder.zip".to_owned(),
            )
            .await
            .unwrap_err();

            assert!(error.contains(&format!("HTTP {status}")), "{error}");
            assert!(!error.contains("detail"), "{error}");
            assert!(temp_dir_entry_names(temp.path()).is_empty());
        }
    }

    #[tokio::test]
    async fn download_stream_failure_removes_the_partial_file() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_test_http_request(&mut stream);
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n7\r\npartial\r\n",
                )
                .unwrap();
        });
        let error = desktop_bridge_download_to_folder(
            format!("http://{address}/api/transfers/secret-token"),
            temp.path().to_string_lossy().into_owned(),
            "folder.zip".to_owned(),
        )
        .await
        .unwrap_err();
        server.join().unwrap();

        assert!(error.contains("Download stream failed"), "{error}");
        assert!(!error.contains("secret-token"), "{error}");
        assert!(temp_dir_entry_names(temp.path()).is_empty());
    }

    #[tokio::test]
    async fn download_request_failure_does_not_expose_the_signed_url() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_test_http_request(&mut stream);
            // Closing before response headers simulates a dropped connection.
        });
        let error = desktop_bridge_download_to_folder(
            format!("http://{address}/api/transfers/secret-token"),
            temp.path().to_string_lossy().into_owned(),
            "folder.zip".to_owned(),
        )
        .await
        .unwrap_err();
        server.join().unwrap();

        assert!(error.contains("Download request failed"), "{error}");
        assert!(!error.contains("secret-token"), "{error}");
        assert!(temp_dir_entry_names(temp.path()).is_empty());
    }

    #[tokio::test]
    async fn download_to_folder_avoids_overwriting_an_existing_file_with_the_same_name() {
        let (base_url, _requests) = spawn_json_test_server("new content");
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("greeting.txt"), "existing content").unwrap();

        let destination = desktop_bridge_download_to_folder(
            format!("{base_url}/api/transfers/token"),
            temp.path().to_string_lossy().into_owned(),
            "greeting.txt".to_owned(),
        )
        .await
        .expect("download should succeed");

        assert_eq!(
            destination,
            temp.path().join("greeting (2).txt").to_string_lossy()
        );
        assert_eq!(
            std::fs::read_to_string(&destination).expect("downloaded file should be readable"),
            "new content"
        );
        assert_eq!(
            std::fs::read_to_string(temp.path().join("greeting.txt"))
                .expect("original file should be untouched"),
            "existing content"
        );
        assert_eq!(
            temp_dir_entry_names(temp.path()),
            vec!["greeting (2).txt", "greeting.txt"]
        );
    }

    #[tokio::test]
    async fn upload_file_streams_headers_and_body_and_surfaces_the_response_status() {
        let (base_url, requests) = spawn_http_test_server(409, "Conflict", "already exists");
        let temp = tempfile::tempdir().unwrap();
        let upload_path = temp.path().join("payload.bin");
        std::fs::write(&upload_path, b"upload-body").unwrap();

        let outcome = desktop_bridge_upload_file(
            format!("{base_url}/api/transfers/token?name=payload.bin&overwrite=0"),
            upload_path.to_string_lossy().into_owned(),
        )
        .await
        .expect("upload should surface the response rather than erroring");

        assert_eq!(outcome.status, 409);
        assert_eq!(outcome.body, "already exists");

        let request = requests
            .recv_timeout(Duration::from_secs(2))
            .expect("request should be observed");
        let lowercase_request = request.to_lowercase();
        assert!(request.starts_with("POST /api/transfers/token?name=payload.bin&overwrite=0"));
        assert!(
            lowercase_request.contains("content-length: 11"),
            "unexpected request: {request}"
        );
        assert!(
            lowercase_request.contains("content-type: application/octet-stream"),
            "unexpected request: {request}"
        );
        assert!(
            request.contains("upload-body"),
            "unexpected request: {request}"
        );
    }

    #[test]
    fn pick_files_command_is_async() {
        fn assert_async_command<Command, CommandFuture>(_: Command)
        where
            Command: Fn(AppHandle<DesktopRuntime>, Option<Value>) -> CommandFuture,
            CommandFuture: Future<Output = Result<Vec<String>, String>> + Send,
        {
        }

        assert_async_command(desktop_bridge_pick_files);
    }

    #[test]
    fn download_to_folder_command_is_async() {
        fn assert_async_command<Command, CommandFuture>(_: Command)
        where
            Command: Fn(String, String, String) -> CommandFuture,
            CommandFuture: Future<Output = Result<String, String>> + Send,
        {
        }

        assert_async_command(desktop_bridge_download_to_folder);
    }

    #[test]
    fn upload_file_command_is_async() {
        fn assert_async_command<Command, CommandFuture>(_: Command)
        where
            Command: Fn(String, String) -> CommandFuture,
            CommandFuture: Future<Output = Result<UploadFileOutcome, String>> + Send,
        {
        }

        assert_async_command(desktop_bridge_upload_file);
    }

    fn read_test_http_request(stream: &mut TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("read timeout should be configured");
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 1024];

        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    bytes.extend_from_slice(&buffer[..read]);
                    let text = String::from_utf8_lossy(&bytes);
                    let Some(header_end) = text.find("\r\n\r\n") else {
                        continue;
                    };
                    let content_length = text
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            if name.eq_ignore_ascii_case("content-length") {
                                value.trim().parse::<usize>().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    let body_start = header_end + 4;
                    if bytes.len().saturating_sub(body_start) >= content_length {
                        break;
                    }
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    break;
                }
                Err(error) => panic!("test server failed to read request: {error}"),
            }
        }

        String::from_utf8(bytes).expect("request should be valid utf-8")
    }

    fn spawn_http_test_server(
        status: u16,
        reason: &'static str,
        body: impl Into<String>,
    ) -> (String, mpsc::Receiver<String>) {
        let body = body.into();
        let listener =
            TcpListener::bind(("127.0.0.1", 0)).expect("test server should bind loopback");
        let address = listener
            .local_addr()
            .expect("test server address should resolve");
        let (sender, receiver) = mpsc::channel();

        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("test server should accept");
            let request = read_test_http_request(&mut stream);
            sender.send(request).expect("request should be observed");
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream
                .write_all(response.as_bytes())
                .expect("test server should respond");
        });

        (format!("http://{address}"), receiver)
    }

    fn spawn_json_test_server(body: &'static str) -> (String, mpsc::Receiver<String>) {
        spawn_http_test_server(200, "OK", body)
    }

    fn test_run_config() -> BackendRunConfig {
        BackendRunConfig {
            environment_id: "primary".to_string(),
            label: "Local".to_string(),
            running_distro: None,
            port: 13773,
            bind_host: "127.0.0.1".to_string(),
            local_host: "127.0.0.1".to_string(),
            desktop_bootstrap_token: "desktop-token".to_string(),
            server_exposure_mode: "local-only".to_string(),
            endpoint_url: None,
            advertised_host: None,
        }
    }

    fn unique_test_path(name: &str) -> PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        std::env::temp_dir().join(format!(
            "bibcode-tauri-bridge-{name}-{}-{suffix}.json",
            std::process::id()
        ))
    }

    #[test]
    fn normalizes_legacy_client_settings_documents() {
        let value = serde_json::json!({
            "settings": {
                "wordWrap": false
            }
        });

        assert_eq!(
            normalize_client_settings_document(value),
            serde_json::json!({
                "wordWrap": false
            })
        );
    }

    #[test]
    fn leaves_plain_client_settings_documents_unchanged() {
        let value = serde_json::json!({
            "wordWrap": true,
            "timestampFormat": "24-hour"
        });

        assert_eq!(normalize_client_settings_document(value.clone()), value);
    }

    #[test]
    fn writes_and_reads_json_files() {
        let path = unique_test_path("settings");
        let value = serde_json::json!({
            "wordWrap": false,
            "timestampFormat": "12-hour"
        });

        write_json_file(&path, &value).expect("settings should write");
        let read = read_json_file(&path).expect("settings should read");

        assert_eq!(read, Some(value));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn missing_json_files_return_none() {
        let path = unique_test_path("missing");
        assert_eq!(read_json_file(&path).expect("read should not fail"), None);
    }

    #[test]
    fn environment_endpoint_urls_reject_non_http_schemes() {
        let error = environment_endpoint_url("file:///tmp/bibcode", "/api/auth/session")
            .expect_err("file URLs must not reach the remote API client");

        assert_eq!(
            error,
            "Environment base URL must use HTTP or HTTPS. Received file:"
        );
    }

    #[test]
    fn environment_endpoint_urls_replace_untrusted_base_components() {
        let endpoint = environment_endpoint_url(
            "https://example.test:8443/stale/path?token=secret#fragment",
            "/api/auth/session",
        )
        .expect("HTTPS environment URL should normalize");

        assert_eq!(
            endpoint.as_str(),
            "https://example.test:8443/api/auth/session"
        );
        assert!(
            environment_endpoint_url("not a URL", "/api/auth/session")
                .expect_err("malformed URLs should fail")
                .starts_with("Could not parse the environment base URL:")
        );
    }

    #[test]
    fn normalizes_connection_catalog_documents() {
        assert_eq!(
            normalize_connection_catalog_document(serde_json::json!({
                "version": 1,
                "catalog": "{\"connections\":[]}"
            }))
            .expect("document should decode"),
            Some("{\"connections\":[]}".to_string())
        );
        assert_eq!(
            normalize_connection_catalog_document(Value::String("legacy-catalog".to_string()))
                .expect("string document should decode"),
            Some("legacy-catalog".to_string())
        );
        assert_eq!(
            normalize_connection_catalog_document(serde_json::json!({
                "version": 1,
                "encryptedCatalog": "unsupported-host-owned"
            }))
            .expect("unsupported protected document should not be imported"),
            None
        );
    }

    fn compare_test_catalog(
        catalogs: &ConnectionCatalogCoordinator,
        value: &Mutex<Option<String>>,
        expected: Option<&str>,
        next: &str,
    ) -> Result<bool, String> {
        catalogs.compare_and_set_with(
            expected,
            next,
            || Ok(value.lock().expect("test catalog lock").clone()),
            |catalog| {
                *value.lock().expect("test catalog lock") = Some(catalog.to_string());
                Ok(())
            },
        )
    }

    #[test]
    fn connection_catalog_compare_and_set_preserves_conflicting_values() {
        let catalogs = ConnectionCatalogCoordinator::new();
        let value = Mutex::new(Some("before".to_string()));

        assert!(compare_test_catalog(&catalogs, &value, Some("before"), "winner").unwrap());
        assert!(!compare_test_catalog(&catalogs, &value, Some("before"), "loser").unwrap());
        assert_eq!(
            catalogs
                .read_with(|| Ok(value.lock().expect("test catalog lock").clone()))
                .unwrap(),
            Some("winner".to_string())
        );
    }

    #[test]
    fn connection_catalog_compare_only_matches_without_a_writer() {
        let catalogs = ConnectionCatalogCoordinator::new();
        let value = Mutex::new(Some("current".to_string()));

        assert!(
            catalogs
                .compare_with(Some("current"), || {
                    Ok(value.lock().expect("test catalog lock").clone())
                })
                .unwrap()
        );
        assert!(
            !catalogs
                .compare_with(Some("stale"), || {
                    Ok(value.lock().expect("test catalog lock").clone())
                })
                .unwrap()
        );
        assert_eq!(
            value.lock().expect("test catalog lock").as_deref(),
            Some("current")
        );

        let missing = tempfile::tempdir().expect("tempdir");
        let path = missing.path().join("catalog.json");
        assert!(
            catalogs
                .compare_with(None, || read_connection_catalog_document(&path))
                .unwrap()
        );
        assert!(!path.exists());
    }

    #[test]
    fn connection_catalog_compare_only_holds_the_shared_writer_lock() {
        let catalogs = Arc::new(ConnectionCatalogCoordinator::new());
        let value = Arc::new(Mutex::new(Some("before".to_string())));
        let (compare_entered, compare_entered_rx) = mpsc::channel();
        let (release_compare, release_compare_rx) = mpsc::channel();
        let compare_catalogs = Arc::clone(&catalogs);
        let compare_value = Arc::clone(&value);
        let comparison = std::thread::spawn(move || {
            compare_catalogs.compare_with(Some("before"), || {
                compare_entered
                    .send(())
                    .expect("comparison should report entry");
                release_compare_rx
                    .recv()
                    .expect("comparison should be released");
                Ok(compare_value.lock().expect("test catalog lock").clone())
            })
        });
        compare_entered_rx
            .recv()
            .expect("comparison should enter the coordinator");

        let writer_catalogs = Arc::clone(&catalogs);
        let writer_value = Arc::clone(&value);
        let (writer_done, writer_done_rx) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            let result =
                compare_test_catalog(&writer_catalogs, &writer_value, Some("before"), "after");
            writer_done
                .send(())
                .expect("writer should report completion");
            result
        });

        assert!(
            writer_done_rx
                .recv_timeout(Duration::from_millis(50))
                .is_err(),
            "writer must wait while compare-only owns the coordinator"
        );
        release_compare
            .send(())
            .expect("comparison should be released");
        assert!(comparison.join().expect("comparison should join").unwrap());
        assert!(writer.join().expect("writer should join").unwrap());
        assert_eq!(
            value.lock().expect("test catalog lock").as_deref(),
            Some("after")
        );
    }

    #[test]
    fn concurrent_connection_catalog_compare_and_set_has_exactly_one_winner() {
        let catalogs = Arc::new(ConnectionCatalogCoordinator::new());
        let value = Arc::new(Mutex::new(Some("before".to_string())));
        let start = Arc::new(Barrier::new(3));
        let mut workers = Vec::new();
        for next in ["first", "second"] {
            let catalogs = Arc::clone(&catalogs);
            let value = Arc::clone(&value);
            let start = Arc::clone(&start);
            workers.push(std::thread::spawn(move || {
                start.wait();
                compare_test_catalog(&catalogs, &value, Some("before"), next).unwrap()
            }));
        }
        start.wait();

        let results = workers
            .into_iter()
            .map(|worker| worker.join().expect("catalog worker should finish"))
            .collect::<Vec<_>>();
        assert_eq!(results.iter().filter(|result| **result).count(), 1);
        assert!(matches!(
            value.lock().expect("test catalog lock").as_deref(),
            Some("first" | "second")
        ));
    }

    #[test]
    fn rejects_unsupported_connection_catalog_documents() {
        assert_eq!(
            normalize_connection_catalog_document(Value::Null).expect("null is an empty catalog"),
            None
        );

        let version_error = normalize_connection_catalog_document(json!({
            "version": 2,
            "catalog": "{}"
        }))
        .expect_err("unknown versions must fail closed");
        assert_eq!(
            version_error,
            "Unsupported Tauri connection catalog document version: 2"
        );

        let protection_error = normalize_connection_catalog_document(json!({
            "version": 1,
            "encryptedCatalog": "ciphertext",
            "protection": "unknown"
        }))
        .expect_err("unknown protection must fail closed");
        assert_eq!(
            protection_error,
            "Unsupported Tauri connection catalog protection: unknown"
        );

        assert!(
            normalize_connection_catalog_document(json!([]))
                .expect_err("non-document values must fail")
                .starts_with("Could not decode the Tauri connection catalog document:")
        );
    }

    #[test]
    fn clearing_connection_catalogs_is_idempotent_and_maps_io_errors() {
        let directory = tempfile::tempdir().expect("temporary directory should create");
        let missing = directory.path().join("missing.json");
        clear_connection_catalog_document(&missing)
            .expect("missing catalog should already be clear");

        let error = clear_connection_catalog_document(directory.path())
            .expect_err("directories cannot be cleared as catalog files");
        assert!(error.starts_with(&format!("Could not remove {}:", directory.path().display())));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn connection_catalog_storage_fails_closed_without_platform_protection() {
        let directory = tempfile::tempdir().expect("temporary directory should create");
        let path = directory.path().join("catalog.json");

        assert!(
            connection_catalog_to_value("{\"connections\":[]}")
                .expect_err("catalog protection should be unavailable")
                .contains("not implemented")
        );
        assert!(
            write_connection_catalog_document(&path, "{\"connections\":[]}")
                .expect_err("unprotected catalog should not write")
                .contains("not implemented")
        );
        assert_eq!(
            read_connection_catalog_document(&path).expect("missing catalog should read"),
            None,
        );
    }

    #[tokio::test]
    async fn platform_state_helpers_cover_non_wsl_and_disabled_tailscale_paths() {
        let settings = default_desktop_settings();
        let state = wsl_state(&settings, &BackendSupervisor::new());
        if !cfg!(target_os = "windows") {
            assert_eq!(state["available"], false);
            assert_eq!(state["distros"], json!([]));
        }

        let mut config = test_run_config();
        config.server_exposure_mode = "local-only".to_string();
        assert!(
            tailscale_advertised_endpoints_with(
                &config,
                || async { Err("tailscale is not installed".to_string()) },
                |_| async { panic!("no probe without Tailscale") }
            )
            .await
            .expect("missing Tailscale discovery should succeed")
            .is_empty()
        );
    }

    fn tailscale_status_with_magic_dns() -> TailscaleStatus {
        TailscaleStatus {
            magic_dns_name: Some("desktop.tail.example.test".to_string()),
            tailnet_ipv4_addresses: vec!["100.64.0.7".to_string()],
        }
    }

    #[tokio::test]
    async fn advertised_endpoints_read_tailscale_addresses_while_local_only() {
        let mut config = test_run_config();
        config.server_exposure_mode = "local-only".to_string();

        let endpoints = tailscale_advertised_endpoints_with(
            &config,
            || async { Ok(tailscale_status_with_magic_dns()) },
            |_| async { false },
        )
        .await
        .expect("local-only Tailscale discovery should succeed");

        // Serve does not answer, so no HTTPS address and no setup row; only the tailnet IP.
        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0]["httpBaseUrl"], "http://100.64.0.7:13773/");
        assert_eq!(endpoints[0]["status"], "unavailable");
        assert_eq!(endpoints[0]["unavailableReason"], "local-only");
    }

    #[tokio::test]
    async fn advertised_endpoints_list_a_tailscale_serve_address_set_up_outside_bibcode() {
        let config = test_run_config();
        let probed = std::sync::Mutex::new(None);

        let endpoints = tailscale_advertised_endpoints_with(
            &config,
            || async { Ok(tailscale_status_with_magic_dns()) },
            |base_url| {
                *probed.lock().unwrap() = Some(base_url);
                async { true }
            },
        )
        .await
        .expect("Tailscale discovery should succeed");

        assert_eq!(
            probed.lock().unwrap().as_deref(),
            Some("https://desktop.tail.example.test/")
        );
        let https = endpoints
            .iter()
            .find(|endpoint| {
                endpoint["id"]
                    .as_str()
                    .unwrap()
                    .starts_with("tailscale-magicdns:")
            })
            .expect("the answering HTTPS address is listed");
        assert_eq!(https["httpBaseUrl"], "https://desktop.tail.example.test/");
        assert_eq!(https["status"], "available");
    }

    #[test]
    fn the_removed_tailscale_serve_command_answers_unsupported_and_changes_nothing() {
        let error = desktop_bridge_set_tailscale_serve_enabled(json!({"enabled": false}))
            .expect_err("Tailscale Serve is no longer managed");
        assert_eq!(error["code"], "tauri_capability_unsupported");
        assert_eq!(error["method"], "setTailscaleServeEnabled");
    }

    #[test]
    fn wsl_state_exposes_a_tagged_primary_failure_without_a_fallback_bootstrap() {
        let settings = DesktopSettings {
            wsl_backend_enabled: true,
            wsl_only: true,
            wsl_distro: Some("Ubuntu".to_string()),
            ..default_desktop_settings()
        };
        let backend = BackendSupervisor::new();
        backend.record_planning_error(BackendPlanError::WslPrimaryUnavailable {
            detail: "the selected distribution could not start".to_string(),
        });

        let state = wsl_state(&settings, &backend);

        assert_eq!(
            state["preflightError"],
            json!({
                "kind": "wsl-primary-unavailable",
                "detail": "the selected distribution could not start",
            })
        );
        assert!(backend.local_environment_bootstraps().is_empty());
    }

    #[test]
    fn wsl_state_exposes_a_tagged_secondary_failure_without_removing_it_from_topology() {
        let settings = DesktopSettings {
            wsl_backend_enabled: true,
            wsl_only: false,
            wsl_distro: Some("Ubuntu".to_string()),
            ..default_desktop_settings()
        };
        let backend = BackendSupervisor::new();
        backend.record_unavailable_environment(BackendUnavailableEnvironment {
            environment_id: "wsl:Ubuntu".to_string(),
            label: "WSL (Ubuntu)".to_string(),
            configured_distro: Some("Ubuntu".to_string()),
            detail: "the selected distribution could not start".to_string(),
        });

        let state = wsl_state(&settings, &backend);

        assert_eq!(
            state["preflightError"],
            json!({
                "kind": "wsl-secondary-unavailable",
                "detail": "the selected distribution could not start",
            })
        );
        assert_eq!(
            backend.local_environment_bootstraps(),
            vec![json!({
                "id": "wsl:Ubuntu",
                "label": "WSL (Ubuntu)",
                "configuredDistro": "Ubuntu",
                "runningDistro": null,
                "httpBaseUrl": null,
                "wsBaseUrl": null,
                "preflightError": {
                    "kind": "wsl-secondary-unavailable",
                    "detail": "the selected distribution could not start",
                },
            })]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn protects_connection_catalog_documents() {
        let catalog = "{\"connections\":[{\"id\":\"local\"}]}";
        let value = connection_catalog_to_value(catalog).expect("catalog should protect");

        assert_eq!(value["version"], 1);
        assert_eq!(value["protection"], CONNECTION_CATALOG_PROTECTION_KIND);
        assert!(value["encryptedCatalog"].as_str().is_some());
        assert!(value.get("catalog").is_none());
        assert_eq!(
            normalize_connection_catalog_document(value).expect("catalog should unprotect"),
            Some(catalog.to_string())
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn writes_reads_and_clears_protected_connection_catalog_documents() {
        let path = unique_test_path("catalog");
        let catalog = "{\"connections\":[{\"id\":\"local\"}]}";

        assert!(write_connection_catalog_document(&path, catalog).expect("catalog should write"));
        assert_eq!(
            read_connection_catalog_document(&path).expect("catalog should read"),
            Some(catalog.to_string())
        );

        clear_connection_catalog_document(&path).expect("catalog should clear");
        assert_eq!(
            read_connection_catalog_document(&path).expect("cleared catalog should read"),
            None
        );
    }

    #[test]
    // The struct update fills the Linux-only field.
    #[cfg_attr(not(target_os = "linux"), allow(clippy::needless_update))]
    fn normalizes_desktop_settings_with_legacy_wsl_mode() {
        let settings = normalize_desktop_settings_document(DesktopSettingsDocument {
            server_exposure_mode: Some("network-accessible".to_string()),
            wsl_backend_enabled: None,
            wsl_mode: Some("wsl".to_string()),
            wsl_distro: Some("Ubuntu-24.04".to_string()),
            wsl_only: Some(true),
        });

        assert_eq!(
            settings,
            DesktopSettings {
                server_exposure_mode: "network-accessible".to_string(),
                wsl_backend_enabled: true,
                wsl_distro: Some("Ubuntu-24.04".to_string()),
                wsl_only: true,
                ..default_desktop_settings()
            }
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn software_rendering_setting_survives_a_bad_value_elsewhere_and_other_writes() {
        // A wrong type for another key resets that document, but not this key.
        let settings = desktop_settings_from_value(json!({
            "linuxSoftwareRendering": true,
            "wslOnly": "not a boolean",
        }));
        assert!(settings.linux_software_rendering);
        // A WSL or exposure write keeps it.
        let value = desktop_settings_to_value(&settings);
        assert_eq!(value["linuxSoftwareRendering"], json!(true));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn software_rendering_bad_value_does_not_reset_other_settings() {
        let settings = desktop_settings_from_value(json!({
            "serverExposureMode": "network-accessible",
            "wslOnly": true,
            "linuxSoftwareRendering": "yes",
        }));
        assert!(!settings.linux_software_rendering);
        assert_eq!(settings.server_exposure_mode, "network-accessible");
        assert!(settings.wsl_only);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn software_rendering_save_keeps_bad_and_unknown_keys() {
        let document = json!({
            "serverExposureMode": "network-accessible",
            "wslOnly": "bad",
            "keyFromANewerVersion": { "kept": true },
        });
        let saved = crate::software_rendering::patch_setting(Some(document.clone()), true).unwrap();
        let mut expected = document;
        expected["linuxSoftwareRendering"] = json!(true);
        assert_eq!(saved, expected);
    }

    #[cfg(not(target_os = "linux"))]
    #[test]
    fn software_rendering_setting_is_not_written_off_linux() {
        let settings = desktop_settings_from_value(json!({ "linuxSoftwareRendering": true }));
        assert!(
            desktop_settings_to_value(&settings)
                .get("linuxSoftwareRendering")
                .is_none()
        );
    }

    #[test]
    fn persisted_wsl_only_intent_normalizes_the_backend_to_enabled() {
        let settings = normalize_desktop_settings_document(DesktopSettingsDocument {
            wsl_backend_enabled: Some(false),
            wsl_only: Some(true),
            ..DesktopSettingsDocument::default()
        });

        assert!(settings.wsl_only);
        assert!(settings.wsl_backend_enabled);
    }

    #[test]
    fn legacy_update_channel_settings_are_discarded_on_write() {
        let document: DesktopSettingsDocument = serde_json::from_value(json!({
            "updateChannel": "nightly",
            "updateChannelConfiguredByUser": true,
            "wslOnly": false,
        }))
        .expect("legacy settings should decode");
        let value = desktop_settings_to_value(&normalize_desktop_settings_document(document));

        assert!(value.get("updateChannel").is_none());
        assert!(value.get("updateChannelConfiguredByUser").is_none());
    }

    #[test]
    fn a_stored_tailscale_serve_preference_is_ignored_and_dropped_on_write() {
        let document: DesktopSettingsDocument = serde_json::from_value(json!({
            "serverExposureMode": "network-accessible",
            "tailscaleServeEnabled": true,
            "tailscaleServePort": 8443,
        }))
        .expect("settings an earlier version wrote still load");
        let settings = normalize_desktop_settings_document(document);
        assert_eq!(settings.server_exposure_mode, "network-accessible");
        let value = desktop_settings_to_value(&settings);

        assert!(value.get("tailscaleServeEnabled").is_none());
        assert!(value.get("tailscaleServePort").is_none());
    }

    #[test]
    fn invalid_desktop_settings_fall_back_to_safe_defaults() {
        let settings = normalize_desktop_settings_document(DesktopSettingsDocument {
            server_exposure_mode: Some("public-internet".to_string()),
            wsl_backend_enabled: Some(false),
            wsl_mode: Some("wsl".to_string()),
            wsl_distro: Some(" Ubuntu ".to_string()),
            wsl_only: Some(false),
        });

        // Every invalid value falls back to its default.
        assert_eq!(settings, default_desktop_settings());
    }

    #[test]
    fn desktop_settings_defaults_and_serialization_are_stable() {
        let settings = default_desktop_settings();
        #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
        let mut expected = json!({
            "serverExposureMode": "local-only",
            "wslBackendEnabled": false,
            "wslDistro": null,
            "wslOnly": false,
        });
        #[cfg(target_os = "linux")]
        {
            expected["linuxSoftwareRendering"] = json!(false);
        }

        assert_eq!(desktop_settings_to_value(&settings), expected);
        assert_eq!(normalize_server_exposure_mode(None), "local-only");
    }

    #[test]
    fn server_exposure_state_prefers_runtime_state_when_available() {
        let mut settings = default_desktop_settings();

        assert_eq!(
            server_exposure_state(&settings, None),
            json!({
                "mode": "local-only",
                "configuredMode": "local-only",
                "management": "native",
                "endpointUrl": null,
                "advertisedHost": null,
            })
        );

        let mut config = test_run_config();
        config.server_exposure_mode = "network-accessible".to_string();
        config.endpoint_url = Some("http://192.168.1.20:13773".to_string());
        config.advertised_host = Some("192.168.1.20".to_string());
        assert_eq!(
            server_exposure_state(&settings, Some(&config)),
            json!({
                "mode": "network-accessible",
                "configuredMode": "local-only",
                "management": "native",
                "endpointUrl": "http://192.168.1.20:13773",
                "advertisedHost": "192.168.1.20",
            })
        );

        settings.wsl_only = true;
        config.running_distro = Some("Ubuntu".to_owned());
        config.bind_host = "0.0.0.0".to_owned();
        config.server_exposure_mode = "local-only".to_owned();
        config.endpoint_url = None;
        config.advertised_host = None;
        assert_eq!(
            server_exposure_state(&settings, Some(&config)),
            json!({
                "mode": "network-accessible",
                "configuredMode": "local-only",
                "management": "external",
                "endpointUrl": null,
                "advertisedHost": null,
            })
        );
    }

    #[test]
    fn advertised_endpoint_urls_normalize_supported_schemes() {
        assert_eq!(
            normalize_http_base_url("ws://example.test:13773/path?q=1#fragment")
                .expect("WebSocket URL should normalize"),
            "http://example.test:13773/"
        );
        assert_eq!(
            normalize_http_base_url("wss://example.test/path")
                .expect("secure WebSocket URL should normalize"),
            "https://example.test/"
        );
        assert_eq!(
            derive_ws_base_url("http://example.test/").expect("HTTP should derive WS"),
            "ws://example.test/"
        );
        assert_eq!(
            derive_ws_base_url("https://example.test/").expect("HTTPS should derive WSS"),
            "wss://example.test/"
        );
        assert_eq!(
            hosted_https_compatibility("http://example.test/").expect("HTTP should inspect"),
            "mixed-content-blocked"
        );
        assert_eq!(
            hosted_https_compatibility("https://example.test/").expect("HTTPS should inspect"),
            "unknown"
        );
        assert!(normalize_http_base_url("ssh://example.test").is_err());
        assert!(normalize_http_base_url("not a URL").is_err());
        assert!(derive_ws_base_url("ssh://example.test/").is_err());
        assert!(derive_ws_base_url("not a URL").is_err());
        assert!(hosted_https_compatibility("not a URL").is_err());
    }

    #[test]
    fn advertised_endpoints_serialize_loopback_and_lan_routes() {
        let config = test_run_config();
        let loopback =
            advertised_endpoints_for_config(&config, &[]).expect("loopback endpoint should build");
        assert_eq!(loopback.len(), 1);
        assert_eq!(loopback[0]["id"], "desktop-loopback:13773");
        assert!(loopback[0].get("isDefault").is_none());

        let mut network_config = config;
        network_config.server_exposure_mode = "network-accessible".to_string();
        network_config.endpoint_url = Some("http://192.168.1.20:13773/path".to_string());
        let addresses = [
            NetworkAddress {
                interface_name: "Ethernet".to_string(),
                ip: "192.168.1.20".parse().expect("IPv4 fixture"),
                is_default_route: true,
            },
            NetworkAddress {
                interface_name: "Tailnet".to_string(),
                ip: "100.100.100.100".parse().expect("CGNAT fixture"),
                is_default_route: false,
            },
            NetworkAddress {
                interface_name: "Internet".to_string(),
                ip: "8.8.8.8".parse().expect("public fixture"),
                is_default_route: true,
            },
            NetworkAddress {
                interface_name: "IPv6".to_string(),
                ip: "2001:4860:4860::8888".parse().expect("IPv6 fixture"),
                is_default_route: false,
            },
        ];
        let endpoints = advertised_endpoints_for_config(&network_config, &addresses)
            .expect("LAN endpoints should build");
        assert_eq!(endpoints.len(), 4);
        assert_eq!(endpoints[1]["id"], "desktop-network:192.168.1.20:13773");
        assert_eq!(endpoints[1]["label"], "Local network");
        assert_eq!(endpoints[1]["httpBaseUrl"], "http://192.168.1.20:13773/");
        assert_eq!(endpoints[1]["wsBaseUrl"], "ws://192.168.1.20:13773/");
        assert_eq!(endpoints[1]["isDefault"], true);
        assert_eq!(endpoints[1]["reachability"], "lan");

        assert_eq!(endpoints[2]["label"], "Private network");
        assert_eq!(endpoints[2]["isDefault"], false);
        assert_eq!(endpoints[2]["reachability"], "private-network");

        assert_eq!(endpoints[3]["label"], "Public address");
        assert_eq!(endpoints[3]["isDefault"], false);
        assert_eq!(endpoints[3]["reachability"], "public");
        assert!(
            endpoints[3]["description"]
                .as_str()
                .expect("public warning")
                .contains("never selects")
        );
        if !cfg!(windows) {
            assert!(
                endpoints[3]["description"]
                    .as_str()
                    .expect("firewall warning")
                    .contains("does not manage this platform's firewall")
            );
        }
        assert!(
            endpoints
                .iter()
                .all(|endpoint| !endpoint["httpBaseUrl"].as_str().unwrap_or("").contains('['))
        );
    }

    #[test]
    fn local_only_discovery_surfaces_public_only_topology_as_unavailable() {
        let config = test_run_config();
        let addresses = [NetworkAddress {
            interface_name: "Internet".to_string(),
            ip: "8.8.8.8".parse().expect("public IPv4 fixture"),
            is_default_route: false,
        }];

        let endpoints = advertised_endpoints_for_config(&config, &addresses)
            .expect("local-only endpoint observations should build");

        assert_eq!(endpoints.len(), 2);
        assert_eq!(endpoints[1]["id"], "desktop-network:8.8.8.8:13773");
        assert_eq!(endpoints[1]["reachability"], "public");
        assert_eq!(endpoints[1]["status"], "unavailable");
        assert_eq!(endpoints[1]["isDefault"], false);
    }

    #[test]
    fn advertised_endpoints_say_local_only_is_why_private_addresses_are_unavailable() {
        let config = test_run_config();
        let addresses = [
            NetworkAddress {
                interface_name: "Ethernet".to_string(),
                ip: "192.168.0.10".parse().expect("LAN fixture"),
                is_default_route: true,
            },
            NetworkAddress {
                interface_name: "Overlay".to_string(),
                ip: "10.20.0.5".parse().expect("overlay fixture"),
                is_default_route: false,
            },
            NetworkAddress {
                interface_name: "Tailnet".to_string(),
                ip: "100.64.0.7".parse().expect("CGNAT fixture"),
                is_default_route: false,
            },
            NetworkAddress {
                interface_name: "Internet".to_string(),
                ip: "8.8.8.8".parse().expect("public fixture"),
                is_default_route: false,
            },
        ];

        let local = advertised_endpoints_for_config(&config, &addresses)
            .expect("local-only endpoints should build");
        assert_eq!(local.len(), 5);
        assert!(local[0].get("unavailableReason").is_none());
        for endpoint in &local[1..4] {
            assert_eq!(endpoint["status"], "unavailable");
            assert_eq!(endpoint["unavailableReason"], "local-only");
        }
        // Native sharing never uses a public address, so widening is not why it is unavailable.
        assert_eq!(local[4]["reachability"], "public");
        assert!(local[4].get("unavailableReason").is_none());

        let mut wide_config = config;
        wide_config.server_exposure_mode = "network-accessible".to_string();
        let wide = advertised_endpoints_for_config(&wide_config, &addresses)
            .expect("network-accessible endpoints should build");
        assert!(
            wide.iter()
                .all(|endpoint| endpoint.get("unavailableReason").is_none())
        );
    }

    #[test]
    fn local_only_discovery_marks_private_default_candidate_unavailable() {
        let config = test_run_config();
        let addresses = [NetworkAddress {
            interface_name: "Ethernet".to_string(),
            ip: "192.168.1.20".parse().expect("private IPv4 fixture"),
            is_default_route: true,
        }];

        let endpoints = advertised_endpoints_for_config(&config, &addresses)
            .expect("local-only endpoint observations should build");

        assert_eq!(endpoints.len(), 2);
        assert_eq!(endpoints[1]["id"], "desktop-network:192.168.1.20:13773");
        assert_eq!(endpoints[1]["reachability"], "lan");
        assert_eq!(endpoints[1]["status"], "unavailable");
        assert_eq!(endpoints[1]["isDefault"], true);
    }

    #[test]
    fn persisted_endpoint_is_not_reused_when_discovery_has_no_safe_candidate() {
        let mut config = test_run_config();
        config.server_exposure_mode = "network-accessible".to_owned();
        config.endpoint_url = Some("http://8.8.8.8:13773".to_owned());

        let endpoints = advertised_endpoints_for_config(&config, &[])
            .expect("loopback endpoint should remain available");

        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0]["reachability"], "loopback");
    }

    #[test]
    fn parses_utf8_wsl_distro_list() {
        let output = b"  NAME                   STATE           VERSION\r\n* Ubuntu-24.04           Running         2\r\n  Debian Test            Stopped         1\r\n";

        assert_eq!(
            parse_wsl_distro_list(output),
            vec![
                WslDistro {
                    name: "Ubuntu-24.04".to_string(),
                    is_default: true,
                    version: 2,
                },
                WslDistro {
                    name: "Debian Test".to_string(),
                    is_default: false,
                    version: 1,
                },
            ]
        );
    }

    #[test]
    fn parses_utf16_wsl_distro_list() {
        let text =
            "  NAME            STATE           VERSION\r\n* Ubuntu          Running         2\r\n";
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));

        assert_eq!(
            parse_wsl_distro_list(&bytes),
            vec![WslDistro {
                name: "Ubuntu".to_string(),
                is_default: true,
                version: 2,
            }]
        );
    }

    #[test]
    fn wsl_parsers_ignore_malformed_rows_and_validate_distro_names() {
        let output =
            b"NAME STATE VERSION\n\nUbuntu Running 3\nMissingFields 2\nValid_Name Stopped 1\n";
        assert_eq!(
            parse_wsl_distro_list(output),
            vec![WslDistro {
                name: "Valid_Name".to_string(),
                is_default: false,
                version: 1,
            }]
        );

        let utf16_without_bom = "NAME STATE VERSION\nUbuntu Running 2\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        assert_eq!(parse_wsl_distro_list(&utf16_without_bom)[0].name, "Ubuntu");

        assert!(is_valid_distro_name("Ubuntu 24.04-LTS"));
        assert!(!is_valid_distro_name(""));
        assert!(!is_valid_distro_name("-Ubuntu"));
        assert!(!is_valid_distro_name("Ubuntu!"));
        assert_eq!(extract_wsl_distro_from_environment_id("primary"), None);
        assert_eq!(extract_wsl_distro_from_environment_id("wsl:bad!name"), None);
    }

    #[test]
    fn resolves_wsl_pick_folder_default_paths() {
        let distros = vec![WslDistro {
            name: "Debian".to_string(),
            is_default: true,
            version: 2,
        }];

        assert_eq!(
            resolve_wsl_pick_folder_default_path(None, None, &distros, None)
                .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Debian\\home".to_string())
        );
        assert_eq!(
            resolve_wsl_pick_folder_default_path(
                Some(&json!({ "initialPath": "/home/josh/project" })),
                None,
                &distros,
                None,
            )
            .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Debian\\home\\josh\\project".to_string())
        );
        assert_eq!(
            resolve_wsl_pick_folder_default_path(
                Some(&json!({ "initialPath": "~/project" })),
                None,
                &distros,
                Some("/home/josh"),
            )
            .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Debian\\home\\josh\\project".to_string())
        );
        assert_eq!(
            resolve_wsl_pick_folder_default_path(
                Some(&json!({ "initialPath": "\\\\wsl.localhost\\Ubuntu\\home\\josh" })),
                None,
                &distros,
                None,
            )
            .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Ubuntu\\home\\josh".to_string())
        );
    }

    #[test]
    fn resolves_wsl_picker_fallback_and_home_paths() {
        let distros = vec![WslDistro {
            name: "Debian".to_string(),
            is_default: true,
            version: 2,
        }];

        assert_eq!(
            resolve_wsl_pick_folder_default_path(
                Some(&json!({ "initialPath": "~" })),
                None,
                &distros,
                Some("/home/user"),
            )
            .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Debian\\home\\user".to_string())
        );
        assert_eq!(
            resolve_wsl_pick_folder_default_path(
                Some(&json!({ "initialPath": "relative/project" })),
                None,
                &distros,
                None,
            )
            .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Debian\\home".to_string())
        );
        assert_eq!(
            resolve_wsl_pick_folder_default_path(
                Some(&json!({ "initialPath": "/home/project" })),
                Some("Ubuntu"),
                &[],
                None,
            )
            .map(|path| path.to_string_lossy().into_owned()),
            Some("\\\\wsl.localhost\\Ubuntu\\home\\project".to_string())
        );
        assert_eq!(
            resolve_wsl_pick_folder_default_path(None, None, &[], None),
            None
        );
    }

    #[test]
    fn maps_wsl_unc_paths_back_to_linux_paths() {
        assert_eq!(
            wsl_unc_path_to_linux_path("\\\\wsl.localhost\\Ubuntu-22.04\\home\\josh\\repo"),
            Some("/home/josh/repo".to_string())
        );
        assert_eq!(
            wsl_unc_path_to_linux_path("\\\\wsl$\\Debian"),
            Some("/".to_string())
        );
        assert_eq!(
            wsl_unc_path_to_linux_path("\\\\wsl.localhost\\bad!name\\home"),
            None
        );
        assert_eq!(wsl_unc_path_to_linux_path("C:\\Users\\user\\repo"), None);
    }

    #[test]
    fn detects_wsl_picker_targets() {
        assert!(is_wsl_pick_folder_target(Some(&json!({
            "targetEnvironmentId": "wsl:Ubuntu"
        }))));
        assert!(is_wsl_pick_folder_target(Some(&json!({
            "targetEnvironmentId": "wsl:default"
        }))));
        assert!(!is_wsl_pick_folder_target(Some(&json!({
            "targetEnvironmentId": "primary"
        }))));
        assert!(!is_wsl_pick_folder_target(None));
        assert_eq!(
            extract_wsl_distro_from_environment_id("wsl:Ubuntu-22.04"),
            Some("Ubuntu-22.04".to_string())
        );
        assert_eq!(extract_wsl_distro_from_environment_id("wsl:default"), None);
    }

    #[test]
    fn bridge_metadata_reports_version_and_feature_flags() {
        let mut base_context = tauri::test::mock_context(tauri::test::noop_assets());
        base_context.config_mut().plugins.0.insert(
            "updater".to_owned(),
            json!({"pubkey": "", "endpoints": [], "windows": null}),
        );
        let base_app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(base_context)
            .expect("base mock Tauri app");
        let mut release_context = tauri::test::mock_context(tauri::test::noop_assets());
        let release_config: Value =
            serde_json::from_str(include_str!("../tauri.release.conf.json"))
                .expect("release Tauri configuration");
        release_context.config_mut().plugins.0.insert(
            "updater".to_owned(),
            release_config["plugins"]["updater"].clone(),
        );
        let release_app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(release_context)
            .expect("release mock Tauri app");

        let metadata = desktop_bridge_get_bridge_metadata(base_app.handle().clone());

        assert_eq!(metadata["host"], "tauri");
        assert_eq!(metadata["bridgeVersion"], 3);
        assert_eq!(metadata["features"]["localBackend"], true);
        assert_eq!(metadata["features"]["connectionCatalog"], true);
        assert_eq!(
            metadata["features"]["protectedConnectionCatalog"],
            cfg!(target_os = "windows")
        );
        assert_eq!(
            metadata["features"]["preview"],
            crate::preview::host::is_supported()
        );
        assert_eq!(
            metadata["features"]["previewTunnels"],
            cfg!(target_os = "linux") && crate::preview::host::is_supported(),
            "only WebKitGTK routes previews through SOCKS so far (#69)"
        );
        assert_eq!(metadata["features"]["sshProvisioning"], true);
        assert_eq!(metadata["features"]["menuEvents"], true);
        assert_eq!(metadata["features"]["updater"], false);
        assert_eq!(
            desktop_bridge_get_bridge_metadata(release_app.handle().clone())["features"]["updater"],
            true
        );
    }

    #[test]
    fn builds_tailscale_advertised_endpoints_from_status() {
        let config = BackendRunConfig {
            environment_id: "primary".to_string(),
            label: "Local".to_string(),
            running_distro: None,
            port: 13773,
            bind_host: "0.0.0.0".to_string(),
            local_host: "127.0.0.1".to_string(),
            desktop_bootstrap_token: "desktop-token".to_string(),
            server_exposure_mode: "network-accessible".to_string(),
            endpoint_url: Some("http://192.168.1.20:13773".to_string()),
            advertised_host: Some("192.168.1.20".to_string()),
        };
        let status = TailscaleStatus {
            magic_dns_name: Some("desktop.tail.ts.net".to_string()),
            tailnet_ipv4_addresses: vec![
                "100.100.100.100".to_string(),
                "fd7a:115c:a1e0::1".to_string(),
                "8.8.8.8".to_string(),
                "not-an-address".to_string(),
            ],
        };

        let endpoints =
            tailscale_endpoints_for_status(&config, &status, true).expect("endpoints should build");

        assert_eq!(endpoints.len(), 2);
        assert_eq!(
            endpoints[0]["id"],
            "tailscale-ip:http://100.100.100.100:13773"
        );
        assert_eq!(endpoints[0]["provider"]["id"], "tailscale");
        assert_eq!(endpoints[0]["provider"]["kind"], "private-network");
        assert_eq!(endpoints[0]["source"], "desktop-addon");
        assert_eq!(endpoints[0]["status"], "available");
        assert_eq!(endpoints[0]["httpBaseUrl"], "http://100.100.100.100:13773/");
        assert_eq!(endpoints[0]["wsBaseUrl"], "ws://100.100.100.100:13773/");
        assert_eq!(
            endpoints[0]["compatibility"]["hostedHttpsApp"],
            "mixed-content-blocked"
        );

        assert_eq!(
            endpoints[1]["id"],
            "tailscale-magicdns:https://desktop.tail.ts.net/"
        );
        assert_eq!(endpoints[1]["label"], "Tailscale HTTPS");
        assert_eq!(endpoints[1]["httpBaseUrl"], "https://desktop.tail.ts.net/");
        assert_eq!(endpoints[1]["wsBaseUrl"], "wss://desktop.tail.ts.net/");
        assert_eq!(endpoints[1]["status"], "available");
        assert_eq!(
            endpoints[1]["compatibility"]["hostedHttpsApp"],
            "compatible"
        );
    }

    #[test]
    fn tailnet_ipv4_endpoints_are_unavailable_while_the_listener_is_loopback_only() {
        let config = BackendRunConfig {
            environment_id: "primary".to_string(),
            label: "Local".to_string(),
            running_distro: None,
            port: 13773,
            bind_host: "127.0.0.1".to_string(),
            local_host: "127.0.0.1".to_string(),
            desktop_bootstrap_token: "desktop-token".to_string(),
            server_exposure_mode: "local-only".to_string(),
            endpoint_url: None,
            advertised_host: None,
        };
        let status = TailscaleStatus {
            magic_dns_name: None,
            tailnet_ipv4_addresses: vec!["100.100.100.100".to_string()],
        };

        let endpoints =
            tailscale_endpoints_for_status(&config, &status, false).expect("endpoints build");

        assert_eq!(endpoints.len(), 1);
        // A tailnet address can only accept connections once the native
        // listener binds wide; it is never advertised as available before
        // that, unlike the previous hard-coded status.
        assert_eq!(endpoints[0]["status"], "unavailable");
    }

    #[test]
    fn an_unanswered_magic_dns_name_is_not_offered_and_no_setup_is_suggested() {
        let config = BackendRunConfig {
            environment_id: "primary".to_string(),
            label: "Local".to_string(),
            running_distro: None,
            port: 13773,
            bind_host: "127.0.0.1".to_string(),
            local_host: "127.0.0.1".to_string(),
            desktop_bootstrap_token: "desktop-token".to_string(),
            server_exposure_mode: "local-only".to_string(),
            endpoint_url: None,
            advertised_host: None,
        };
        let status = TailscaleStatus {
            magic_dns_name: Some("desktop.tail.ts.net".to_string()),
            tailnet_ipv4_addresses: Vec::new(),
        };

        let endpoints =
            tailscale_endpoints_for_status(&config, &status, false).expect("endpoint should build");

        assert!(endpoints.is_empty(), "{endpoints:?}");
    }

    #[test]
    fn maps_desktop_theme_values_to_tauri_theme() {
        assert_eq!(
            desktop_theme_to_tauri_theme("system").expect("system theme"),
            None
        );
        assert_eq!(
            desktop_theme_to_tauri_theme("light").expect("light theme"),
            Some(tauri::Theme::Light)
        );
        assert_eq!(
            desktop_theme_to_tauri_theme("dark").expect("dark theme"),
            Some(tauri::Theme::Dark)
        );

        let error = desktop_theme_to_tauri_theme("sepia").expect_err("invalid theme");
        assert!(error.contains("Unsupported desktop theme"));
    }

    #[tokio::test]
    async fn fetch_environment_descriptor_requests_well_known_endpoint() {
        let (base_url, requests) = spawn_json_test_server(r#"{"environmentId":"env-tauri"}"#);

        let descriptor = desktop_bridge_fetch_environment_descriptor(base_url)
            .await
            .expect("descriptor request should succeed");

        assert_eq!(
            descriptor,
            serde_json::json!({ "environmentId": "env-tauri" })
        );
        let request = requests.recv().expect("request should be captured");
        assert!(request.starts_with("GET /.well-known/bibcode/environment HTTP/1.1"));
    }

    #[tokio::test]
    async fn remote_environment_requests_map_status_and_json_errors() {
        let (base_url, requests) =
            spawn_http_test_server(503, "Unavailable", r#"{"error":"down"}"#);
        let error = desktop_bridge_fetch_environment_descriptor(base_url)
            .await
            .expect_err("non-success status should fail");
        assert_eq!(
            error,
            "[ssh_http:503] SSH remote API request failed during fetch-environment-descriptor."
        );
        assert!(
            requests
                .recv()
                .expect("failed request should be captured")
                .starts_with("GET /.well-known/bibcode/environment HTTP/1.1")
        );

        let (base_url, requests) = spawn_json_test_server("not-json");
        let error = desktop_bridge_fetch_environment_descriptor(base_url)
            .await
            .expect_err("malformed JSON should fail");
        assert!(error.starts_with("Could not decode the environment API response:"));
        requests
            .recv()
            .expect("malformed response request should be captured");

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("closed endpoint fixture");
        let base_url = format!(
            "http://{}",
            listener.local_addr().expect("closed endpoint address")
        );
        drop(listener);
        assert!(
            desktop_bridge_fetch_environment_descriptor(base_url.clone())
                .await
                .is_err()
        );
        assert!(
            desktop_bridge_issue_ssh_web_socket_ticket(base_url.clone(), "token".to_string(),)
                .await
                .is_err()
        );
        assert!(
            desktop_bridge_bootstrap_ssh_bearer_session(base_url, "credential".to_string(), None)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn fetch_ssh_session_state_routes_with_bearer_authorization() {
        let (base_url, requests) = spawn_json_test_server(r#"{"status":"authenticated"}"#);

        let state =
            desktop_bridge_fetch_ssh_session_state(base_url, "session-bearer-token".to_string())
                .await
                .expect("session state should load");

        assert_eq!(state, json!({ "status": "authenticated" }));
        let request = requests.recv().expect("request should be captured");
        assert!(request.starts_with("GET /api/auth/session HTTP/1.1"));
        assert!(request.contains("authorization: Bearer session-bearer-token"));
    }

    #[tokio::test]
    async fn bootstrap_ssh_bearer_session_posts_oauth_token_exchange() {
        let (base_url, requests) =
            spawn_json_test_server(r#"{"access_token":"bearer-token","token_type":"Bearer"}"#);

        let session = desktop_bridge_bootstrap_ssh_bearer_session(
            base_url,
            "bootstrap-token".to_string(),
            Some(vec![
                "orchestration:read".to_string(),
                "terminal:operate".to_string(),
            ]),
        )
        .await
        .expect("bootstrap request should succeed");

        assert_eq!(
            session,
            serde_json::json!({ "access_token": "bearer-token", "token_type": "Bearer" })
        );
        let request = requests.recv().expect("request should be captured");
        assert!(request.starts_with("POST /oauth/token HTTP/1.1"));
        assert!(request.contains("subject_token=bootstrap-token"));
        assert!(
            request
                .contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange")
        );
        assert!(request.contains("client_label=BiBCode+Tauri+Desktop"));
        assert!(
            request.contains("scope=orchestration%3Aread+terminal%3Aoperate"),
            "{request}"
        );
    }

    #[tokio::test]
    async fn bootstrap_ssh_bearer_session_omits_scope_when_none_is_requested() {
        let (base_url, requests) =
            spawn_json_test_server(r#"{"access_token":"bearer-token","token_type":"Bearer"}"#);

        desktop_bridge_bootstrap_ssh_bearer_session(base_url, "bootstrap-token".to_string(), None)
            .await
            .expect("bootstrap request should succeed");

        let request = requests.recv().expect("request should be captured");
        assert!(!request.contains("scope="), "{request}");
    }

    #[tokio::test]
    async fn issue_web_socket_ticket_sends_bearer_authorization() {
        let (base_url, requests) =
            spawn_json_test_server(r#"{"ticket":"ticket-1","expiresAt":"2026-07-08T00:00:00Z"}"#);

        let ticket =
            desktop_bridge_issue_ssh_web_socket_ticket(base_url, "bearer-token".to_string())
                .await
                .expect("ticket request should succeed");

        assert_eq!(
            ticket,
            serde_json::json!({ "ticket": "ticket-1", "expiresAt": "2026-07-08T00:00:00Z" })
        );
        let request = requests.recv().expect("request should be captured");
        assert!(request.starts_with("POST /api/auth/websocket-ticket HTTP/1.1"));
        assert!(request.contains("authorization: Bearer bearer-token"));
    }

    #[test]
    fn app_restart_guard_refuses_update_and_project_data_operations() {
        assert!(ensure_app_restart_allowed(false, false).is_ok());
        for (coordination, installing) in [(true, false), (false, true), (true, true)] {
            assert_eq!(
                ensure_app_restart_allowed(coordination, installing).expect_err("restart is busy"),
                "BiBCode can't restart while an update or project-data operation is running."
            );
        }
    }

    #[test]
    fn ssh_discovery_requires_an_isolated_mock_app_root() {
        use tauri::test::{mock_builder, mock_context, noop_assets};

        let app = mock_builder()
            .build(mock_context(noop_assets()))
            .expect("mock Tauri app");

        let error = desktop_bridge_discover_ssh_hosts(app.handle().clone())
            .expect_err("missing discovery fixtures must not fall back to the host home");
        assert!(error.contains("isolated test data root"), "{error}");
    }

    #[test]
    fn tauri_ipc_handlers_preserve_runtime_agnostic_bridge_contracts() {
        use crate::config::IsolatedTestDataRoot;
        use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};

        let temp = tempfile::tempdir().expect("isolated desktop data root");
        let ssh_config = tempfile::NamedTempFile::new().expect("empty SSH config");
        let discovery_ssh = temp.path().join("data-root/home/.ssh");
        fs::create_dir_all(&discovery_ssh).expect("create isolated SSH discovery fixture");
        fs::write(
            discovery_ssh.join("config"),
            "Host bridge-fixture\n  HostName 127.0.0.1\n",
        )
        .expect("write discovery config");
        fs::write(
            discovery_ssh.join("known_hosts"),
            "bridge-known.invalid ssh-ed25519 fixture-key\n",
        )
        .expect("write discovery known hosts");
        // Use the generated application context so IPC exercises the same command
        // permissions as the production desktop shell.
        let mut context = crate::desktop_context();
        context.config_mut().identifier =
            format!("com.bibcode.bridge-tests-{}", std::process::id());
        let app = mock_builder()
            .manage(IsolatedTestDataRoot::new(temp.path().join("data-root")))
            .manage(BackendSupervisor::new())
            .manage(ServerExposureCoordinator::default())
            .manage(ConnectionCatalogCoordinator::new())
            .manage(NativeContextMenuManager::new())
            .manage(
                SshEnvironmentManager::new()
                    .with_ssh_config_file_for_test(ssh_config.path().to_path_buf()),
            )
            .manage(SshPasswordPromptManager::new())
            .manage(DesktopUpdateManager::new())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .invoke_handler(tauri::generate_handler![
                desktop_bridge_get_bridge_metadata,
                desktop_bridge_get_app_branding,
                desktop_bridge_get_local_environment_bootstraps,
                desktop_bridge_get_project_data_statuses,
                desktop_bridge_restore_project_data,
                desktop_bridge_start_empty_project_data,
                desktop_bridge_retry_project_data,
                desktop_bridge_restart_app,
                desktop_bridge_open_project_data_path,
                desktop_bridge_export_project_data_diagnostics,
                desktop_bridge_get_client_settings,
                desktop_bridge_set_client_settings,
                desktop_bridge_get_connection_catalog,
                desktop_bridge_set_connection_catalog,
                desktop_bridge_compare_connection_catalog,
                desktop_bridge_compare_and_set_connection_catalog,
                desktop_bridge_clear_connection_catalog,
                desktop_bridge_discover_ssh_hosts,
                desktop_bridge_ensure_ssh_environment,
                desktop_bridge_disconnect_ssh_environment,
                desktop_bridge_ssh_forward,
                desktop_bridge_release_ssh_forward,
                desktop_bridge_fetch_environment_descriptor,
                desktop_bridge_bootstrap_ssh_bearer_session,
                desktop_bridge_fetch_ssh_session_state,
                desktop_bridge_issue_ssh_web_socket_ticket,
                desktop_bridge_resolve_ssh_password_prompt,
                desktop_bridge_get_server_exposure_state,
                desktop_bridge_apply_server_exposure,
                desktop_bridge_set_tailscale_serve_enabled,
                desktop_bridge_get_advertised_endpoints,
                desktop_bridge_get_wsl_state,
                desktop_bridge_set_wsl_backend_enabled,
                desktop_bridge_set_wsl_distro,
                desktop_bridge_set_wsl_only,
                desktop_bridge_get_linux_software_rendering,
                desktop_bridge_set_linux_software_rendering,
                desktop_bridge_set_theme,
                desktop_bridge_show_context_menu,
                desktop_bridge_get_update_state,
                desktop_bridge_check_for_update,
                desktop_bridge_download_update,
                desktop_bridge_install_update,
                desktop_bridge_pick_folder,
                desktop_bridge_save_diagnostic_logs,
                desktop_bridge_save_text_file,
                desktop_bridge_reply_close_request,
                desktop_bridge_pick_files,
                desktop_bridge_download_to_folder,
                desktop_bridge_upload_file,
                desktop_bridge_confirm,
                desktop_bridge_open_external,
                desktop_bridge_open_in_file_manager,
                desktop_bridge_write_clipboard_image,
                desktop_bridge_write_clipboard_text,
                desktop_bridge_read_clipboard_text,
            ])
            .build(context)
            .expect("mock Tauri app");
        app.manage(crate::clipboard_text::ClipboardReadGate::default());
        #[cfg(target_os = "linux")]
        app.manage(crate::linux_theme::LinuxThemeState::default());
        // Tauri on Windows and Linux otherwise puts webview data in the identifier's local app-data
        // folder, which outlives the test process.
        // A folder an earlier run with this process id left behind is the test's own.
        let local_app_data = app
            .path()
            .app_local_data_dir()
            .expect("local app-data folder");
        let _ = std::fs::remove_dir_all(&local_app_data);
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .data_directory(temp.path().join("webview-data"))
            .build()
            .expect("mock webview");
        assert!(
            !local_app_data.exists(),
            "the test leaves nothing in the local app-data folder"
        );
        let invoke = |cmd: &str, body: Value| {
            get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: cmd.to_owned(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: if cfg!(any(windows, target_os = "android")) {
                        "http://tauri.localhost"
                    } else {
                        "tauri://localhost"
                    }
                    .parse()
                    .unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_owned(),
                },
            )
            .map(|body| body.deserialize::<Value>().unwrap())
        };
        let test_state_dir = state_dir(app.handle()).expect("isolated mock state directory");
        let metadata = invoke("desktop_bridge_get_bridge_metadata", json!({})).unwrap();
        assert_eq!(metadata["host"], "tauri");
        assert_eq!(
            invoke("desktop_bridge_get_local_environment_bootstraps", json!({})).unwrap(),
            json!([])
        );
        assert_eq!(
            invoke("desktop_bridge_get_project_data_statuses", json!({})).unwrap(),
            json!([])
        );
        assert!(
            invoke("desktop_bridge_get_app_branding", json!({})).unwrap()["displayName"]
                .is_string()
        );
        let client_settings = invoke("desktop_bridge_get_client_settings", json!({})).unwrap();
        assert!(client_settings.is_null() || client_settings.is_object());
        let catalog = invoke("desktop_bridge_get_connection_catalog", json!({})).unwrap();
        assert!(catalog.is_null() || catalog.is_string());
        assert_eq!(
            invoke(
                "desktop_bridge_compare_connection_catalog",
                json!({"expectedCatalog": catalog.clone()}),
            )
            .unwrap(),
            true
        );
        assert_eq!(
            invoke(
                "desktop_bridge_compare_and_set_connection_catalog",
                json!({"expectedCatalog":"stale-catalog","nextCatalog":"ignored-catalog"}),
            )
            .unwrap(),
            false
        );
        #[cfg(not(target_os = "windows"))]
        assert_eq!(
            invoke(
                "desktop_bridge_compare_and_set_connection_catalog",
                json!({"expectedCatalog":null,"nextCatalog":"must-not-persist"}),
            )
            .expect_err("unprotected native catalog writes must fail closed"),
            "Could not update the protected connection catalog."
        );
        assert_eq!(
            invoke("desktop_bridge_discover_ssh_hosts", json!({})).unwrap(),
            json!([
                {"alias":"bridge-fixture","hostname":"bridge-fixture","username":null,"port":null,"source":"ssh-config"},
                {"alias":"bridge-known.invalid","hostname":"bridge-known.invalid","username":null,"port":null,"source":"known-hosts"},
            ])
        );
        assert!(invoke("desktop_bridge_get_wsl_state", json!({})).unwrap()["enabled"].is_boolean());
        assert!(
            invoke("desktop_bridge_get_server_exposure_state", json!({}))
                .unwrap()
                .is_object()
        );
        assert_eq!(
            invoke("desktop_bridge_get_advertised_endpoints", json!({})).unwrap(),
            json!([])
        );
        assert_eq!(
            invoke(
                "desktop_bridge_show_context_menu",
                json!({"items":[],"position":null}),
            )
            .unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke(
                "desktop_bridge_open_external",
                json!({"url":"file:///tmp/blocked"}),
            )
            .unwrap(),
            false
        );
        assert!(
            invoke(
                "desktop_bridge_write_clipboard_image",
                json!({"input":{"dataBase64":"","mimeType":"image/png"}}),
            )
            .expect_err("empty clipboard image payload must fail")
            .as_str()
            .unwrap_or_default()
            .contains("empty")
        );
        assert_eq!(
            invoke(
                "desktop_bridge_write_clipboard_text",
                json!({"text":"copied text"}),
            )
            .unwrap(),
            Value::Null
        );
        assert!(
            invoke(
                "desktop_bridge_write_clipboard_text",
                json!({"text":"bad\0nul"}),
            )
            .expect_err("embedded NUL clipboard text must fail")
            .as_str()
            .unwrap_or_default()
            .contains("NUL")
        );
        assert!(
            invoke("desktop_bridge_read_clipboard_text", json!({}))
                .expect_err("unarmed clipboard read must fail")
                .as_str()
                .unwrap_or_default()
                .contains("Edit > Paste")
        );
        app.state::<crate::clipboard_text::ClipboardReadGate>()
            .arm();
        assert_eq!(
            invoke("desktop_bridge_read_clipboard_text", json!({})).unwrap(),
            ""
        );
        assert!(
            invoke("desktop_bridge_read_clipboard_text", json!({}))
                .expect_err("clipboard read gate must be one-shot")
                .as_str()
                .unwrap_or_default()
                .contains("Edit > Paste")
        );
        assert_eq!(
            invoke("desktop_bridge_set_theme", json!({"theme":"unsupported"}))
                .expect_err("unsupported theme"),
            "Unsupported desktop theme: unsupported"
        );
        #[cfg(target_os = "linux")]
        let system_theme_reads = {
            use std::sync::{
                Arc,
                atomic::{AtomicUsize, Ordering},
            };

            assert_eq!(
                invoke("desktop_bridge_set_theme", json!({"theme":"system"}))
                    .expect_err("missing test reader must never read the host portal"),
                "mock Tauri apps must install an isolated system theme reader"
            );
            let reads = Arc::new(AtomicUsize::new(0));
            let reader_calls = Arc::clone(&reads);
            app.manage(TestSystemThemeReader(Arc::new(move || {
                // Exercise both the configured scheme and unavailable-portal
                // fallback through the real worker used by the IPC handler.
                match reader_calls.fetch_add(1, Ordering::SeqCst) {
                    0 => Some(tauri::Theme::Dark),
                    1 => None,
                    _ => panic!("explicit themes must not consult the system theme reader"),
                }
            })));
            reads
        };
        for theme in ["dark", "system", "light", "system"] {
            assert!(invoke("desktop_bridge_set_theme", json!({"theme":theme})).is_ok());
        }
        #[cfg(target_os = "linux")]
        assert_eq!(
            system_theme_reads.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "only system selections should read the injected portal source"
        );
        for command in [
            "desktop_bridge_get_update_state",
            "desktop_bridge_check_for_update",
            "desktop_bridge_download_update",
            "desktop_bridge_install_update",
        ] {
            assert!(
                invoke(command, json!({})).unwrap().is_object(),
                "{command} should return its update state",
            );
        }
        let unsupported_exposure = invoke(
            "desktop_bridge_apply_server_exposure",
            json!({"desired":"public-internet"}),
        )
        .expect_err("unsupported mode");
        assert!(
            unsupported_exposure
                .as_str()
                .is_some_and(|error| error.contains("Unsupported server exposure mode"))
        );
        assert!(
            invoke(
                "desktop_bridge_set_client_settings",
                json!({"settings":{"theme":"dark"}}),
            )
            .is_ok()
        );
        assert_eq!(
            invoke("desktop_bridge_get_client_settings", json!({})).unwrap()["theme"],
            "dark"
        );
        let set_catalog = invoke(
            "desktop_bridge_set_connection_catalog",
            json!({"catalog":"test-catalog"}),
        );
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                set_catalog.expect("Windows DPAPI should protect the catalog"),
                true
            );
            assert_eq!(
                invoke(
                    "desktop_bridge_compare_and_set_connection_catalog",
                    json!({"expectedCatalog":"test-catalog","nextCatalog":"winner-catalog"}),
                )
                .unwrap(),
                true
            );
            assert_eq!(
                invoke("desktop_bridge_get_connection_catalog", json!({})).unwrap(),
                "winner-catalog"
            );
            assert_eq!(
                invoke(
                    "desktop_bridge_compare_and_set_connection_catalog",
                    json!({"expectedCatalog":"test-catalog","nextCatalog":"loser-catalog"}),
                )
                .unwrap(),
                false
            );
        }
        #[cfg(not(target_os = "windows"))]
        assert!(
            set_catalog.is_err(),
            "catalog persistence must fail closed without platform protection",
        );
        assert!(invoke("desktop_bridge_clear_connection_catalog", json!({})).is_ok());
        // Valid exposure transitions are covered with fake operations in the
        // server_exposure tests. This runtime-agnostic IPC smoke must not
        // mutate the Windows host firewall.
        // Removed: an older web bundle gets the structured unsupported answer.
        let removed = invoke(
            "desktop_bridge_set_tailscale_serve_enabled",
            json!({"input":{"enabled":false,"port":443}}),
        )
        .expect_err("Tailscale Serve is no longer managed");
        assert_eq!(removed["code"], "tauri_capability_unsupported");
        assert!(
            invoke(
                "desktop_bridge_set_wsl_backend_enabled",
                json!({"enabled":false}),
            )
            .is_ok()
        );
        assert!(
            invoke(
                "desktop_bridge_set_wsl_distro",
                json!({"distro":"Ubuntu-24.04"}),
            )
            .is_ok()
        );
        let invalid_target = json!({
            "target": {"alias":"","hostname":"","username":null,"port":null},
            "options": null,
        });
        assert!(invoke("desktop_bridge_ensure_ssh_environment", invalid_target).is_err());
        assert!(
            invoke(
                "desktop_bridge_disconnect_ssh_environment",
                json!({
                    "target": {"alias":"","hostname":"","username":null,"port":null},
                }),
            )
            .is_err()
        );
        let unreachable_target = json!({
            "alias":"",
            "hostname":"127.0.0.1",
            "username":null,
            "port":1,
        });
        assert!(
            invoke(
                "desktop_bridge_ensure_ssh_environment",
                json!({"target":unreachable_target,"options":null}),
            )
            .is_err()
        );
        assert!(
            invoke(
                "desktop_bridge_disconnect_ssh_environment",
                json!({"target":unreachable_target}),
            )
            .is_err()
        );
        assert_eq!(
            invoke(
                "desktop_bridge_ssh_forward",
                json!({"target":unreachable_target,"remotePort":5173}),
            )
            .unwrap_err(),
            json!("SSH connection is not active."),
        );
        assert!(
            invoke(
                "desktop_bridge_release_ssh_forward",
                json!({"target":unreachable_target,"remotePort":5173}),
            )
            .is_ok()
        );
        assert!(
            invoke(
                "desktop_bridge_save_diagnostic_logs",
                json!({"filename":"../blocked.zip","bytes":[80,75]}),
            )
            .is_err()
        );
        assert!(
            invoke(
                "desktop_bridge_save_text_file",
                json!({"suggestedName":"../blocked.md","contents":"# Plan"}),
            )
            .is_err()
        );
        for (command, arguments) in [
            (
                "desktop_bridge_download_to_folder",
                json!({"url":"file:///etc/passwd","directory":"/does/not/matter","fileName":"a.txt"}),
            ),
            (
                "desktop_bridge_upload_file",
                json!({"url":"file:///etc/passwd","path":"/does/not/matter"}),
            ),
        ] {
            let error = invoke(command, arguments).unwrap_err();
            assert!(
                error
                    .as_str()
                    .is_some_and(|error| error.contains("is not allowed")),
                "unexpected validation result for {command}: {error}",
            );
        }
        let handle = app.handle();
        assert!(app_branding(handle)["displayName"].is_string());
        assert!(
            client_settings_path(handle)
                .unwrap()
                .ends_with(CLIENT_SETTINGS_FILE_NAME)
        );
        assert!(
            connection_catalog_path(handle)
                .unwrap()
                .ends_with(CONNECTION_CATALOG_FILE_NAME)
        );
        assert!(
            desktop_settings_path(handle)
                .unwrap()
                .ends_with(DESKTOP_SETTINGS_FILE_NAME)
        );
        let settings = read_desktop_settings(handle).expect("desktop settings should read");
        assert!(
            resolve_pick_folder_dialog_default_path(
                handle,
                &settings,
                Some(&json!({"initialPath":test_state_dir})),
            )
            .is_some()
        );
        assert!(
            resolve_pick_folder_dialog_default_path(
                handle,
                &settings,
                Some(&json!({"targetEnvironmentId":"wsl:Ubuntu-24.04"})),
            )
            .is_some()
        );
        assert!(
            dialog_file_path_to_string(tauri_plugin_dialog::FilePath::Path(
                test_state_dir.join("selected"),
            ))
            .expect("filesystem dialog path should normalize")
            .ends_with("selected")
        );
        assert!(
            dialog_file_path_to_string(tauri_plugin_dialog::FilePath::Url(
                url::Url::parse("https://example.test/not-a-file").unwrap(),
            ))
            .is_err()
        );
        assert!(invoke("desktop_bridge_open_external", json!({"url":"not a URL"}),).is_err());

        for (command, arguments) in [
            (
                "desktop_bridge_fetch_environment_descriptor",
                json!({"httpBaseUrl":"file:///tmp/blocked"}),
            ),
            (
                "desktop_bridge_bootstrap_ssh_bearer_session",
                json!({
                    "httpBaseUrl":"file:///tmp/blocked",
                    "credential":"credential",
                }),
            ),
            (
                "desktop_bridge_fetch_ssh_session_state",
                json!({
                    "httpBaseUrl":"file:///tmp/blocked",
                    "bearerToken":"bearer-token",
                }),
            ),
            (
                "desktop_bridge_issue_ssh_web_socket_ticket",
                json!({
                    "httpBaseUrl":"file:///tmp/blocked",
                    "bearerToken":"bearer-token",
                }),
            ),
        ] {
            let error = invoke(command, arguments).unwrap_err();
            assert!(
                error
                    .as_str()
                    .is_some_and(|error| error.contains("must use HTTP or HTTPS")),
                "unexpected validation result for {command}: {error}",
            );
        }

        assert!(
            invoke(
                "desktop_bridge_resolve_ssh_password_prompt",
                json!({"requestId":"missing","password":null}),
            )
            .is_err()
        );
        for command in [
            "desktop_bridge_set_client_settings",
            "desktop_bridge_set_connection_catalog",
            "desktop_bridge_ensure_ssh_environment",
            "desktop_bridge_disconnect_ssh_environment",
            "desktop_bridge_ssh_forward",
            "desktop_bridge_release_ssh_forward",
            "desktop_bridge_set_tailscale_serve_enabled",
            "desktop_bridge_set_wsl_backend_enabled",
            "desktop_bridge_set_wsl_only",
            "desktop_bridge_set_linux_software_rendering",
            "desktop_bridge_confirm",
        ] {
            assert!(
                invoke(command, json!({})).is_err(),
                "{command} should reject missing command arguments",
            );
        }
    }

    #[test]
    fn a_dialog_left_open_leaves_the_async_runtime_free() {
        let (finished, result) = mpsc::channel();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("test runtime");
            runtime.block_on(async {
                // A dialog nobody answers, as one left open on a test runner.
                let _open = tokio::spawn(await_dialog::<bool>(std::mem::forget));
                tokio::task::yield_now().await;
                let other = tokio::spawn(async { "served" });
                let _ = finished.send(other.await.expect("other task"));
            });
        });
        assert_eq!(
            result.recv_timeout(Duration::from_secs(5)),
            Ok("served"),
            "an open dialog held the runtime's only thread"
        );
    }

    #[test]
    fn a_dialog_that_drops_its_answer_reports_an_error() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        assert_eq!(
            runtime.block_on(await_dialog::<bool>(drop)),
            Err("The dialog closed without an answer.".to_owned())
        );
    }

    #[tokio::test]
    async fn boxed_bridge_command_future_remains_small_and_drops_cleanly() {
        use crate::config::IsolatedTestDataRoot;
        use tauri::test::{mock_builder, mock_context, noop_assets};

        let temp = tempfile::tempdir().expect("isolated desktop data root");
        let app = mock_builder()
            .manage(IsolatedTestDataRoot::new(temp.path().join("data-root")))
            .manage(BackendSupervisor::new())
            .manage(ServerExposureCoordinator::default())
            .build(mock_context(noop_assets()))
            .expect("mock Tauri app");

        let wsl_future = desktop_bridge_set_wsl_backend_enabled(
            app.handle().clone(),
            app.state::<BackendSupervisor>(),
            app.state::<ServerExposureCoordinator>(),
            false,
        );
        let wsl_size = std::mem::size_of_val(&wsl_future);
        drop(wsl_future);
        assert!(
            wsl_size <= 4096,
            "desktop_bridge_set_wsl_backend_enabled future too large: {wsl_size} bytes"
        );

        let exposure_future = desktop_bridge_apply_server_exposure(
            app.handle().clone(),
            app.state::<BackendSupervisor>(),
            app.state::<ServerExposureCoordinator>(),
            "local-only".to_owned(),
            None,
        );
        let exposure_size = std::mem::size_of_val(&exposure_future);
        drop(exposure_future);
        assert!(
            exposure_size <= 4096,
            "desktop_bridge_apply_server_exposure future too large: {exposure_size} bytes"
        );

        let save_future = desktop_bridge_save_text_file(
            app.handle().clone(),
            "large.txt".to_owned(),
            "x".repeat(MAX_SAVED_TEXT_BYTES),
        );
        let save_size = std::mem::size_of_val(&save_future);
        drop(save_future);
        assert!(
            save_size <= 4096,
            "desktop_bridge_save_text_file future with 8 MiB payload too large: {save_size} bytes"
        );

        let coordinator = ServerExposureCoordinator::default();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (_never_tx, never_rx) = tokio::sync::oneshot::channel::<()>();
        let mut inflight = crate::box_desktop_command(async {
            coordinator
                .run_exclusive(async {
                    let _ = entered_tx.send(());
                    let _ = never_rx.await;
                })
                .await
        });
        tokio::select! {
            biased;
            _ = &mut inflight => panic!("in-flight future should stay pending"),
            entered = entered_rx => entered.expect("lock holder should enter"),
        }
        drop(inflight);

        let next = tokio::time::timeout(
            Duration::from_secs(2),
            coordinator.run_exclusive(async { 42_u8 }),
        )
        .await
        .expect("dropping boxed future must release ServerExposureCoordinator lock");
        assert_eq!(next, 42);
    }

    struct StubWslCommandResolver {
        command_path: PathBuf,
        calls: Arc<AtomicUsize>,
    }

    impl WslCommandResolver for StubWslCommandResolver {
        fn command(&self) -> Command {
            self.calls.fetch_add(1, AtomicOrdering::SeqCst);
            Command::new(&self.command_path)
        }

        fn server_binary_candidates(&self) -> Result<Vec<PathBuf>, String> {
            Ok(Vec::new())
        }
    }

    #[tokio::test]
    async fn boxed_bridge_commands_preserve_native_valid_and_structured_error_contracts() {
        use crate::config::IsolatedTestDataRoot;
        use tauri::test::mock_builder;

        let temp = tempfile::tempdir().expect("isolated desktop data root");
        let wsl_calls = Arc::new(AtomicUsize::new(0));
        let backend = BackendSupervisor::with_wsl_resolver(Arc::new(StubWslCommandResolver {
            command_path: temp.path().join("stub-missing-wsl.exe"),
            calls: Arc::clone(&wsl_calls),
        }));
        let mut context = crate::desktop_context();
        context.config_mut().identifier =
            format!("com.bibcode.bridge-boxing-tests-{}", std::process::id());
        let app = mock_builder()
            .manage(IsolatedTestDataRoot::new(temp.path().join("data-root")))
            .manage(backend)
            .manage(ServerExposureCoordinator::default())
            .manage(SshEnvironmentManager::new())
            .manage(SshPasswordPromptManager::new())
            .manage(DesktopUpdateManager::new())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .expect("mock Tauri app");

        let statuses = desktop_bridge_get_project_data_statuses(app.state::<BackendSupervisor>())
            .await
            .expect("empty project-data statuses should succeed");
        assert_eq!(statuses, json!([]));

        let endpoints = desktop_bridge_get_advertised_endpoints(app.state::<BackendSupervisor>())
            .await
            .expect("advertised endpoints without running server should succeed");
        assert!(endpoints.is_empty());

        let wsl = desktop_bridge_set_wsl_backend_enabled(
            app.handle().clone(),
            app.state::<BackendSupervisor>(),
            app.state::<ServerExposureCoordinator>(),
            false,
        )
        .await
        .expect("disabling WSL backend should succeed");
        assert_eq!(wsl["enabled"], false);
        assert_eq!(wsl["available"], false);
        assert_eq!(wsl["distros"], json!([]));
        #[cfg(target_os = "windows")]
        assert_eq!(
            wsl_calls.load(AtomicOrdering::SeqCst),
            1,
            "WSL discovery must route through BackendSupervisor's WslCommandResolver"
        );

        let update = desktop_bridge_check_for_update(
            app.handle().clone(),
            app.state::<DesktopUpdateManager>(),
        )
        .await
        .expect("update check command should preserve object return");
        assert!(update.is_object());

        let linux_rendering = desktop_bridge_set_linux_software_rendering(
            app.handle().clone(),
            app.state::<ServerExposureCoordinator>(),
            true,
        )
        .await;
        #[cfg(not(target_os = "linux"))]
        {
            let err = linux_rendering.expect_err("non-Linux host must return structured JSON Err");
            assert_eq!(err["code"], "tauri_capability_unsupported");
            assert_eq!(err["method"], "setLinuxSoftwareRendering");
        }
        #[cfg(target_os = "linux")]
        {
            let value = linux_rendering.expect("Linux software rendering toggle should persist");
            assert_eq!(value["enabled"], true);
        }

        let download_err = desktop_bridge_download_to_folder(
            "file:///etc/passwd".to_owned(),
            temp.path().to_string_lossy().into_owned(),
            "a.txt".to_owned(),
        )
        .await
        .expect_err("non-http download URL must fail");
        assert!(download_err.contains("is not allowed"), "{download_err}");

        let save_err = desktop_bridge_save_text_file(
            app.handle().clone(),
            "../blocked.md".to_owned(),
            "# Plan".to_owned(),
        )
        .await
        .expect_err("traversal filename must fail");
        assert!(
            save_err.contains("plain name with an extension"),
            "{save_err}"
        );
    }
}
