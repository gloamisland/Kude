//! Serialized desktop state and local gateway dispatch. Only network and UI operations
//! leave the owner thread. Pending requests yield between events.
use crate::{driver_process, operations, service::Reply, sessions, store, team, vault, Paths};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    os::windows::process::CommandExt,
    sync::mpsc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;
// Only callable by compiled desktop code. User inputs are arguments, never a shell command.
pub fn io_task(kind: &str, p: &Value) -> Result<Value, String> {
    if kind == "loadedThread" {
        let thread = p["thread"].as_str().ok_or("thread")?;
        let address = p["address"].as_str().ok_or("address")?;
        return Ok(json!(tauri::async_runtime::block_on(async {
            matches!(
                tokio::time::timeout(
                    Duration::from_secs(3),
                    crate::mcp::session::live::loaded(address, thread)
                )
                .await,
                Ok(Some(()))
            )
        })));
    }
    if kind == "pipe" {
        let path = p["path"].as_str().ok_or("pipe")?;
        let key = path.strip_prefix(r"\\.\pipe\LOCAL\cc-msg-").ok_or("pipe")?;
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("pipe".into());
        }
        return tauri::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_millis(1800), async {
                use tokio::io::AsyncWriteExt;
                let mut pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(path)?;
                if let Some(text) = p["body"].as_str() {
                    pipe.write_all(text.as_bytes()).await?
                }
                Ok::<_, io::Error>(Value::Null)
            })
            .await
            .map_err(|_| "pipe timeout".to_string())?
            .map_err(|_| "pipe unavailable".to_string())
        });
    }
    let execute = || -> ResultBox<Value> {
        use std::process::{Command, Stdio};
        let bin = p["bin"].as_str().ok_or("missing executable")?;
        let opts = &p["opts"];
        let mut cmd = Command::new(bin);
        for a in p["args"].as_array().ok_or("missing arguments")? {
            cmd.arg(a.as_str().ok_or("invalid argument")?);
        }
        if let Some(cwd) = opts["cwd"].as_str() {
            cmd.current_dir(cwd);
        }
        if let Some(vars) = opts["env"].as_object() {
            cmd.env_clear();
            for (k, v) in vars {
                if let Some(s) = v.as_str() {
                    cmd.env(k, s);
                }
            }
        }
        for k in [
            "NODE_OPTIONS",
            "NODE_PATH",
            "ELECTRON_RUN_AS_NODE",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        ] {
            cmd.env_remove(k);
        }
        let input = p["input"]
            .as_str()
            .map(|s| STANDARD.decode(s))
            .transpose()?;
        let mut child = cmd
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut stdin = child.stdin.take().unwrap();
        std::thread::spawn(move || {
            if let Some(body) = input {
                let _ = stdin.write_all(&body);
            }
        });
        let limit = opts["maxBuffer"]
            .as_u64()
            .unwrap_or(1024 * 1024)
            .min(32 * 1024 * 1024);
        let drain = move |stream: Box<dyn Read + Send>| {
            std::thread::spawn(move || {
                let mut out = vec![];
                stream.take(limit + 1).read_to_end(&mut out)?;
                if out.len() > limit as usize {
                    return Err(io::Error::other("output limit"));
                }
                Ok(STANDARD.encode(out))
            })
        };
        let stdout = drain(Box::new(child.stdout.take().unwrap()));
        let stderr = drain(Box::new(child.stderr.take().unwrap()));
        let start = Instant::now();
        let timeout =
            Duration::from_millis(opts["timeout"].as_u64().unwrap_or(30000).clamp(1, 90000));
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(
                    json!({"code":status.code().unwrap_or(-1),"stdout":stdout.join().map_err(|_|"stdout")??,"stderr":stderr.join().map_err(|_|"stderr")??}),
                );
            }
            if start.elapsed() > timeout {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timeout".into());
            }
            std::thread::sleep(Duration::from_millis(8))
        }
    };
    execute().map_err(|_| "命令不可用".to_string())
}

pub fn guid() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn name(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn merge(v: &mut Value, other: Value) {
    if let Value::Object(o) = other {
        if let Value::Object(a) = v {
            a.extend(o)
        }
    }
}
pub fn hash(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
pub fn secret() -> String {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).expect("OS RNG");
    URL_SAFE_NO_PAD.encode(key)
}
pub fn registration(op: &str, d: &Value) -> Result<Option<Value>, String> {
    let Some(key) = d.get("requestKey") else {
        return Ok(None);
    };
    if !(16..=128).contains(&name(key).len())
        || !name(key)
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return Err("项目请求编号无效".into());
    }
    let mut data = vec![op, name(&d["owner"]).trim()];
    for k in if op == "joinProject" {
        vec!["url", "invite"]
    } else {
        vec!["name"]
    } {
        data.push(name(&d[k]).trim());
    }
    Ok(Some(
        json!({"key":hash(json!([key]).to_string().as_bytes()),"input":hash(json!(data).to_string().as_bytes())}),
    ))
}
pub struct Core {
    pub paths: Paths,
    pub port: u16,
    pub instance: String,
    pub tx: mpsc::Sender<Value>,
    pub db: Connection,
    pub projects: HashMap<String, Value>,
    pub current: String,
    pub sessions: sessions::Sessions,
    pub team: team::Team,
    pub app: Option<tauri::AppHandle>,
    pub revision: u64,
    pub review: Value,
    pub request_id: u64,
    pub elapsed: u64,
    pub waiting: HashMap<u64, Value>,
    pub drivers: driver_process::Pool,
    pub jobs: HashMap<u64, mpsc::Receiver<Reply>>,
}
impl Core {
    pub fn sealed(&self, pid: &str) -> Reply {
        let mut p = self.projects.get(pid).ok_or("项目不存在")?.clone();
        let protect = |v: &mut Value| -> Result<(), String> {
            if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
                *v = json!({"dpapi":vault::seal(s)?})
            }
            Ok(())
        };
        if let Some(token) = p.pointer_mut("/credentials/token") {
            protect(token)?;
        }
        for a in p["agents"].as_array_mut().ok_or("缺少成员")? {
            if let Some(v) = a.get_mut("key") {
                protect(v)?;
            }
        }
        Ok(p)
    }
    pub fn save(&mut self, pid: &str) -> Result<(), String> {
        let p = self.sealed(pid)?;
        self.db.execute("INSERT INTO projects(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",rusqlite::params![pid,p.to_string()]).map_err(|_|"无法保存项目")?;
        self.notify();
        Ok(())
    }
    pub fn activate(&mut self, pid: &str) {
        self.current = pid.to_string();
        self.review = Value::Null;
        let _ = fs::write(self.paths.home.join("selected-project"), pid);
        self.notify()
    }
    pub fn revoke(&mut self, pid: &str) {
        let ids: Vec<_> = list(&self.projects[pid]["agents"])
            .iter()
            .map(|a| name(&a["id"]).to_string())
            .collect();
        for id in ids {
            sessions::invalidate(self, pid, &id)
        }
        self.review = Value::Null;
        self.notify()
    }
    pub fn revoked(&self, pid: &str) -> bool {
        self.projects.get(pid).is_none_or(|p| {
            p["accessBlocked"] == true || team::status(self, pid)["status"] == "unauthorized"
        })
    }
    pub fn notify(&mut self) {
        self.revision += 1;
        let _ = self
            .tx
            .send(json!({"event":"revision","revision":self.revision}));
    }
    pub fn local(&self, pid: &str) -> Vec<Value> {
        let Some(p) = self.projects.get(pid) else {
            return vec![];
        };
        let spaces: Vec<_> = list(&p["spaces"]).iter().map(|s| &s["id"]).collect();
        let mut rows = vec![
            json!({"id":p["humanId"],"owner":p["owner"],"name":p["owner"],"host":"Human","role":"项目成员","local":true,"paused":false,"gatewayOnline":true,"online":true,"spaceIds":spaces}),
        ];
        for a in list(&p["agents"]) {
            let sample = a["sample"] == true;
            rows.push(json!({"id":a["id"],"name":a["name"],"role":name(&a["role"]),"host":a["host"],"paused":a["paused"]==true,"spaceIds":a["spaceIds"],"sample":sample,"local":!sample,"owner":if sample{&a["owner"]}else{&p["owner"]},"online":if sample{a["active"]==true}else{a["paused"]!=true&&sessions::online(self,pid,a)},"gatewayOnline":!sample||a["active"]==true}))
        }
        rows
    }
    pub fn roster(&self, pid: &str) -> Vec<Value> {
        let mut rows = self.local(pid);
        rows.extend(team::peers(self, pid));
        rows
    }
    pub fn route(&mut self, pid: &str, op: &str, mut params: Value) -> Reply {
        let p = self.projects.get(pid).ok_or("项目不存在")?;
        if self.revoked(pid) || p["connectionReplaced"] == true {
            return Err("团队连接已失效".into());
        }
        merge(
            &mut params,
            json!({"op":op,"project":pid,"humanId":p["humanId"],"roster":self.roster(pid),"spaces":list(&p["spaces"]).iter().map(|s|&s["id"]).collect::<Vec<_>>() }),
        );
        let r = crate::routing::dispatch(&mut self.db, &params).map_err(|e| e.to_string())?;
        if !matches!(op, "preview" | "open" | "replyAudience") && r["replayed"] != true {
            self.notify()
        }
        Ok(r)
    }
    pub fn driver(&mut self, pid: &str, plugin: &str, method: &str, params: &Value) -> Reply {
        let p = self.projects.get(pid).ok_or("未找到项目")?;
        let record = list(&p["driverPlugins"])
            .iter()
            .find(|r| r["manifest"]["id"] == plugin)
            .ok_or("没有已安装的驱动")?;
        if list(&p["disabledPlugins"]).iter().any(|k| k == plugin) || self.revoked(pid) {
            return Err("驱动已停用".into());
        }
        self.drivers.call(&self.paths.home, record, method, params)
    }
    fn blocker(&self) -> &str {
        if !self.jobs.is_empty() || crate::knowledge::busy(&self.paths.home) {
            return "正在同步或写入项目资料，请稍后重试";
        }
        if team::busy(self) || sessions::blocker(self) {
            "正在处理协作请求，请稍后重试"
        } else {
            ""
        }
    }
    fn dispatch(&mut self, q: &Value) -> Reply {
        let method = name(&q["method"]);
        let p = &q["params"];
        if matches!(method, "workspace" | "agent" | "session") {
            let raw: Value = serde_json::from_str(name(&p["raw"])).map_err(|_| "内容无效")?;
            let mut d = if method == "workspace" {
                raw["data"].clone()
            } else {
                raw.clone()
            };
            if d.is_null() {
                d = json!({})
            }
            if !d.is_object() {
                return Err("参数无效".into());
            }
            d["_request"] = json!(self.request_id);
            d["_elapsed"] = json!(self.elapsed);
            if method == "workspace" {
                operations::action(self, name(&raw["action"]), &d)
            } else {
                let pid = name(&d["projectId"]);
                if !self.projects.contains_key(pid) || self.revoked(pid) {
                    return Err("项目不可用".into());
                }
                sessions::request(self, method, &d, name(&p["token"]))
            }
        } else {
            match method {
                "blocker" => Ok(json!(self.blocker())),
                // Allow a redeemed invitation or committed admin identity to finish saving
                // before releasing the profile lock. Leave headroom for Service::call's 35s timeout.
                "shutdown"
                    if p["update"] != true
                        && (team::enrolling(self) || !self.jobs.is_empty())
                        && self.elapsed < 28000 =>
                {
                    Err("@wait".into())
                }
                "shutdown" => Ok(json!(if p["update"] == true || !self.jobs.is_empty() {
                    self.blocker()
                } else {
                    ""
                })),
                "openDesktop" => operations::open_desktop(self, p),
                "islandActivity" | "islandDecision" => crate::activity::island(self, method, p),
                _ => Err("不支持的操作".into()),
            }
        }
    }
}
struct Pending {
    q: Value,
    start: Instant,
    next: Instant,
}
pub fn run(
    paths: Paths,
    app: Option<tauri::AppHandle>,
    port: u16,
    instance: String,
    rx: mpsc::Receiver<Value>,
    tx: mpsc::Sender<Value>,
) -> Result<(), String> {
    store::initialize(&paths.home)?;
    let restored = store::restore(&paths.home, &paths.legacy)?;
    if restored["needsMigration"] == true {
        return Err("无法读取旧版凭据".into());
    }
    let projects: HashMap<_, _> = list(&restored["projects"])
        .iter()
        .map(|p| (name(&p["id"]).to_owned(), p.clone()))
        .collect();
    let current = fs::read_to_string(paths.home.join("selected-project"))
        .ok()
        .filter(|id| projects.contains_key(id))
        .or_else(|| {
            list(&restored["projects"])
                .iter()
                .find(|p| p["demo"] != true)
                .map(|p| name(&p["id"]).to_string())
        })
        .unwrap_or_default();
    let db = store::open(&paths.home).map_err(|_| "无法打开项目")?;
    let mut c = Core {
        paths,
        app,
        port,
        instance,
        db,
        projects,
        current,
        tx,
        revision: now(),
        sessions: Default::default(),
        team: Default::default(),
        drivers: Default::default(),
        jobs: Default::default(),
        review: Value::Null,
        request_id: 0,
        elapsed: 0,
        waiting: Default::default(),
    };
    for pid in c.projects.keys().cloned().collect::<Vec<_>>() {
        if crate::knowledge::migrate_reads(&c.paths.home, c.projects.get_mut(&pid).unwrap())? {
            c.save(&pid)?;
        }
    }
    let mut knowledge = crate::knowledge::Background::default();
    let origin = format!("http://127.0.0.1:{port}");
    let desktop_plugins: Vec<Value> = [
        include_str!("../../plugins/kude/codex/desktop.json"),
        include_str!("../../plugins/kude/claude/desktop.json"),
    ]
    .into_iter()
    .zip(["codex", "claude"])
    .filter_map(|(s, id)| {
        let v = serde_json::from_str::<Value>(s).ok()?;
        Some(json!({"id":id,"url":v["desktopUrl"].as_str()?}))
    })
    .collect();
    c.tx.send(json!({"event":"ready","origin":origin,"desktopPlugins":desktop_plugins}))
        .map_err(|_| "通道已断开")?;
    c.notify();
    let mut pending = HashMap::<u64, Pending>::new();
    let mut tick = Instant::now();
    loop {
        let timeout = pending
            .values()
            .map(|r| r.next)
            .min()
            .unwrap_or(tick)
            .min(tick)
            .saturating_duration_since(Instant::now());
        match rx.recv_timeout(timeout) {
            Ok(q) if q.is_null() => break,
            Ok(q) if q["relaySocket"].is_number() => team::event(&mut c, &q),
            Ok(q) => {
                let Some(id) = q["id"].as_u64() else { continue };
                if q["method"] == "cancel" {
                    if pending
                        .get(&id)
                        .is_some_and(|r| r.q["method"] != "workspace")
                    {
                        pending.remove(&id);
                        sessions::cancel(&mut c, id);
                        c.waiting.remove(&id);
                        c.jobs.remove(&id);
                    }
                } else {
                    pending.insert(
                        id,
                        Pending {
                            q,
                            start: Instant::now(),
                            next: Instant::now(),
                        },
                    );
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(_) => break,
        }
        if Instant::now() >= tick {
            if knowledge.tick(&c.paths.home, &c.projects) {
                c.notify();
            }
            team::tick(&mut c);
            sessions::tick(&mut c);
            tick = Instant::now() + Duration::from_millis(250);
        }
        let due: Vec<_> = pending
            .iter()
            .filter(|(_, r)| r.next <= Instant::now())
            .map(|(&id, _)| id)
            .collect();
        for id in due {
            let Some(mut r) = pending.remove(&id) else {
                continue;
            };
            c.request_id = id;
            c.elapsed = r.start.elapsed().as_millis() as u64;
            let res = c.dispatch(&r.q);
            if res.as_ref().err().map(String::as_str) == Some("@wait") && c.elapsed < 610000 {
                r.next = Instant::now() + Duration::from_millis(150);
                pending.insert(id, r);
                continue;
            }
            if res.as_ref().err().is_some_and(|e| e == "@wait") {
                sessions::cancel(&mut c, id);
            }
            c.waiting.remove(&id);
            c.jobs.remove(&id);
            let stop = r.q["method"] == "shutdown" && res.as_ref().is_ok_and(|v| v == "");
            let msg = match res {
                Ok(v) => json!({"id":id,"result":v}),
                Err(e) => json!({"id":id,"error":if e=="@wait"{"请求超时".into()}else{e}}),
            };
            let _ = c.tx.send(msg);
            if stop {
                return Ok(());
            }
        }
    }
    Ok(())
}
