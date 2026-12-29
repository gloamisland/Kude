use crate::{native, vault, Paths};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::AppHandle;

pub const IN_USE: &str = "另一个 Kude 实例或网关正在使用这个目录。";
pub type Reply = Result<Value, String>;
type Sender = mpsc::Sender<Reply>;
pub struct Service {
    child: Mutex<Child>,
    listener: Mutex<Option<(tokio::task::JoinHandle<()>, crate::gateway::Profile)>>,
    requests: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Reply>>>,
    writer: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, Sender>>,
    serial: AtomicU64,
    revisions: tokio::sync::watch::Sender<u64>,
    pub stopping: AtomicBool,
    pub paths: Paths,
}
pub fn command(paths: &Paths, file: &str) -> Command {
    let mut cmd = Command::new(&paths.node);
    cmd.current_dir(&paths.app)
        .arg(paths.app.join("gateway").join(file))
        .env("TANDEM_HOME", &paths.home)
        .env("TANDEM_LEGACY_PROFILE", &paths.legacy)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_USE_ENV_PROXY")
        .env_remove("TANDEM_NODE")
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .creation_flags(0x08000000);
    cmd
}
impl Service {
    pub fn start(paths: Paths, handle: AppHandle) -> Result<(Arc<Self>, Value), String> {
        Self::launch(paths, Some(handle))
    }
    fn launch(paths: Paths, handle: Option<AppHandle>) -> Result<(Arc<Self>, Value), String> {
        let gateway = crate::gateway::Gateway::bind(&paths.home)?;
        let mut child = command(&paths, "tauri-service.mjs")
            .arg("--private-worker")
            .arg(gateway.port().to_string())
            .arg(gateway.instance.to_string())
            .env(
                "KUDE_MCP_BINARY",
                std::env::current_exe().map_err(|e| e.to_string())?,
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动本地网关，请完整解压客户端。")?;
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let svc = Arc::new(Self {
            child: Mutex::new(child),
            requests: Mutex::new(HashMap::new()),
            listener: Mutex::new(None),
            writer: Mutex::new(input),
            pending: Mutex::new(HashMap::new()),
            serial: AtomicU64::new(1),
            revisions: tokio::sync::watch::channel(0).0,
            stopping: AtomicBool::new(false),
            paths,
        });
        let reader = svc.clone();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut sockets = crate::relay_socket::Sockets::default();
            let mut started = false;
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                match message["event"].as_str() {
                    Some("relaySocket") => {
                        sockets.handle(&reader, &message);
                        continue;
                    }
                    Some("revision") => {
                        if let Some(n) = message["revision"].as_u64() {
                            reader.revisions.send_replace(n);
                        }
                        continue;
                    }
                    Some("ready") => {
                        started = true;
                        let _ = tx.send(Ok(message));
                        continue;
                    }
                    Some("error") => {
                        let error = if message["code"] == "WORKSPACE_IN_USE" {
                            IN_USE
                        } else {
                            message["message"].as_str().unwrap_or("网关启动失败")
                        };
                        let _ = tx.send(Err(error.to_string()));
                        continue;
                    }
                    _ => {}
                }
                let Some(id) = message["id"].as_u64() else {
                    continue;
                };
                if message["method"].is_string() {
                    let handler = reader.clone();
                    let app = handle.clone();
                    thread::spawn(move || {
                        let p = &message["params"];
                        let value = || p["value"].as_str().ok_or("无效的凭据请求".to_string());
                        let reply = match message["method"].as_str().unwrap_or_default() {
                            "enrollment" => crate::enrollment::prepare(
                                &handler.paths.home,
                                &handler.paths.legacy,
                                p,
                            ),
                            "relayHttp" => {
                                Ok(tauri::async_runtime::block_on(crate::relay_http::post(p)))
                            }
                            "registeredHost" => crate::registry::dispatch(&handler.paths.home, p),
                            "discoverHost" => crate::agent::discover(p),
                            "initializeStore" => crate::store::initialize(&handler.paths.home)
                                .and_then(|_| {
                                    crate::store::restore(
                                        &handler.paths.home,
                                        &handler.paths.legacy,
                                    )
                                }),
                            "restoreProjects" => {
                                crate::store::restore(&handler.paths.home, &handler.paths.legacy)
                            }
                            "createLocal" => crate::store::create(&handler.paths.home, p),
                            "commitInbound" => crate::inbound::commit(&handler.paths.home, p),
                            "editOutbox" => crate::outbox::edit(&handler.paths.home, p),
                            "commitOutbox" => crate::outbox::commit(&handler.paths.home, p),
                            "prepareOutbox" => crate::outbox::prepare(&handler.paths.home, p),
                            "preferences" => crate::store::preferences(&handler.paths.home, p),
                            "agentView" => crate::agent_view::run(&handler.paths.home, p),
                            "readMessages" => crate::messages::read(&handler.paths.home, p),
                            "seal" => value().and_then(vault::seal).map(Value::String),
                            "open" => value()
                                .and_then(|v| vault::open(v, &handler.paths.legacy))
                                .map(Value::String),
                            method => app
                                .as_ref()
                                .ok_or_else(|| "窗口不可用".to_string())
                                .and_then(|app| native::handle(app, method, p)),
                        };
                        let response = match reply {
                            Ok(v) => json!({"id":id,"result":v}),
                            Err(e) => json!({"id":id,"error":e}),
                        };
                        let _ = handler.send(&response);
                    });
                } else if let Some(waiter) = reader.requests.lock().unwrap().remove(&id) {
                    let _ = waiter.send(match message["error"].as_str() {
                        Some(error) => Err(error.into()),
                        None => Ok(message["result"].take()),
                    });
                } else if let Some(waiter) = reader.pending.lock().unwrap().remove(&id) {
                    let value = if let Some(error) = message["error"].as_str() {
                        Err(error.to_string())
                    } else {
                        Ok(message["result"].clone())
                    };
                    let _ = waiter.send(value);
                }
            }
            reader.requests.lock().unwrap().clear();
            reader.pending.lock().unwrap().clear();
            reader.release_gateway();
            drop(tx);
            if started && !reader.stopping.load(Ordering::SeqCst) {
                let Some(handle) = handle else { return };
                native::error("本地网关意外退出，请重新打开 Kude。");
                crate::exit(&handle, 1);
            }
        });
        match rx
            .recv_timeout(Duration::from_secs(60))
            .unwrap_or_else(|_| Err("本地网关未能启动。请检查数据目录和系统凭据保护。".into()))
        {
            Ok(mut v) => {
                let result = tauri::async_runtime::block_on(async {
                    gateway.start(Arc::downgrade(&svc), &mut v)
                });
                match result {
                    Ok(listener) => {
                        *svc.listener.lock().unwrap() = Some(listener);
                        Ok((svc, v))
                    }
                    Err(error) => {
                        svc.abort_startup();
                        Err(error)
                    }
                }
            }
            Err(e) => {
                svc.abort_startup();
                Err(e)
            }
        }
    }
    fn release_gateway(&self) {
        if let Some((task, _lock)) = self.listener.lock().unwrap().take() {
            task.abort()
        }
    }
    pub async fn watch(&self, revision: u64) -> Value {
        // Subscribe before comparing so a change between snapshot and
        // subscription or while arming the wait cannot be missed.
        let mut rx = self.revisions.subscribe();
        if *rx.borrow_and_update() == revision && !self.stopping.load(Ordering::SeqCst) {
            let _ = tokio::time::timeout(Duration::from_secs(22), rx.changed()).await;
        }
        let current = *rx.borrow();
        json!({"revision":current})
    }
    pub async fn dispatch(&self, method: &str, params: Value) -> Reply {
        struct Pending<'a>(&'a Service, u64);
        impl Drop for Pending<'_> {
            fn drop(&mut self) {
                if self.0.requests.lock().unwrap().remove(&self.1).is_some() {
                    let _ = self.0.send(&json!({"id":self.1,"method":"cancel"}));
                }
            }
        }
        if self.stopping.load(Ordering::SeqCst) {
            return Err("本机网关已关闭".into());
        }
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.requests.lock().unwrap().insert(id, tx);
        let _guard = Pending(self, id);
        self.send(&json!({"id":id,"method":method,"params":params}))?;
        rx.await.map_err(|_| "本机网关已关闭".to_string())?
    }
    pub(crate) fn send(&self, data: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(data).map_err(|_| "消息格式错误")?;
        bytes.push(b'\n');
        let mut out = self.writer.lock().unwrap();
        out.write_all(&bytes)
            .and_then(|_| out.flush())
            .map_err(|_| "本地网关不可用".into())
    }
    pub fn call(&self, method: &str, params: Value) -> Reply {
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let result = self
            .send(&json!({"id":id,"method":method,"params":params}))
            .and_then(|_| {
                rx.recv_timeout(Duration::from_secs(35))
                    .map_err(|_| "网关暂时无响应".to_string())?
            });
        self.pending.lock().unwrap().remove(&id);
        result
    }
    pub fn stop(&self, update: bool) -> Result<(), String> {
        if self.stopping.swap(true, Ordering::SeqCst) {
            return Err("正在退出".into());
        }
        let result = self.call("shutdown", json!({"update":update}));
        let error = match result {
            Ok(r) => r.as_str().unwrap_or("").to_string(),
            Err(e) => e,
        };
        if !error.is_empty()
            && self
                .child
                .lock()
                .unwrap()
                .try_wait()
                .ok()
                .flatten()
                .is_none()
        {
            self.stopping.store(false, Ordering::SeqCst);
            return Err(error);
        }
        let _ = self.child.lock().unwrap().wait();
        self.release_gateway();
        Ok(())
    }
    fn abort_startup(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    async fn post(url: &str, token: &str, body: Value) -> (u16, Value) {
        let response = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap()
            .post(url)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (
            status,
            serde_json::from_slice(&response.bytes().await.unwrap()).unwrap(),
        )
    }
    async fn api(url: &str, token: &str, action: &str, data: Value) -> Value {
        let (s, v) = post(url, token, json!({"action":action,"data":data})).await;
        assert_eq!(s, 200, "{v}");
        v
    }
    #[test]
    fn team_invitation_roundtrip() {
        struct Fixture {
            dir: PathBuf,
            services: Vec<Arc<Service>>,
            relay: Child,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                for svc in &self.services {
                    let _ = svc.stop(false);
                }
                let _ = self.relay.kill();
                let _ = self.relay.wait();
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }
        let app = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_owned();
        let dir = std::env::temp_dir().join(format!("kude-invite-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let relay=Command::new("node").current_dir(&app)
            .args(["--input-type=module","-e",r#"
                import {createRelay} from './relay/server.mjs'
                const relay=await createRelay({host:'127.0.0.1',port:0,dbPath:':memory:',adminKey:'fixture'})
                console.log(JSON.stringify([relay.url,process.execPath]))
                process.stdin.resume().on('end',()=>process.exit())
            "#]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut f = Fixture {
            dir,
            services: vec![],
            relay,
        };
        let mut line = String::new();
        BufReader::new(f.relay.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let (addr, node): (String, String) = serde_json::from_str(&line).unwrap();
        let mut launch = |sub: &str| {
            let home = f.dir.join(sub);
            std::fs::create_dir(&home).unwrap();
            let paths = Paths {
                app: app.clone(),
                root: app.clone(),
                home: home.clone(),
                legacy: home,
                node: node.clone().into(),
            };
            let (svc, ready) = Service::launch(paths, None).unwrap();
            f.services.push(svc);
            (
                format!("{}/api", ready["origin"].as_str().unwrap()),
                ready["url"]
                    .as_str()
                    .unwrap()
                    .split_once("#session=")
                    .unwrap()
                    .1
                    .to_owned(),
            )
        };
        let (a, ta) = launch("admin");
        let (b, tb) = launch("member");
        tauri::async_runtime::block_on(async {
            let p = api(
                &a,
                &ta,
                "createProject",
                json!({"name":"Shared","owner":"A"}),
            )
            .await;
            let id = &p["id"];
            let invalid = post(
                &a,
                &ta,
                json!({"action":"hostProject","data":{"projectId":id,"url":addr}}),
            )
            .await;
            assert_eq!(invalid.0, 400);
            let first = api(
                &a,
                &ta,
                "hostProject",
                json!({"projectId":id,"url":addr,"adminKey":"fixture"}),
            )
            .await;
            let next = api(&a, &ta, "invite", json!({"projectId":id})).await;
            assert!(first["invite"].is_string() && next["invite"].is_string());
            assert_ne!(first["invite"], next["invite"]);
            let joined = api(
                &b,
                &tb,
                "joinProject",
                json!({"url":addr,"owner":"B","invite":first["invite"]}),
            )
            .await;
            assert_eq!(joined["id"], *id);
            let denied = post(&b, &tb, json!({"action":"invite","data":{"projectId":id}})).await;
            assert_eq!(denied.0, 400);
            let spent = crate::relay_http::post(
                &json!({"url":addr,"endpoint":"invites/check","input":{"invite":first["invite"]}}),
            )
            .await;
            assert_eq!(spent["value"]["error"], "invalid_invite");
            let open = crate::relay_http::post(
                &json!({"url":addr,"endpoint":"invites/check","input":{"invite":next["invite"]}}),
            )
            .await;
            assert_eq!(open["value"]["projectId"], *id);
            assert_eq!(open["recovery"], true);
            async fn until(url: &str, t: &str, id: &Value, pred: impl Fn(&Value) -> bool) -> Value {
                for _ in 0..150 {
                    let state = api(url, t, "state", json!({"projectId":id})).await;
                    if pred(&state) {
                        return state;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                }
                panic!("relay state did not converge");
            }
            let bs = until(&b, &tb, id, |s| s["relay"]["status"] == "online").await;
            let space = &bs["spaces"][0]["id"];
            let agent = api(
                &b,
                &tb,
                "addAgent",
                json!({"projectId":id,"name":"Review","host":"Codex","spaceIds":[space]}),
            )
            .await;
            let target = &agent["id"];
            until(&a, &ta, id, |s| {
                s["agents"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|row| row["id"] == *target)
            })
            .await;
            let before = api(&b, &tb, "state", json!({"projectId":id})).await;
            assert_eq!(before["spaces"][0]["unread"], 0);
            let sent = api(
                &a,
                &ta,
                "send",
                json!({"projectId":id,"kind":"ask","spaceId":space,"to":target,"body":"检查 📨","fileName":"notes.md","fileText":"文档 📝"}),
            )
            .await;
            until(&b, &tb, id, |s| {
                s["spaces"][0]["unread"] == 1
                    && s["messages"].as_array().unwrap().iter().any(|m| {
                        m["id"] == sent["id"]
                            && m["body"] == "检查 📨"
                            && m["attachment"]["name"] == "notes.md"
                    })
            })
            .await;
            until(&a, &ta, id, |s| {
                s["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["id"] == sent["id"] && m["status"] == "delivered")
            })
            .await;
            // A stopped device keeps its address. Reopening the same profile
            // must restore the original credentials and drain the queued ask.
            let prior = f.services.pop().unwrap();
            let paths = prior.paths.clone();
            tokio::task::spawn_blocking(move || prior.stop(false))
                .await
                .unwrap()
                .unwrap();
            until(&a, &ta, id, |s| {
                s["agents"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["id"] == *target && m["gatewayOnline"] == false)
            })
            .await;
            let stopped = api(
                &a,
                &ta,
                "send",
                json!({"projectId":id,"kind":"ask","spaceId":space,"to":target,"body":"cancel offline"}),
            )
            .await;
            let cancelled = api(
                &a,
                &ta,
                "cancelDelivery",
                json!({"projectId":id,"id":stopped["id"],"target":target}),
            )
            .await;
            assert_eq!(cancelled["summary"]["cancelled"], 1);
            let queued = api(
                &a,
                &ta,
                "send",
                json!({"projectId":id,"kind":"ask","spaceId":space,"to":target,"body":"offline"}),
            )
            .await;
            let (next, ready) = tokio::task::spawn_blocking(move || Service::launch(paths, None))
                .await
                .unwrap()
                .unwrap();
            f.services.push(next);
            let b = format!("{}/api", ready["origin"].as_str().unwrap());
            let tb = ready["url"]
                .as_str()
                .unwrap()
                .split_once("#session=")
                .unwrap()
                .1
                .to_owned();
            let after = until(&b, &tb, id, |s| {
                s["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["id"] == queued["id"])
            })
            .await;
            assert_eq!(after["relay"]["memberId"], bs["relay"]["memberId"]);
            assert!(after["messages"]
                .as_array()
                .unwrap()
                .iter()
                .all(|m| m["id"] != stopped["id"]));
            until(&a, &ta, id, |s| {
                s["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["id"] == queued["id"] && m["status"] == "delivered")
            })
            .await;
            api(
                &a,
                &ta,
                "revoke",
                json!({"projectId":id,"memberId":bs["relay"]["memberId"]}),
            )
            .await;
            until(&b, &tb, id, |s| s["relay"]["status"] == "unauthorized").await;
        });
    }
    #[test]
    fn desktop_gateway_roundtrip() {
        let app = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_owned();
        let home = std::env::temp_dir().join(format!("kude-native-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&home).unwrap();
        let node = String::from_utf8(
            Command::new("node")
                .args(["-p", "process.execPath"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        let paths = Paths {
            app: app.clone(),
            root: app,
            home: home.clone(),
            legacy: home.clone(),
            node: node.trim().into(),
        };
        let endpoint = home.join("endpoint.json");
        std::fs::write(&endpoint, b"{}").unwrap();
        let (svc, ready) = Service::launch(paths.clone(), None).unwrap();
        let read_endpoint =
            || serde_json::from_slice::<Value>(&std::fs::read(&endpoint).unwrap()).unwrap();
        let first = read_endpoint();
        assert_eq!(first["pid"], std::process::id());
        assert_eq!(
            format!("http://127.0.0.1:{}", first["port"]),
            ready["origin"]
        );
        assert!(matches!(Service::launch(paths.clone(),None),Err(e) if e==IN_USE));
        let id = tauri::async_runtime::block_on(async {
            let origin = ready["origin"].as_str().unwrap();
            let url = format!("{origin}/api");
            let token = ready["url"]
                .as_str()
                .unwrap()
                .split_once("#session=")
                .unwrap()
                .1;
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let html = client.get(origin).send().await.unwrap();
            assert_eq!(html.status(), 200);
            assert!(html.headers().contains_key("content-security-policy"));
            assert_eq!(
                client
                    .get(format!("{origin}/assets/a/b.js"))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                404
            );
            assert_eq!(
                client
                    .get(origin)
                    .header("origin", "https://example.org")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                403
            );
            assert_eq!(
                client
                    .post(format!("{origin}/current"))
                    .header("origin", origin)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                403
            );
            assert_eq!(post(&url, "bad", json!({})).await.0, 403);
            assert_eq!(
                post(&url, token, json!({"action":"prepareDemo"})).await.0,
                400
            );
            assert_eq!(
                post(&url, token, json!({"value":"x".repeat(4194305)}))
                    .await
                    .0,
                413
            );
            assert_eq!(
                api(&url, token, "state", json!({})).await["project"],
                Value::Null
            );
            let p = api(
                &url,
                token,
                "createProject",
                json!({"name":"Native","owner":"Local"}),
            )
            .await;
            let id = &p["id"];
            let state = api(&url, token, "state", json!({"projectId":id})).await;
            let old = state["watchRevision"].as_u64().unwrap();
            api(
                &url,
                token,
                "appearance",
                json!({"key":"theme","value":"dark"}),
            )
            .await;
            let changed = tokio::time::timeout(
                Duration::from_secs(3),
                api(&url, token, "watch", json!({"revision":old})),
            )
            .await
            .unwrap();
            assert!(changed["revision"].as_u64().unwrap() > old);
            let space = &state["spaces"][0]["id"];
            for _ in 0..2 {
                assert_eq!(
                    api(
                        &url,
                        token,
                        "pinSpace",
                        json!({"projectId":id,"spaceId":space,"pinned":true})
                    )
                    .await["pins"],
                    json!([space])
                );
            }
            let ui = api(&url, token, "state", json!({"projectId":id})).await;
            assert_eq!(ui["appearance"]["theme"], "dark");
            assert_eq!(ui["pins"], json!([space]));
            let a=api(&url,token,"addAgent",json!({"projectId":id,"name":"Tester","host":"Other","pluginId":"config","spaceIds":[space]})).await;
            let agent = &a["id"];
            let binding = api(&url, token, "binding", json!({"projectId":id,"id":agent})).await;
            let config: Value = serde_json::from_str(binding["config"].as_str().unwrap()).unwrap();
            let args = &config["mcpServers"]["kude"]["args"];
            assert_eq!(args[0], "--mcp-stdio");
            let grant: Value =
                serde_json::from_slice(&std::fs::read(args[1].as_str().unwrap()).unwrap()).unwrap();
            let key = grant["key"].as_str().unwrap();
            let mcp = format!("{origin}/mcp");
            let lease = uuid::Uuid::new_v4().to_string();
            let frame = |action: &str, params: Value| json!({"action":action,"projectId":id,"agentId":agent,"params":params,"lease":lease});
            assert_eq!(post(&url, key, json!({"action":"state"})).await.0, 403);
            assert_eq!(post(&mcp, key, frame("attach", json!({}))).await.0, 200);
            let q = api(
                &url,
                token,
                "send",
                json!({"projectId":id,"kind":"ask","spaceId":space,"to":agent,"body":"hello","fileName":"notes.md","fileText":"核对附件"}),
            )
            .await;
            let (_, rows) = post(
                &mcp,
                key,
                frame("call", json!({"name":"check_inbox","args":{}})),
            )
            .await;
            assert!(q["id"].is_string());
            assert_eq!(rows[0]["id"], q["id"]);
            let (_, after) = post(
                &mcp,
                key,
                frame(
                    "call",
                    json!({"name":"check_inbox","args":{"after":q["id"]}}),
                ),
            )
            .await;
            assert_eq!(after, json!([]));
            let (_, attachment) = post(
                &mcp,
                key,
                frame(
                    "call",
                    json!({"name":"read_attachment","args":{"spaceId":space,"id":q["id"]}}),
                ),
            )
            .await;
            assert_eq!(attachment["content"], "核对附件");
            assert_ne!(
                post(
                    &mcp,
                    key,
                    frame(
                        "call",
                        json!({"name":"read_attachment","args":{"spaceId":"other","id":q["id"]}})
                    )
                )
                .await
                .0,
                200
            );
            let file = api(
                &url,
                token,
                "readAttachment",
                json!({"projectId":id,"spaceId":space,"id":q["id"]}),
            )
            .await;
            assert_eq!(file["content"], "核对附件");
            assert_eq!(post(&url,token,json!({"action":"readAttachment","data":{"projectId":id,"spaceId":"another","id":q["id"]}})).await.0,400);
            assert_eq!(
                post(
                    &mcp,
                    key,
                    frame(
                        "call",
                        json!({"name":"reply_if_open","args":{"id":q["id"],"body":"received"}})
                    )
                )
                .await
                .0,
                200
            );
            let latest = api(
                &url,
                token,
                "history",
                json!({"projectId":id,"spaceId":space,"limit":1}),
            )
            .await;
            assert_eq!(latest["hasMore"], true);
            let rid = &latest["items"][0]["id"];
            let earlier = api(
                &url,
                token,
                "history",
                json!({"projectId":id,"spaceId":space,"before":rid}),
            )
            .await;
            assert_eq!(earlier["items"][0]["answerId"], *rid);
            assert!(earlier["items"][0]["sessionFetchedAt"].is_number());
            let (_, answered) = post(
                &mcp,
                key,
                frame(
                    "call",
                    json!({"name":"check_inbox","args":{"includeRead":true}}),
                ),
            )
            .await;
            assert_eq!(answered[0]["answerId"], *rid);
            let discussion = api(
                &url,
                token,
                "thread",
                json!({"projectId":id,"spaceId":space,"id":rid}),
            )
            .await;
            assert_eq!(discussion["items"][0]["id"], q["id"]);
            assert_eq!(discussion["items"][1]["body"], "received");
            let dashboard = api(&url, token, "state", json!({"projectId":id})).await;
            assert_eq!(
                dashboard["messages"].as_array().unwrap().last().unwrap()["id"],
                *rid
            );
            assert!(dashboard["answeredItems"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["answerId"] == *rid));
            assert!(!dashboard["openItems"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["id"] == q["id"]));
            assert!(dashboard["spaces"][0]["messageCount"].as_u64().unwrap() >= 2);
            assert_eq!(
                dashboard["projects"][0]["unread"],
                dashboard["spaces"][0]["unread"]
            );
            let search = api(
                &url,
                token,
                "searchMessages",
                json!({"projectId":id,"query":"NoTeS.MD"}),
            )
            .await;
            assert_eq!(search["items"][0]["laterReply"]["id"], *rid);
            let hits = api(
                &url,
                token,
                "inboxAnswerMatches",
                json!({"projectId":id,"spaceId":space,"query":"missing RECEIVED"}),
            )
            .await;
            assert_eq!(hits, json!([[rid, [1]]]));
            let activity = api(&url, token, "activity", json!({"projectId":id,"id":agent})).await;
            assert!(activity["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["message"] == *rid));
            let ex = api(
                &url,
                token,
                "exchanges",
                json!({"projectId":id,"id":agent,"filter":"received","query":"RECEIVED"}),
            )
            .await;
            assert_eq!(ex["items"][0]["answer"]["body"], "received");
            assert_eq!(post(&mcp, key, frame("detach", json!({}))).await.0, 200);
            id.clone()
        });
        svc.stop(false).unwrap();
        assert!(!endpoint.exists());
        let (next, ready) = Service::launch(paths, None).unwrap();
        assert_ne!(read_endpoint()["instance"], first["instance"]);
        tauri::async_runtime::block_on(async {
            let url = format!("{}/api", ready["origin"].as_str().unwrap());
            let token = ready["url"]
                .as_str()
                .unwrap()
                .split_once("#session=")
                .unwrap()
                .1;
            let state = api(&url, token, "state", json!({"projectId":id})).await;
            assert_eq!(state["messages"].as_array().unwrap().len(), 2);
        });
        next.stop(false).unwrap();
        std::fs::remove_dir_all(home).unwrap();
    }
}
