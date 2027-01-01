//! Team protocol owned by the gateway dispatcher. Network work never borrows
//! a project or holds a SQLite transaction. The dispatcher rechecks the live
//! project when each operation finishes.
pub mod delivery;
mod http;
mod materials;
mod resources;
mod secure;
mod socket;
mod transport;

use crate::engine::{guid, name, now, Core};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::mpsc,
    time::Instant,
};

type Reply = Result<Value, String>;
const RESPONSE: &str = "服务响应异常，请核对协作服务地址";
const CHANGED: &str = "空间关联资料已变化。已保留本次选择，请核对最新列表后再保存。";
const INTERRUPTED: &str = "未收到团队空间的创建确认。请在重连后检查空间列表，再决定是否重试";
const WAIT: &str = "@wait";

fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn remove(v: &mut Value, key: &str) {
    if let Some(obj) = v.as_object_mut() {
        obj.remove(key);
    }
}
fn ok() -> Reply {
    Ok(json!({"ok":true}))
}

#[derive(Default)]
pub struct Team {
    materials: materials::Queue,
    next_socket: u64,
    links: HashMap<String, Link>,
    requests: HashMap<u64, Request>,
}

// A socket number belongs to one handshake. Events from superseded sockets
// are ignored even when the user explicitly takes the same identity back.
#[derive(Default)]
struct Link {
    channel: Option<secure::Channel>,
    last_directory: Value,
    socket: Option<u64>,
    opened: bool,
    online: bool,
    retry_at: Option<Instant>,
    attempts: u32,
    deadline: Option<Instant>,
    buffered: usize,
    registrations: VecDeque<Instant>,
    registered: Value,
    fallback: bool,
    tokens: f64,
    refill: Option<Instant>,
    reclaiming: bool,
    creates: VecDeque<Create>,
    members: Vec<Value>,
    invite: Option<Value>,
    transfer: Value,
    error: String,
    inbound_error: bool,
    outbox_error: bool,
}
struct Create {
    id: String,
    name: String,
    start: Instant,
    tx: mpsc::Sender<Reply>,
}
struct Request {
    pid: String,
    job: Job,
    rx: mpsc::Receiver<Reply>,
}
enum Job {
    Library,
    AgentLibrary {
        reading: bool,
        started: Instant,
        visible: bool,
    },
    Discussion {
        slot: String,
        lease: String,
        input: Value,
    },
    Join {
        key: String,
        registration: Option<Value>,
    },
    Host {
        version: String,
        url: String,
    },
    Invite {
        initial: bool,
    },
    Revoke,
    Device,
    Identity,
    Transfer,
    LinkDevice {
        creating: bool,
    },
    ListInvites,
    CancelInvite,
    Git,
    Refs {
        id: Value,
        before: Value,
        refs: Value,
    },
    Space,
}

pub fn busy(c: &Core) -> bool {
    !c.team.requests.is_empty() || c.team.links.values().any(|x| x.reclaiming)
}

pub fn enrolling(c: &Core) -> bool {
    c.team
        .requests
        .values()
        .any(|r| matches!(r.job, Job::Join { .. } | Job::Host { .. }))
}

// A projectResult probe can arrive while the enrollment whose response was
// lost is still in flight. Wait for its local receipt instead of redeeming twice.
pub fn registration_pending(c: &Core, registration: Option<&Value>) -> Option<Reply> {
    let requested = registration?;
    c.team.requests.iter().find_map(|(ticket, request)| {
        if *ticket == c.request_id {
            return None;
        }
        let Job::Join {
            registration: Some(prior),
            ..
        } = &request.job
        else {
            return None;
        };
        if prior["key"] != requested["key"] {
            return None;
        }
        Some(Err(if prior["input"] == requested["input"] {
            WAIT
        } else {
            "项目请求内容已变化，请重新核对"
        }
        .into()))
    })
}

fn hosting(c: &Core, pid: &str) -> bool {
    c.team
        .requests
        .values()
        .any(|r| r.pid == pid && matches!(r.job, Job::Host { .. }))
}

fn online(c: &Core, pid: &str) -> bool {
    c.team.links.get(pid).is_some_and(|x| x.online)
}

pub fn peers(c: &Core, pid: &str) -> Vec<Value> {
    let Some(p) = c.projects.get(pid) else {
        return vec![];
    };
    if p["accessBlocked"] == true {
        return vec![];
    }
    let mut peers = rows(&p["peers"]).to_vec();
    // Cached directory entries remain addressable while the app reconnects.
    if !online(c, pid) {
        for peer in &mut peers {
            peer["online"] = json!(false);
            peer["gatewayOnline"] = json!(false);
        }
    }
    peers
}

pub fn status(c: &Core, pid: &str) -> Value {
    let Some(p) = c.projects.get(pid) else {
        return Value::Null;
    };
    let creds = &p["credentials"];
    let link = c.team.links.get(pid);
    let state = if creds.is_null() {
        "local"
    } else if p["accessBlocked"] == true || p["connectionReplaced"] == true {
        "unauthorized"
    } else if online(c, pid) {
        "online"
    } else if link.is_some_and(|x| x.socket.is_none()) {
        "offline"
    } else {
        "connecting"
    };
    let mut info = json!({"url":name(&creds["url"]),"status":state,"admin":creds["isAdmin"]==true,
        "git":creds["git"],"members":[]});
    if creds.is_null() && p["demo"] != true {
        info["hostVersion"] = json!(resources::host_version(p));
        if let Ok(url) = c.db.query_row(
            "SELECT url FROM pending_hosts WHERE project=? ORDER BY rowid DESC LIMIT 1",
            [pid],
            |r| r.get::<_, String>(0),
        ) {
            info["pendingHost"] = json!(url);
        }
    } else if !creds.is_null() {
        info["memberId"] = creds["memberId"].clone();
    }
    if p["connectionReplaced"] == true {
        info["replaced"] = json!(true);
        info["reclaiming"] = json!(link.is_some_and(|x| x.reclaiming));
    }
    if let Some(x) = link {
        info["members"] = json!(x.members);
        if state == "online" && !x.transfer.is_null() {
            info["adminTransfer"] = x.transfer.clone();
        }
        if let Some(invite) = &x.invite {
            info["invite"] = invite.clone();
        }
        let error = if !x.error.is_empty() {
            &x.error
        } else if x.inbound_error {
            "无法核验团队消息，等待对方重试"
        } else if x.outbox_error {
            "待发送消息处理失败，将自动重试"
        } else {
            ""
        };
        if !error.is_empty() {
            info["error"] = json!(error);
        }
    }
    info
}

// Attach progress to the live relay request. Never expose the query or a
// requested path before the gateway has actually returned that document.
pub(crate) fn agent_library(c: &mut Core, d: &Value) -> Reply {
    let result = action(c, "library", d).ok_or("资料库不可用")?;
    let ticket = d["_request"].as_u64().unwrap_or_default();
    if let Some(req) = c.team.requests.get_mut(&ticket) {
        if matches!(req.job, Job::Library) {
            req.job = Job::AgentLibrary {
                reading: d["op"] == "read",
                started: Instant::now(),
                visible: false,
            };
        }
    }
    result
}

pub(crate) fn cancel_notch_read(c: &mut Core) {
    let ticket = c.request_id;
    if matches!(c.team.requests.get(&ticket).map(|r| &r.job), Some(Job::Library)) {
        c.team.requests.remove(&ticket);
    }
}

pub(crate) fn cancel_agent_library(c: &mut Core, ticket: u64) {
    if let Some(Request {
        job: Job::AgentLibrary { visible, .. },
        ..
    }) = c.team.requests.get(&ticket)
    {
        let redraw = *visible;
        c.team.requests.remove(&ticket);
        if redraw {
            c.notify()
        }
    }
}

pub(crate) fn library_progress(c: &Core, pid: &str) -> Option<&'static str> {
    let mut progress = None;
    for req in c.team.requests.values().filter(|r| r.pid == pid) {
        if let Job::AgentLibrary {
            visible: true,
            reading,
            ..
        } = req.job
        {
            if reading {
                return Some("reading");
            }
            progress = Some("searching");
        }
    }
    progress
}

pub fn tick(c: &mut Core) {
    materials::tick(c);
    if reveal_library_work(&mut c.team, Instant::now()) {
        c.notify()
    }
    let ids: Vec<String> = c
        .projects
        .iter()
        .filter(|(_, p)| !p["credentials"].is_null())
        .map(|(id, _)| id.clone())
        .collect();
    for pid in ids {
        socket::tick(c, &pid);
    }
}

fn reveal_library_work(team: &mut Team, now: Instant) -> bool {
    let mut redraw = false;
    for req in team.requests.values_mut() {
        if let Job::AgentLibrary {
            started, visible, ..
        } = &mut req.job
        {
            if !*visible && now.saturating_duration_since(*started).as_millis() >= 400 {
                *visible = true;
                redraw = true;
            }
        }
    }
    redraw
}

#[test]
fn only_slow_agent_requests_pulse_once() {
    use std::time::Duration;
    let mut team = Team::default();
    let started = Instant::now();
    for (id, job) in [
        Job::Library,
        Job::AgentLibrary {
            reading: true,
            started,
            visible: false,
        },
    ]
    .into_iter()
    .enumerate()
    {
        team.requests.insert(
            id as u64,
            Request {
                pid: "p".into(),
                job,
                rx: mpsc::channel().1,
            },
        );
    }
    assert!(!reveal_library_work(
        &mut team,
        started + Duration::from_millis(399)
    ));
    assert!(reveal_library_work(
        &mut team,
        started + Duration::from_millis(400)
    ));
    assert!(!reveal_library_work(
        &mut team,
        started + Duration::from_secs(1)
    ));
    assert!(matches!(team.requests[&0].job, Job::Library));
}

pub fn event(c: &mut Core, frame: &Value) {
    socket::event(c, frame);
}

// Deferred commands are polled by request id. In particular a retry of the
// dispatcher must never issue a second invitation or redeem an invite twice.
pub fn action(c: &mut Core, op: &str, d: &Value) -> Option<Reply> {
    let ticket = d["_request"].as_u64().unwrap_or_default();
    if c.team.requests.contains_key(&ticket) {
        return Some(poll(c, ticket));
    }
    if op == "localOffers" {
        return Some(materials::desktop(c, d));
    }
    if op == "joinProject" {
        return Some(http::join(c, ticket, d));
    }
    if !matches!(
        op,
        "hostProject"
            | "library"
            | "libraryDraft"
            | "libraryCache"
            | "reclaimConnection"
            | "invite"
            | "listInvites"
            | "cancelInvite"
            | "replaceInvite"
            | "labelDevice"
            | "identity"
            | "deviceTrust"
            | "linkDevice"
            | "transferAdmin"
            | "revoke"
            | "createSpace"
            | "setRefs"
            | "shareGit"
    ) {
        return None;
    }
    let pid = name(&d["projectId"]);
    let Some(p) = c.projects.get(pid) else {
        return Some(Err("未找到该项目".into()));
    };
    if op != "reclaimConnection" && p["accessBlocked"] == true {
        return Some(Err(if p["connectionReplaced"] == true {
            "其他客户端正在使用本机的连接凭据，请在项目设置中切回"
        } else {
            "该项目的团队访问权限已撤销"
        }
        .into()));
    }
    if d.get("expectedTeam")
        .is_some_and(|v| *v != !p["credentials"].is_null())
    {
        return Some(Err("项目共享范围已变化，请刷新后重新核对".into()));
    }
    Some(match op {
        "libraryCache" => crate::documents::offline(&c.db, p, d),
        "libraryDraft" if d["expectedTeam"].is_boolean() => {
            crate::documents::suggestions(&c.db, p, None, name(&d["op"]), d)
        }
        "library" => {
            if d["op"] == "save" && d["expectedTeam"].as_bool() != Some(!p["credentials"].is_null())
            {
                return Some(Err("请重新确认共享范围".into()));
            }
            if d["personal"] == true && d["op"] == "save" {
                return Some(Err("本机存档仅供查阅".into()));
            }
            if p["credentials"].is_null() || d["personal"] == true {
                crate::documents::local(&c.db, p, d)
            } else {
                http::authorized(
                    c,
                    ticket,
                    pid,
                    Job::Library,
                    "library",
                    crate::tools::pick(
                        d,
                        &[
                            "op",
                            "path",
                            "base",
                            "content",
                            "version",
                            "query",
                            "excerpts",
                            "asset",
                            "metadataOnly",
                        ],
                    ),
                )
            }
        }
        "deviceTrust" => secure::control(c, pid, d),
        "hostProject" => http::host(c, ticket, pid, d),
        "reclaimConnection" => socket::reclaim(c, pid, d),
        "createSpace" => create_space(c, ticket, pid, d),
        "setRefs" => set_refs(c, pid, d),
        "labelDevice" | "linkDevice" | "transferAdmin" | "identity" => {
            if !d["memberId"].is_string() || p["credentials"]["memberId"] != d["memberId"] {
                Err("请重新确认当前成员身份".into())
            } else if op == "identity" {
                http::authorized(
                    c,
                    ticket,
                    pid,
                    Job::Identity,
                    "identity",
                    json!({"memberId":d["memberId"],"mode":d["mode"],"targetId":d["targetId"],
                   "identityId":d["identityId"],"confirmAdmin":d["confirmAdmin"]}),
                )
            } else if op == "transferAdmin" {
                http::authorized(
                    c,
                    ticket,
                    pid,
                    Job::Transfer,
                    "admin/transfer",
                    json!({"memberId":d["memberId"],"mode":d["mode"],"targetId":d["targetId"],"id":d["id"]}),
                )
            } else if op == "linkDevice" {
                http::authorized(
                    c,
                    ticket,
                    pid,
                    Job::LinkDevice {
                        creating: d["mode"] == "create",
                    },
                    "device/link",
                    json!({"memberId":d["memberId"],"mode":d["mode"],"targetId":d["targetId"],"code":d["code"]}),
                )
            } else {
                http::authorized(
                    c,
                    ticket,
                    pid,
                    Job::Device,
                    "device/label",
                    json!({"memberId":d["memberId"],"label":d["label"]}),
                )
            }
        }
        _ if p["credentials"]["isAdmin"] != true => Err(if op == "invite" {
            "请项目管理员生成邀请"
        } else {
            "需要项目管理员权限"
        }
        .into()),
        "listInvites" => {
            http::authorized(c, ticket, pid, Job::ListInvites, "invites/list", json!({}))
        }
        "cancelInvite" => http::authorized(
            c,
            ticket,
            pid,
            Job::CancelInvite,
            "invites/revoke",
            json!({"id":d["id"]}),
        ),
        "replaceInvite" => http::authorized(
            c,
            ticket,
            pid,
            Job::Invite { initial: false },
            "invites/replace",
            json!({"id":d["id"]}),
        ),
        "invite" => http::invite(c, ticket, pid, false),
        "revoke" => http::authorized(
            c,
            ticket,
            pid,
            Job::Revoke,
            "revoke",
            json!({"memberId":d["memberId"]}),
        ),
        "shareGit" => share_git(c, ticket, pid, d),
        _ => unreachable!(),
    })
}

// Arbitrate only the device that may handle an @. The selected session,
// excerpts, account names and the local reply path stay on the device.
pub(crate) fn discussion_lease<'a>(c: &'a Core, pid: &str) -> Result<&'a str, String> {
    c.team
        .links
        .get(pid)
        .filter(|l| l.online)
        .ok_or("团队服务已断开，恢复连接后再交接。")?
        .last_directory["handoffLease"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "请联系管理员更新团队服务后再交接。".into())
}

pub(crate) fn claim_discussion(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let lease = discussion_lease(c, pid)?.to_owned();
    let slot = crate::engine::hash(
        json!(["discussion", pid, d["id"], d["messageId"]])
            .to_string()
            .as_bytes(),
    );
    let err = "无法保存本机交接记录";
    c.db.execute(
        "INSERT OR IGNORE INTO discussion_claims VALUES(?,?,?)",
        rusqlite::params![pid, slot, crate::engine::hash(guid().as_bytes())],
    )
    .map_err(|_| err)?;
    let holder: String =
        c.db.query_row(
            "SELECT holder FROM discussion_claims WHERE project=? AND slot=?",
            rusqlite::params![pid, slot],
            |r| r.get(0),
        )
        .map_err(|_| err)?;
    let body = json!({"endpoint":d["id"],"slot":slot,"holder":holder,"lease":lease});
    let job = Job::Discussion {
        slot,
        lease,
        input: d.clone(),
    };
    http::authorized(
        c,
        d["_request"].as_u64().unwrap_or_default(),
        pid,
        job,
        "discussions/claim",
        body,
    )
}

fn poll(c: &mut Core, ticket: u64) -> Reply {
    let result = match c.team.requests[&ticket].rx.try_recv() {
        Ok(result) => result,
        Err(mpsc::TryRecvError::Empty) => return Err(WAIT.into()),
        Err(mpsc::TryRecvError::Disconnected) => Err("协作服务请求中断".into()),
    };
    let Request { pid, job, .. } = c.team.requests.remove(&ticket).unwrap();
    finish(c, ticket, &pid, job, result)
}

fn finish(c: &mut Core, ticket: u64, pid: &str, job: Job, result: Reply) -> Reply {
    match job {
        Job::Discussion { slot, lease, input } => {
            let r = result?;
            if r["ok"] != true
                || r["slot"] != slot
                || !c
                    .team
                    .links
                    .get(pid)
                    .is_some_and(|l| l.online && l.last_directory["handoffLease"] == lease)
            {
                return Err("连接已变化，请重新核对交接。".into());
            }
            let previous = c
                .local(pid)
                .into_iter()
                .find(|a| a["id"] == input["id"] && a["sample"] != true)
                .ok_or("原会话已断开")?;
            crate::sessions::discussion::assign(c, pid, &previous, &input)
        }
        Job::Library | Job::AgentLibrary { .. } => {
            if matches!(job, Job::AgentLibrary { visible: true, .. }) {
                c.notify();
            }
            if c.revoked(pid) {
                return Err("当前项目不可访问".into());
            }
            result
        }
        Job::Join { key, registration } => http::install(c, result?, &key, registration),
        Job::Host { version, url } => {
            c.notify();
            http::attach(c, ticket, pid, result?, &version, &url)
        }
        Job::Invite { initial } => {
            let invite = match result {
                Ok(v) => v["invite"].clone(),
                Err(_) if initial => Value::Null,
                Err(e) => return Err(e),
            };
            if c.projects[pid]["accessBlocked"] == true {
                return Err("该项目的团队访问权限已撤销".into());
            }
            if c.projects[pid]["credentials"]["isAdmin"] != true {
                return Err("项目管理员已变更，请重新核对权限".into());
            }
            c.team.links.entry(pid.into()).or_default().invite = Some(invite.clone());
            c.notify();
            Ok(json!({"invite":invite}))
        }
        Job::ListInvites
        | Job::CancelInvite
        | Job::Identity
        | Job::Transfer
        | Job::Device
        | Job::LinkDevice { .. } => {
            let v = result?;
            if c.projects[pid]["accessBlocked"] == true {
                return Err("该项目的团队访问权限已撤销".into());
            }
            match job {
                Job::Identity if v["ok"] == true => {
                    if let Some(code) = v.get("code") {
                        if !crate::inbound::id(code) || !v["expires"].is_u64() {
                            return Err(RESPONSE.into());
                        }
                        return Ok(json!({"code":code,"expires":v["expires"]}));
                    }
                    Ok(json!({"ok":true,"pair":v["pair"].as_u64(),"recover":v["recover"].as_u64()}))
                }
                Job::Transfer if v["ok"] == true => ok(),
                Job::ListInvites => {
                    let list = v["invites"].as_array().ok_or(RESPONSE)?;
                    if list.len() > 148
                        || !list.iter().all(|r| {
                            crate::inbound::id(&r["id"])
                                && r["expires"].is_u64()
                                && r["status"].is_string()
                        })
                    {
                        return Err(RESPONSE.into());
                    }
                    Ok(json!({"invites":list}))
                }
                Job::CancelInvite if v["ok"] == true => {
                    c.team.links.entry(pid.into()).or_default().invite = None;
                    c.notify();
                    ok()
                }
                Job::LinkDevice { creating: false } if v["ok"] == true => ok(),
                Job::LinkDevice { creating: true }
                    if v["ok"] == true
                        && v["expires"].is_u64()
                        && crate::inbound::id(&v["code"])
                        && v["code"].as_str().is_some_and(|s| s.len() == 16) =>
                {
                    Ok(json!({"code":v["code"],"expires":v["expires"]}))
                }
                Job::Device if v["deviceLabel"].is_string() => {
                    Ok(json!({"deviceLabel":v["deviceLabel"]}))
                }
                _ => Err(RESPONSE.into()),
            }
        }
        Job::Space => result,
        Job::Revoke => result.and_then(|_| ok()),
        Job::Git => {
            let result = result?;
            let mut p = c.projects[pid].clone();
            if p["accessBlocked"] == true {
                return Err("该项目的团队访问权限已撤销".into());
            }
            let git = resources::git(&result["git"])?;
            p["credentials"]["git"] = git.clone();
            save(c, pid, p)?;
            Ok(json!({"git":git}))
        }
        Job::Refs { id, before, refs } => {
            result?;
            let mut p = c.projects[pid].clone();
            let unavailable = "空间已不可用，请核对最新列表";
            if p["accessBlocked"] == true {
                return Err(unavailable.into());
            }
            let target = p["spaces"]
                .as_array_mut()
                .and_then(|spaces| spaces.iter_mut().find(|s| s["id"] == id))
                .ok_or(unavailable)?;
            let actual = published_refs(target);
            if actual != before && actual != refs {
                return Err(CHANGED.into());
            }
            target["refs"] = refs;
            target["localRefs"] = json!(false);
            remove(target, "teamRefs");
            save(c, pid, p)?;
            ok()
        }
    }
}

// Keep the last committed projection in memory if saving fails.
fn save(c: &mut Core, pid: &str, p: Value) -> Result<(), String> {
    let old = c.projects.insert(pid.into(), p);
    if let Err(e) = c.save(pid) {
        if let Some(old) = old {
            c.projects.insert(pid.into(), old);
        }
        return Err(e);
    }
    Ok(())
}

fn create_space(c: &mut Core, ticket: u64, pid: &str, d: &Value) -> Reply {
    let title = resources::label(&d["name"], false)?;
    let description = resources::label(&d["description"], true)?;
    if hosting(c, pid) {
        return Err("正在连接团队服务，请稍后再创建空间".into());
    }
    let p = &c.projects[pid];
    if rows(&p["spaces"]).iter().any(|s| s["name"] == title)
        || c.team
            .links
            .get(pid)
            .is_some_and(|x| x.creates.iter().any(|s| s.name == title))
    {
        return Err("该空间名称已存在".into());
    }
    let id = guid();
    let mut space = json!({"id":id,"name":title,"description":description});
    if p["credentials"].is_null() {
        let mut p = p.clone();
        space["refs"] = json!([]);
        p["spaces"]
            .as_array_mut()
            .ok_or("请选择有效的空间")?
            .push(space);
        save(c, pid, p)?;
        return Ok(json!({"id":id}));
    }
    let link = c
        .team
        .links
        .get_mut(pid)
        .filter(|x| x.online)
        .ok_or("请先连接团队服务再创建空间")?;
    if !d["memberIds"].is_null() {
        let invalid = "请选择项目内的成员";
        let mut members = vec![];
        for id in d["memberIds"]
            .as_array()
            .ok_or(invalid)?
            .iter()
            .chain([&p["credentials"]["memberId"]])
        {
            if !link.members.iter().any(|m| m["id"] == *id) {
                return Err(invalid.into());
            }
            if !members.contains(id) {
                members.push(id.clone());
            }
        }
        space["memberIds"] = json!(members);
    }
    if !link.write(&c.tx, json!({"op":"space","space":space})) {
        return Err(INTERRUPTED.into());
    }
    let (tx, rx) = mpsc::channel();
    link.creates.push_back(Create {
        id,
        name: title.into(),
        start: Instant::now(),
        tx,
    });
    c.team.requests.insert(
        ticket,
        Request {
            pid: pid.into(),
            job: Job::Space,
            rx,
        },
    );
    Err(WAIT.into())
}

fn published_refs(s: &Value) -> Value {
    let key = if s["localRefs"] == true {
        "teamRefs"
    } else {
        "refs"
    };
    json!(rows(&s[key]))
}

fn share_git(c: &mut Core, ticket: u64, pid: &str, d: &Value) -> Reply {
    let git = if d["clear"] == true {
        Value::Null
    } else {
        let kb = crate::knowledge::call(&c.paths.home, &c.projects[pid], "status", &json!({}))?;
        if kb["configured"] != true {
            return Err("请先在本机连接仓库".into());
        }
        resources::git(&kb)?
    };
    http::authorized(c, ticket, pid, Job::Git, "git", json!({"git":git}))
}

pub fn set_refs(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let ticket = d["_request"].as_u64().unwrap_or_default();
    if c.team.requests.contains_key(&ticket) {
        return poll(c, ticket);
    }
    let p = c.projects.get(pid).ok_or("未找到该项目")?;
    let shared = !p["credentials"].is_null();
    let s = rows(&p["spaces"])
        .iter()
        .find(|s| s["id"] == d["spaceId"])
        .ok_or("空间不存在")?;
    let mut refs = vec![];
    for path in d["refs"]
        .as_array()
        .filter(|v| v.len() <= 200)
        .ok_or("请检查关联资料数量")?
    {
        let path = resources::field(path, 1024)?;
        if !refs.contains(&path) {
            refs.push(path);
        }
    }
    let refs = json!(refs);
    if hosting(c, pid) || d.get("shared").is_some_and(|value| *value != shared) {
        return Err("项目共享范围已变化，请重新核对".into());
    }
    let before = published_refs(s);
    if d.get("expectedRefs").is_some_and(|v| *v != before) {
        return Err(CHANGED.into());
    }
    if d.get("sourceId").is_some() || d.get("head").is_some() {
        let kb = crate::knowledge::call(&c.paths.home, p, "status", &json!({}))?;
        if kb["sourceId"] != d["sourceId"] || kb["head"] != d["head"] {
            return Err("仓库版本已变化，请核对后再保存。".into());
        }
    }
    let job = Job::Refs {
        id: s["id"].clone(),
        before: before.clone(),
        refs: refs.clone(),
    };
    if !shared {
        return finish(c, ticket, pid, job, ok());
    }
    if p["accessBlocked"] == true || s["canEditRefs"] != true || !online(c, pid) {
        return Err("请由在线的空间创建人或项目管理员编辑".into());
    }
    let mut input = json!({"spaceId":s["id"],"refs":resources::refs(&refs)?});
    let route = if s["supportsExpectedRefs"] == true {
        input["expectedRefs"] = resources::refs(&before)?;
        "refs/compare"
    } else if d["allowLegacy"] == true {
        "refs"
    } else {
        return Err("当前中继无法检查并发修改，请重新确认共享范围。".into());
    };
    http::authorized(c, ticket, pid, job, route, input)
}
