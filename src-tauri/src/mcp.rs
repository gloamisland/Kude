//! Stdio transport for ordinary MCP clients. Host-specific channels retain
//! their own bridge until thread proof and push notifications are supported.
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Mutex, task::JoinHandle, time::sleep};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    endpoint: PathBuf,
    project_id: String,
    agent_id: String,
    key: String,
}

#[derive(Deserialize, PartialEq, Clone)]
struct Endpoint {
    port: u16,
    instance: Option<String>,
    pid: Option<u32>,
}

struct Session {
    client: Client,
    grant: Grant,
    lease: String,
    attached: Mutex<Option<Endpoint>>,
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    let error = "无法读取本机连接信息，请打开 Kude 后重新接入";
    let file = std::fs::File::open(path).map_err(|_| error)?;
    serde_json::from_reader(file.take(65536)).map_err(|_| error.into())
}

impl Session {
    async fn post(&self, target: &Endpoint, action: &str, params: Value) -> Result<Value, String> {
        let body = json!({"action":action,"params":params,"lease":self.lease,
            "projectId":self.grant.project_id,"agentId":self.grant.agent_id,"codexClient":false})
        .to_string();
        let request = || {
            self.client
                .post(format!("http://127.0.0.1:{}/mcp", target.port))
                .timeout(Duration::from_secs(if action == "call" { 60 } else { 4 }))
                .bearer_auth(&self.grant.key)
                .header("Content-Type", "application/json")
                .body(body.clone())
                .send()
        };
        let interrupted = "本地网关连接中断，若刚发过消息，请先核对投递记录。";
        let mut reply = request().await;
        // Never replay a tool call, even if its response was lost.
        if reply.is_err() && action == "attach" && target.instance.is_some() {
            sleep(Duration::from_millis(80)).await;
            if read::<Endpoint>(&self.grant.endpoint)? != *target {
                return Err("本地网关已变化，请重新接入".into());
            }
            reply = request().await;
        }
        let mut response = reply.map_err(|_| interrupted)?;
        let ok = response.status().is_success();
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| interrupted)? {
            if data.len() + chunk.len() > 32 * 1024 * 1024 {
                return Err("网关响应过大".into());
            }
            data.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&data).map_err(|_| interrupted)?;
        if !ok {
            return Err(value["error"].as_str().unwrap_or("网关拒绝访问").to_owned());
        }
        Ok(value)
    }

    async fn attach(&self, heartbeat: bool) -> Result<Value, String> {
        let mut current = self.attached.lock().await;
        let target = read(&self.grant.endpoint)?;
        let value = self
            .post(&target, "attach", json!({"heartbeat":heartbeat}))
            .await?;
        *current = Some(target);
        Ok(value)
    }

    async fn call(&self, params: Value) -> Result<Value, String> {
        let mut current = self.attached.lock().await;
        let target = read(&self.grant.endpoint)?;
        if current.as_ref() != Some(&target) {
            self.post(&target, "attach", json!({"heartbeat":true}))
                .await?;
            *current = Some(target.clone());
        }
        drop(current);
        self.post(&target,"call",json!({"name":params["name"],"args":params.get("arguments").cloned().unwrap_or(json!({}))})).await
    }
}

fn respond(id: &Value, result: Result<Value, (i32, String)>) {
    let frame = match result {
        Ok(v) => json!({"jsonrpc":"2.0","id":id,"result":v}),
        Err((code, message)) => {
            json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
        }
    };
    let mut out = io::stdout().lock();
    if writeln!(out, "{frame}").and_then(|_| out.flush()).is_err() {
        std::process::exit(1)
    }
}

async fn tool(session: Arc<Session>, id: Value, params: Value) {
    let result = tokio::time::timeout(Duration::from_secs(60), session.call(params)).await;
    let (error, text) = match result {
        Ok(Ok(v)) => (false, v.to_string()),
        Ok(Err(e)) => (true, e),
        Err(_) => (true, "网关响应超时，请核对投递记录".into()),
    };
    respond(
        &id,
        Ok(json!({"isError":error,"content":[{"type":"text","text":text}]})),
    );
}

const PROTOCOLS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
async fn serve(session: Arc<Session>) {
    let (tx, mut rx) = tokio::sync::mpsc::channel(8);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut frame = Vec::new();
            if !matches!(
                (&mut input)
                    .take(4 * 1024 * 1024 + 1)
                    .read_until(b'\n', &mut frame),
                Ok(1..=4194304)
            ) {
                break;
            }
            if tx.blocking_send(frame).is_err() {
                break;
            }
        }
    });
    let mut heartbeat = None;
    let mut tools = Value::Null;
    let mut waits: HashMap<Value, JoinHandle<()>> = HashMap::new();
    while let Some(frame) = rx.recv().await {
        waits.retain(|_, job| !job.is_finished());
        let Ok(msg) = serde_json::from_slice::<Value>(&frame) else {
            respond(&Value::Null, Err((-32700, "Parse error".into())));
            continue;
        };
        let params = &msg["params"];
        let method = msg["method"].as_str().unwrap_or("");
        if method == "notifications/cancelled" {
            if let Some(job) = waits.remove(&params["requestId"]) {
                job.abort()
            }
            continue;
        }
        let Some(id) = msg.get("id") else { continue };
        if !id.is_string() && !id.is_number() {
            respond(&Value::Null, Err((-32600, "Invalid id".into())));
            continue;
        }
        if waits.contains_key(id) {
            respond(id, Err((-32000, "请求编号重复".into())));
            continue;
        }
        let result = match method {
            "ping" => Ok(json!({})),
            "initialize" if heartbeat.is_some() => Err((-32000, "已初始化，请重新建立连接".into())),
            "initialize" => match session.attach(false).await {
                Err(e) => Err((-32000, e)),
                Ok(info) => {
                    let s = session.clone();
                    heartbeat = Some(tokio::spawn(async move {
                        loop {
                            sleep(Duration::from_secs(8)).await;
                            let _ = s.attach(true).await;
                        }
                    }));
                    tools = info["tools"].clone();
                    let version = params["protocolVersion"]
                        .as_str()
                        .filter(|v| PROTOCOLS.contains(v))
                        .unwrap_or(PROTOCOLS[0]);
                    Ok(
                        json!({"protocolVersion":version,"capabilities":{"tools":{}},
                        "serverInfo":{"name":"kude","version":env!("CARGO_PKG_VERSION")},"instructions":info["instructions"]}),
                    )
                }
            },
            _ if heartbeat.is_none() => Err((-32000, "请先初始化 Kude".into())),
            "tools/list" => Ok(json!({"tools":tools})),
            "tools/call" => {
                let wait = match params["name"].as_str() {
                    Some("wait_for_reply") => true,
                    Some("ask" | "check_inbox") => {
                        params["arguments"]["waitSeconds"].as_f64().unwrap_or(0.) > 0.
                    }
                    _ => false,
                };
                if wait && waits.len() >= 4 {
                    Err((-32000, "当前等待过多，稍后重试".into()))
                } else {
                    let task = tool(session.clone(), id.clone(), params.clone());
                    if wait {
                        waits.insert(id.clone(), tokio::spawn(task));
                    } else {
                        task.await
                    }
                    continue;
                }
            }
            _ => Err((-32601, "Method not found".into())),
        };
        respond(id, result);
    }
    for job in waits.into_values() {
        job.abort()
    }
    if let Some(job) = heartbeat {
        job.abort();
        if let Some(target) = session.attached.lock().await.as_ref() {
            if read::<Endpoint>(&session.grant.endpoint).ok().as_ref() == Some(target) {
                let _ = session.post(target, "detach", json!({})).await;
            }
        }
    }
}

pub fn run(path: &Path) -> Result<(), String> {
    let grant = read(path)?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    rt.block_on(async {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(3))
            .build()
            .map_err(|e| e.to_string())?;
        serve(Arc::new(Session {
            client,
            grant,
            lease: uuid::Uuid::new_v4().to_string(),
            attached: Mutex::new(None),
        }))
        .await;
        Ok(())
    })
}
