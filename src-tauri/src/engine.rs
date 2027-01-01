//! Serialized desktop state and local gateway dispatch. Only network and UI operations
//! leave the owner thread. Pending requests yield between events.
use crate::{driver_process, operations, service::Reply, sessions, store, team, vault, Paths};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    sync::mpsc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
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
// Only the last successful read per project. Never persisted or sent to peers.
pub struct LibraryRead {
    pub seq: u64,
    pub path: String,
    pub version: u64,
    pub at: u64,
    pub direct: bool,
    pub team: bool,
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
    // Session-local signal for the desktop. Never included in the relay roster.
    pub library_reads: HashMap<String, LibraryRead>,
    // Private desktop drafts. Never part of a project snapshot sent to peers.
    pub handoffs: HashMap<(String, String), Value>,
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
        if let Some(records) = p["driverPlugins"].as_array_mut() {
            records.retain(|r| r["managed"] != true)
        }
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
        self.handoffs.retain(|(p, _), _| p != pid);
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
    pub fn note_document(&mut self, pid: &str, doc: &Value, direct: bool) {
        let Some(p) = self.projects.get(pid) else { return };
        let Some(path) = doc["path"].as_str().filter(|s| !s.is_empty()) else { return };
        self.library_reads.insert(pid.to_owned(), LibraryRead {
            seq: self.library_reads.get(pid).map_or(1, |r| r.seq + 1),
            path: path.to_owned(), version: doc["version"].as_u64().unwrap_or_default(),
            team: !p["credentials"].is_null(), direct, at: now(),
        });
        self.notify();
    }
    pub fn notify(&mut self) {
        for p in self
            .projects
            .values_mut()
            .filter(|p| p.get("driverPlugins").is_none())
        {
            self.drivers.hydrate(p)
        }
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
        let record = self
            .drivers
            .installed
            .get(plugin)
            .or_else(|| {
                list(&p["driverPlugins"])
                    .iter()
                    .find(|r| r["manifest"]["id"] == plugin)
            })
            .cloned()
            .ok_or("没有已安装的驱动")?;
        if list(&p["disabledPlugins"]).iter().any(|k| k == plugin) || self.revoked(pid) {
            return Err("驱动已停用".into());
        }
        self.drivers.call(&self.paths.home, &record, method, params)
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
                "notchActivity" | "notchDecision" | "notchReply" => {
                    crate::activity::notch(self, method, p)
                }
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
    let mut drivers = driver_process::Pool::load(&db)?;
    drivers.provision(&db, &paths)?;
    let mut c = Core {
        paths,
        app,
        port,
        instance,
        db,
        projects,
        current,
        tx,
        handoffs: HashMap::new(),
        revision: now(),
        library_reads: HashMap::new(),
        sessions: Default::default(),
        team: Default::default(),
        drivers,
        jobs: Default::default(),
        review: Value::Null,
        request_id: 0,
        elapsed: 0,
        waiting: Default::default(),
    };
    for p in c.projects.values_mut() {
        // Preserve legacy memberships for review, without silently choosing a destination.
        if let Some(agents) = p["agents"].as_array_mut() {
            for a in agents {
                if a["sample"] != true && list(&a["spaceIds"]).len() > 1 {
                    a["paused"] = json!(true);
                }
            }
        }
        c.drivers.hydrate(p);
    }
    for pid in c.projects.keys().cloned().collect::<Vec<_>>() {
        if crate::knowledge::migrate_reads(&c.paths.home, c.projects.get_mut(&pid).unwrap())? {
            c.save(&pid)?;
        }
    }
    let origin = format!("http://127.0.0.1:{port}");
    let desktop_plugins: Vec<Value> = sessions::packaged()
        .iter()
        .filter_map(|v| Some(json!({"id":v["id"],"url":v["desktopUrl"].as_str()?})))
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
                        team::cancel_agent_library(&mut c, id);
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
            team::cancel_agent_library(&mut c, id);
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
