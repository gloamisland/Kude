//! Socket lifetimes are scoped to the private worker pipe. Closing a project
//! cancels even an in-flight TLS handshake. Only the relay's connect route is valid.
use crate::service::Service;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Error, Message},
};
struct Socket {
    tx: mpsc::Sender<String>,
    task: tauri::async_runtime::JoinHandle<()>,
}
impl Drop for Socket {
    fn drop(&mut self) {
        self.task.abort();
    }
}
#[derive(Default)]
pub struct Sockets(HashMap<u64, Socket>);

struct Peer {
    service: Weak<Service>,
    id: u64,
}
impl Peer {
    async fn emit(&self, event: &str, data: Value) -> Result<(), u16> {
        let msg = json!({"relaySocket":self.id,"event":event,"data":data});
        let svc = self.service.upgrade().ok_or(1006u16)?;
        tokio::task::spawn_blocking(move || svc.send(&msg))
            .await
            .map_err(|_| 1006u16)?
            .map_err(|_| 1006u16)
    }
    async fn run(
        &self,
        url: String,
        auth: String,
        mut rx: mpsc::Receiver<String>,
    ) -> Result<(), u16> {
        let url = reqwest::Url::parse(&url).map_err(|_| 1006u16)?;
        if !url.path().ends_with("/v1/connect")
            || url.query().is_some()
            || url.fragment().is_some()
            || url.password().is_some()
            || !url.username().is_empty()
            || !(url.scheme() == "wss"
                || url.scheme() == "ws"
                    && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
            || !auth.starts_with("Bearer ")
        {
            return Err(1006);
        }
        let mut req = url.as_str().into_client_request().map_err(|_| 1006u16)?;
        req.headers_mut()
            .insert("authorization", auth.parse().map_err(|_| 1006u16)?);
        let config = WebSocketConfig::default()
            .max_message_size(Some(4194304))
            .max_frame_size(Some(4194304));
        let result = timeout(
            Duration::from_secs(10),
            connect_async_with_config(req, Some(config), true),
        )
        .await
        .map_err(|_| 1006u16)?;
        let (mut stream, _) = match result {
            Ok(pair) => pair,
            Err(Error::Http(res)) if res.status().as_u16() == 429 => {
                let wait = res
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(15)
                    .clamp(1, 300);
                self.emit("throttled", json!(wait)).await?;
                return Err(1006);
            }
            Err(Error::Http(res)) if matches!(res.status().as_u16(), 401 | 403) => {
                return Err(4003)
            }
            Err(_) => return Err(1006),
        };
        self.emit("open", Value::Null).await?;
        loop {
            tokio::select! {
                outbound=rx.recv()=>{
                    let text=outbound.ok_or(1006u16)?;
                    let len=text.len();
                    timeout(Duration::from_secs(12),stream.send(Message::Text(text.into()))).await.map_err(|_|1006u16)?.map_err(|_|1006u16)?;
                    self.emit("sent",json!(len)).await?;
                }
                frame=stream.next()=>match frame {
                    Some(Ok(Message::Text(text)))=>self.emit("message",Value::String(text.to_string())).await?,
                    Some(Ok(Message::Ping(_)))=>{
                        stream.flush().await.map_err(|_|1006u16)?;
                        self.emit("ping",Value::Null).await?;
                    }
                    Some(Ok(Message::Pong(_)))=>{},
                    Some(Ok(Message::Close(reason)))=>return Err(reason.map(|r|u16::from(r.code)).unwrap_or(1000)),
                    _=>return Err(1006)
                }
            }
        }
    }
}
impl Sockets {
    pub fn handle(&mut self, svc: &Arc<Service>, msg: &Value) {
        let Some(id) = msg["socket"].as_u64() else {
            return;
        };
        match msg["op"].as_str() {
            Some("connect") => {
                let Some(url) = msg["url"].as_str().map(String::from) else {
                    return;
                };
                let Some(auth) = msg["auth"].as_str().map(String::from) else {
                    return;
                };
                let peer = Peer {
                    service: Arc::downgrade(svc),
                    id,
                };
                let (tx, rx) = mpsc::channel(64);
                let task = tauri::async_runtime::spawn(async move {
                    let code = peer.run(url, auth, rx).await.err().unwrap_or(1000);
                    let _ = peer.emit("close", json!(code)).await;
                });
                self.0.insert(id, Socket { tx, task });
            }
            Some("send") => {
                let Some(socket) = self.0.get(&id) else {
                    return;
                };
                if let Some(text) = msg["text"].as_str().filter(|s| s.len() <= 131072) {
                    if socket.tx.try_send(text.to_owned()).is_ok() {
                        return;
                    }
                }
                self.0.remove(&id);
                let service = svc.clone();
                // Do not block the pipe reader behind its own consumer.
                tauri::async_runtime::spawn_blocking(move || {
                    service.send(&json!({"relaySocket":id,"event":"close","data":1006}))
                });
            }
            Some("close") => {
                self.0.remove(&id);
            }
            _ => {}
        }
    }
}
