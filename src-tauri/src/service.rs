use crate::{native, Paths};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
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
    engine: Mutex<Option<thread::JoinHandle<()>>>,
    listener: Mutex<Option<(tokio::task::JoinHandle<()>, crate::gateway::Profile)>>,
    requests: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Reply>>>,
    writer: mpsc::Sender<Value>,
    pending: Mutex<HashMap<u64, Sender>>,
    serial: AtomicU64,
    revisions: tokio::sync::watch::Sender<u64>,
    pub stopping: AtomicBool,
    pub paths: Paths,
}
impl Service {
    pub fn start(paths: Paths, handle: AppHandle) -> Result<(Arc<Self>, Value), String> {
        Self::launch(paths, Some(handle))
    }
    fn launch(paths: Paths, handle: Option<AppHandle>) -> Result<(Arc<Self>, Value), String> {
        let gateway = crate::gateway::Gateway::bind(&paths.home)?;
        let (writer, requests) = mpsc::channel();
        let (events, output) = mpsc::channel();
        let engine_paths = paths.clone();
        let app = handle.clone();
        let port = gateway.port();
        let instance = gateway.instance.to_string();
        let engine = thread::Builder::new()
            .name("kude-gateway".into())
            .stack_size(12 * 1024 * 1024)
            .spawn(move || {
                if let Err(error) =
                    crate::engine::run(engine_paths, app, port, instance, requests, events.clone())
                {
                    if cfg!(test) {
                        eprintln!("gateway startup: {error}")
                    }
                    let _ = events.send(json!({"event":"error","message":"无法启动本地网关。"}));
                }
            })
            .map_err(|_| "无法启动本地网关")?;
        let svc = Arc::new(Self {
            engine: Mutex::new(Some(engine)),
            requests: Mutex::new(HashMap::new()),
            listener: Mutex::new(None),
            writer,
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
            for mut message in output {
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
                if let Some(waiter) = reader.requests.lock().unwrap().remove(&id) {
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
        self.writer
            .send(data.clone())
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
                .engine
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|t| !t.is_finished())
        {
            self.stopping.store(false, Ordering::SeqCst);
            return Err(error);
        }
        self.abort_startup();
        self.release_gateway();
        Ok(())
    }
    fn abort_startup(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let _ = self.writer.send(Value::Null);
        if let Some(t) = self.engine.lock().unwrap().take() {
            let _ = t.join();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::{
        io::{BufRead, BufReader},
        process::{Child, Command, Stdio},
    };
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
                import {ServerResponse} from 'node:http'
                // Drop the first successful acknowledgment at each irreversible step.
                const lost=new Set(['/v1/projects','/v1/join'])
                const end=ServerResponse.prototype.end
                ServerResponse.prototype.end=function(...args){
                    if (this.statusCode===201 && lost.delete(this.req.url)){
                        this.destroy()
                        return this
                    }
                    return end.apply(this,args)
                }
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
        let (addr, _node): (String, String) = serde_json::from_str(&line).unwrap();
        let mut launch = |sub: &str| {
            let home = f.dir.join(sub);
            std::fs::create_dir(&home).unwrap();
            let paths = Paths {
                app: app.clone(),
                root: app.clone(),
                home: home.clone(),
                legacy: home,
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
            let local = api(&a, &ta, "state", json!({"projectId":id})).await;
            let original = &local["spaces"][0]["id"];
            api(
                &a,
                &ta,
                "setRefs",
                json!({"projectId":id,"spaceId":original,"refs":["private.md"],"shared":false}),
            )
            .await;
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
            let input = json!({"url":addr,"owner":"B","invite":first["invite"],"requestKey":"join-replay-00001"});
            let joined = api(&b, &tb, "joinProject", input.clone()).await;
            assert_eq!(joined["id"], *id);
            assert_eq!(
                api(&b, &tb, "joinProject", input).await,
                json!({"id":id,"replayed":true})
            );
            let duplicate = post(
                &b,
                &tb,
                json!({"action":"joinProject","data":{"url":addr,"owner":"B","invite":next["invite"]}}),
            ).await;
            assert_eq!(duplicate.0, 400);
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
            assert_eq!(bs["spaces"][0]["refs"], json!([]));
            let admin = until(&a, &ta, id, |s| {
                s["relay"]["members"]
                    .as_array()
                    .is_some_and(|r| r.len() == 2)
            })
            .await;
            assert_eq!(admin["spaces"][0]["refs"], json!(["private.md"]));
            let shared = api(
                &a,
                &ta,
                "createSpace",
                json!({"projectId":id,"name":"Review","memberIds":[bs["relay"]["memberId"]]}),
            )
            .await;
            api(
                &a, &ta, "setRefs",
                json!({"projectId":id,"spaceId":shared["id"],"refs":["shared.md"],"shared":true,"expectedRefs":[]}),
            ).await;
            until(&b, &tb, id, |s| {
                s["spaces"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|row| row["id"] == shared["id"] && row["refs"] == json!(["shared.md"]))
            })
            .await;
            let unread = |s: &Value| {
                s["spaces"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["id"] == *space)
                    .unwrap()["unread"]
                    .as_u64()
                    .unwrap()
            };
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
            assert_eq!(unread(&before), 0);
            let sent = api(
                &a,
                &ta,
                "send",
                json!({"projectId":id,"kind":"ask","spaceId":space,"to":target,"body":"检查 📨","fileName":"notes.md","fileText":"文档 📝"}),
            )
            .await;
            until(&b, &tb, id, |s| {
                unread(s) == 1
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
        let paths = Paths {
            app: app.clone(),
            root: app,
            home: home.clone(),
            legacy: home.clone(),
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
            // A second project must not inherit the first project's history,
            // credentials, drivers or access to its spaces.
            let create = json!({"name":"Second","owner":"Owner","requestKey":"test-request-once"});
            let second = api(&url, token, "createProject", create.clone()).await;
            let pid = &second["id"];
            let replay = api(&url, token, "createProject", create).await;
            assert_eq!(replay["id"], *pid);
            assert_eq!(replay["replayed"], true);
            let empty = api(&url, token, "state", json!({})).await;
            assert_eq!(empty["project"]["id"], *pid);
            assert_eq!(empty["messages"], json!([]));
            assert_eq!(empty["projects"].as_array().unwrap().len(), 2);
            let sid = &empty["spaces"][0]["id"];
            let local =
                json!({"schemaVersion":1,"id":"editor-test","format":"config","label":"Editor"});
            api(
                &url,
                token,
                "addPlugin",
                json!({"projectId":pid,"manifest":local}),
            )
            .await;
            let deny = |action: &str, data: Value| json!({"action":action,"data":data});
            assert_eq!(
                post(
                    &url,
                    token,
                    deny("addPlugin", json!({"projectId":pid,"manifest":local}))
                )
                .await
                .0,
                400
            );
            let mut add = json!({"projectId":pid,"pluginId":"editor-test","host":"Other","name":"Editor","spaceIds":[state["spaces"][0]["id"]]});
            assert_eq!(
                post(&url, token, deny("addAgent", add.clone())).await.0,
                400
            );
            add["spaceIds"] = json!([sid]);
            let a = api(&url, token, "addAgent", add).await;
            let agent = &a["id"];
            let remove = json!({"projectId":pid,"pluginId":"editor-test"});
            assert_eq!(
                post(&url, token, deny("removePlugin", remove.clone()))
                    .await
                    .0,
                400
            );
            let room = api(
                &url,
                token,
                "createSpace",
                json!({"projectId":pid,"name":"Review"}),
            )
            .await;
            let room = &room["id"];
            let current = api(&url, token, "state", json!({"projectId":pid})).await;
            let row = current["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|x| x["id"] == *agent)
                .unwrap();
            assert!(row.get("key").is_none() && current["project"].get("credentials").is_none());
            let version = &row["participationVersion"];
            let link = json!({"projectId":pid,"spaceId":room,"spaceName":"Review","items":[{"id":agent,"version":version}]});
            api(&url, token, "linkAgents", link.clone()).await;
            assert_eq!(post(&url, token, deny("linkAgents", link)).await.0, 400);
            api(
                &url,
                token,
                "setFocusSpace",
                json!({"projectId":pid,"id":agent,"spaceId":room,"previous":null}),
            )
            .await;
            assert_eq!(post(&url,token,deny("setAgent",json!({"projectId":pid,"id":agent,"participationVersion":version,"rotate":true}))).await.0,400);
            api(
                &url,
                token,
                "setAgent",
                json!({"projectId":pid,"id":agent,"paused":true,"rotate":true}),
            )
            .await;
            api(
                &url,
                token,
                "removeAgent",
                json!({"projectId":pid,"id":agent,"confirmName":"Editor"}),
            )
            .await;
            api(&url, token, "removePlugin", remove).await;
            api(&url, token, "selectProject", json!({"projectId":id})).await;
            let back = api(&url, token, "state", json!({})).await;
            assert_eq!(back["project"]["id"], id);
            assert_eq!(back["messages"], state["messages"]);
        });
        next.stop(false).unwrap();
        std::fs::remove_dir_all(home).unwrap();
    }
}
