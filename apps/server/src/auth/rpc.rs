use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use super::{
    SessionRenewalError,
    model::{AuthAccessChange, AuthAccessEvent, SCOPE_ACCESS_WRITE},
    scope::authorization_error,
    service::AuthService,
};
use crate::{
    device::media::MediaChannel,
    rpc::{RpcRegistry, RpcSessionContext, RpcStreamChunk, RpcUnaryResult},
};

const AUTH_STREAM_CAPACITY: usize = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfirmSessionRenewalPayload {
    replacement_session_id: String,
}

pub(crate) fn register_rpc_handlers(registry: &mut RpcRegistry, auth: AuthService) {
    registry.register_unary_with_context(
        "auth.confirmPairing",
        |_request, context, _cancellation| async move {
            if context.confirm_current_pairing().await {
                Ok(json!({}))
            } else {
                Err(authorization_error(SCOPE_ACCESS_WRITE))
            }
        },
    );
    registry.register_unary_with_context(
        "auth.renewSession",
        |_request, context, _cancellation| async move {
            let (Some(principal), Some(auth)) = (context.principal(), context.auth()) else {
                return Err(SessionRenewalError::Ineligible(
                    "authenticated session is required for renewal",
                )
                .into_rpc_error());
            };
            let result = auth
                .renew_session(
                    &principal.session_id,
                    context.channel() == MediaChannel::E2ee,
                    principal.proof_key_thumbprint.as_deref(),
                )
                .await
                .map_err(|error| error.into_rpc_error())?;
            serde_json::to_value(result).map_err(|error| {
                SessionRenewalError::StoreError(error.to_string()).into_rpc_error()
            })
        },
    );
    registry.register_closing_unary_with_context(
        "auth.confirmSessionRenewal",
        |request, context, _cancellation| async move {
            let Ok(payload) =
                serde_json::from_value::<ConfirmSessionRenewalPayload>(request.payload)
            else {
                return RpcUnaryResult::plain(Err(SessionRenewalError::InvalidReplacement(
                    "replacementSessionId is required",
                )
                .into_rpc_error()));
            };
            let replacement_session_id = payload.replacement_session_id.trim();
            if replacement_session_id.is_empty() {
                return RpcUnaryResult::plain(Err(SessionRenewalError::InvalidReplacement(
                    "replacementSessionId must be non-empty",
                )
                .into_rpc_error()));
            }
            let (Some(principal), Some(auth)) = (context.principal(), context.auth()) else {
                return RpcUnaryResult::plain(Err(SessionRenewalError::Ineligible(
                    "authenticated session is required for renewal",
                )
                .into_rpc_error()));
            };
            match auth
                .confirm_session_renewal(
                    &principal.session_id,
                    replacement_session_id,
                    context.channel() == MediaChannel::E2ee,
                    principal.proof_key_thumbprint.as_deref(),
                    context.auth_connection_id(),
                )
                .await
            {
                Ok(()) => RpcUnaryResult::closing_after_reply(Ok(json!({}))),
                Err(error) => RpcUnaryResult::plain(Err(error.into_rpc_error())),
            }
        },
    );
    registry.register_stream_with_context(
        "subscribeAuthAccess",
        move |_request, context, cancellation| {
            auth_access_stream(auth.clone(), context, cancellation)
        },
    );
}

fn auth_access_stream(
    auth: AuthService,
    context: RpcSessionContext,
    cancellation: CancellationToken,
) -> mpsc::Receiver<RpcStreamChunk> {
    let (sender, receiver) = mpsc::channel(AUTH_STREAM_CAPACITY);
    tokio::spawn(async move {
        let current_session_id = context.current_session_id().unwrap_or_default().to_owned();
        let mut events = auth.subscribe_access();
        let (mut revision, pairings, clients, pending) =
            auth.access_snapshot(&current_session_id).await;
        if !send_value(
            &sender,
            &cancellation,
            snapshot_value(
                revision,
                pairings,
                clients,
                pending,
                auth.named_client_views().await,
            ),
        )
        .await
        {
            return;
        }

        loop {
            let event = tokio::select! {
                () = cancellation.cancelled() => break,
                event = events.recv() => event,
            };
            match event {
                // A change to the pending remote authorizations or the named clients (#324)
                // goes out as a snapshot that carries them, so a client that predates them
                // still decodes the stream.
                Ok(AuthAccessEvent {
                    revision: event_revision,
                    change:
                        AuthAccessChange::PendingMcpAuthorizations | AuthAccessChange::McpNamedClients,
                }) if event_revision > revision => {
                    let (snapshot_revision, pairings, clients, pending) =
                        auth.access_snapshot(&current_session_id).await;
                    revision = snapshot_revision.max(event_revision);
                    if !send_value(
                        &sender,
                        &cancellation,
                        snapshot_value(
                            revision,
                            pairings,
                            clients,
                            pending,
                            auth.named_client_views().await,
                        ),
                    )
                    .await
                    {
                        break;
                    }
                }
                Ok(event) if event.revision > revision => {
                    revision = event.revision;
                    if !send_value(
                        &sender,
                        &cancellation,
                        access_event_value(event, &current_session_id),
                    )
                    .await
                    {
                        break;
                    }
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let (snapshot_revision, pairings, clients, pending) =
                        auth.access_snapshot(&current_session_id).await;
                    revision = snapshot_revision;
                    if !send_value(
                        &sender,
                        &cancellation,
                        snapshot_value(
                            revision,
                            pairings,
                            clients,
                            pending,
                            auth.named_client_views().await,
                        ),
                    )
                    .await
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    receiver
}

async fn send_value(
    sender: &mpsc::Sender<RpcStreamChunk>,
    cancellation: &CancellationToken,
    value: Value,
) -> bool {
    tokio::select! {
        () = cancellation.cancelled() => false,
        result = sender.send(Ok(vec![value])) => result.is_ok(),
    }
}

fn snapshot_value(
    revision: u64,
    pairing_links: Vec<super::model::PairingLinkView>,
    client_sessions: Vec<super::model::ClientSessionView>,
    pending: Vec<super::model::PendingMcpAuthorizationView>,
    named_clients: Vec<super::model::McpNamedClientView>,
) -> Value {
    json!({
        "version": 1,
        "revision": revision,
        "type": "snapshot",
        "payload": {
            "pairingLinks": pairing_links,
            "clientSessions": client_sessions,
            "pendingMcpAuthorizations": pending,
            "mcpNamedClients": named_clients,
        },
    })
}

fn access_event_value(event: AuthAccessEvent, current_session_id: &str) -> Value {
    let revision = event.revision;
    match event.change {
        AuthAccessChange::PairingLinkUpserted(pairing) => json!({
            "version": 1,
            "revision": revision,
            "type": "pairingLinkUpserted",
            "payload": pairing,
        }),
        AuthAccessChange::PairingLinkRemoved { id } => json!({
            "version": 1,
            "revision": revision,
            "type": "pairingLinkRemoved",
            "payload": { "id": id },
        }),
        AuthAccessChange::ClientUpserted(mut client) => {
            client.current = client.session_id == current_session_id;
            json!({
                "version": 1,
                "revision": revision,
                "type": "clientUpserted",
                "payload": client,
            })
        }
        AuthAccessChange::ClientRemoved { session_id } => json!({
            "version": 1,
            "revision": revision,
            "type": "clientRemoved",
            "payload": { "sessionId": session_id },
        }),
        // Sent as a snapshot by the stream; never reaches here.
        AuthAccessChange::PendingMcpAuthorizations | AuthAccessChange::McpNamedClients => {
            Value::Null
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use axum::{
        Router,
        extract::{State, ws::WebSocketUpgrade},
        response::IntoResponse,
        routing::get,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{Value, json};
    use tokio::time::timeout;
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use tokio_util::sync::CancellationToken;

    use crate::{
        auth::{
            AuthService, ClientMetadata, Principal, SecretStore, default_standard_scopes,
            format_iso, now_ms,
        },
        config::ServerConfig,
        device::media::MediaChannel,
        persistence::{Database, Repositories, run_migrations},
        rpc::{RpcRegistry, RpcSessionContext, run_session},
    };

    use super::register_rpc_handlers;

    #[derive(Clone)]
    struct RenewalTestWsState {
        registry: RpcRegistry,
        principal: Principal,
        auth: AuthService,
        e2ee_shutdown: CancellationToken,
    }

    async fn upgrade_plain_ws(
        State(state): State<Arc<RenewalTestWsState>>,
        ws: WebSocketUpgrade,
    ) -> impl IntoResponse {
        ws.on_upgrade(move |socket| async move {
            let context =
                RpcSessionContext::authenticated(state.principal.clone(), state.auth.clone())
                    .with_channel(MediaChannel::Plain);
            run_session(
                socket,
                state.registry.clone(),
                context,
                CancellationToken::new(),
            )
            .await;
        })
    }

    async fn upgrade_e2ee_ws(
        State(state): State<Arc<RenewalTestWsState>>,
        ws: WebSocketUpgrade,
    ) -> impl IntoResponse {
        ws.on_upgrade(move |socket| async move {
            let context =
                RpcSessionContext::authenticated(state.principal.clone(), state.auth.clone())
                    .with_channel(MediaChannel::E2ee);
            run_session(
                socket,
                state.registry.clone(),
                context,
                state.e2ee_shutdown.clone(),
            )
            .await;
        })
    }

    async fn recv_exit(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Value {
        loop {
            let frame = timeout(Duration::from_secs(2), socket.next())
                .await
                .expect("timed out waiting for RPC Exit frame")
                .expect("WebSocket ended before RPC Exit frame")
                .expect("WebSocket frame error");
            match frame {
                ClientMessage::Text(txt) => {
                    let v: Value = serde_json::from_str(&txt).unwrap();
                    if v["_tag"] == "Exit" {
                        return v;
                    }
                }
                ClientMessage::Binary(bin) => {
                    let v: Value = serde_json::from_slice(&bin).unwrap();
                    if v["_tag"] == "Exit" {
                        return v;
                    }
                }
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn plain_ws_without_access_write_refuses_renewal_and_eligible_e2ee_self_renews() {
        let database = Database::open_in_memory().await.expect("sqlite");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database.clone());
        let secrets = tempfile::tempdir().expect("secret dir");
        let secret_store = SecretStore::new(secrets.path())
            .await
            .expect("secret store");
        let config = ServerConfig::new(".");
        let auth =
            AuthService::new_with_persistence(&config, vec![5_u8; 32], secret_store, repositories)
                .await
                .expect("auth");

        let pairing = auth
            .issue_share_pairing(
                default_standard_scopes(),
                Some("Tablet".to_owned()),
                "another-device".to_owned(),
                false,
            )
            .await
            .unwrap();
        let (issued, _) = auth
            .exchange_pairing_bootstrap(&pairing.credential, ClientMetadata::default())
            .await
            .unwrap();
        let near_expiry_ms = now_ms() + 5 * 24 * 60 * 60 * 1_000;
        auth.set_session_expiry_for_test(&issued.principal.session_id, near_expiry_ms)
            .await;
        database
            .call({
                let sid = issued.principal.session_id.clone();
                let exp = format_iso(near_expiry_ms);
                move |connection| {
                    connection.execute(
                        "UPDATE auth_sessions SET expires_at = ? WHERE session_id = ?",
                        rusqlite::params![exp, sid],
                    )?;
                    Ok(())
                }
            })
            .await
            .unwrap();

        let mut registry = RpcRegistry::empty();
        register_rpc_handlers(&mut registry, auth.clone());
        let e2ee_shutdown = CancellationToken::new();
        let state = Arc::new(RenewalTestWsState {
            registry,
            principal: issued.principal.clone(),
            auth,
            e2ee_shutdown: e2ee_shutdown.clone(),
        });
        let router = Router::new()
            .route("/plain", get(upgrade_plain_ws))
            .route("/e2ee", get(upgrade_e2ee_ws))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        // Plain channel caller without access:write must be rejected at admission with EnvironmentAuthorizationError.
        let (mut plain_ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/plain"))
            .await
            .unwrap();
        plain_ws
            .send(ClientMessage::Text(
                json!({
                    "_tag": "Request",
                    "id": "1",
                    "tag": "auth.renewSession",
                    "payload": {},
                    "headers": [],
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let plain_reply = recv_exit(&mut plain_ws).await;
        assert_eq!(
            plain_reply["exit"]["cause"][0]["error"]["_tag"], "EnvironmentAuthorizationError",
            "{plain_reply}"
        );
        let _ = plain_ws.close(None).await;

        // Same principal on E2EE channel bypasses access:write and self-renews cleanly.
        let (mut e2ee_ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/e2ee"))
            .await
            .unwrap();
        e2ee_ws
            .send(ClientMessage::Text(
                json!({
                    "_tag": "Request",
                    "id": "2",
                    "tag": "auth.renewSession",
                    "payload": {},
                    "headers": [],
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let renew_reply = recv_exit(&mut e2ee_ws).await;
        assert_eq!(renew_reply["exit"]["_tag"], "Success", "{renew_reply}");
        let replacement_id = renew_reply["exit"]["value"]["replacementSessionId"]
            .as_str()
            .unwrap()
            .to_owned();

        e2ee_ws
            .send(ClientMessage::Text(
                json!({
                    "_tag": "Request",
                    "id": "3",
                    "tag": "auth.confirmSessionRenewal",
                    "payload": { "replacementSessionId": replacement_id },
                    "headers": [],
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let confirm_reply = recv_exit(&mut e2ee_ws).await;
        assert_eq!(confirm_reply["exit"]["_tag"], "Success", "{confirm_reply}");
        timeout(Duration::from_secs(2), e2ee_shutdown.cancelled())
            .await
            .expect("confirming renewal must close the RPC session");

        let _ = e2ee_ws.close(None).await;
        server_task.abort();
        database.close().await;
    }
}
