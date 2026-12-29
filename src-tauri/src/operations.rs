//! UI commands and projections. The desktop never receives project credentials
//! or the private state used to authorize an Agent session.
use crate::{
    activity, engine::*, knowledge, messages, native, overview, service::Reply, sessions, store,
    team, tools::pick,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::PathBuf};
fn actors(p: &Value) -> Vec<&Value> {
    std::iter::once(&p["humanId"])
        .chain(
            list(&p["agents"])
                .iter()
                .filter(|a| a["sample"] != true)
                .map(|a| &a["id"]),
        )
        .collect()
}
fn positions(p: &Value) -> Vec<Value> {
    list(&p["spaces"])
        .iter()
        .map(|s| json!([s["id"], p["cursors"][name(&s["id"])]]))
        .collect()
}
fn snapshot(c: &Core, p: &Value) -> Reply {
    let positions = positions(p);
    messages::read(
        &c.paths.home,
        &json!({"kind":"snapshot","projectId":p["id"],"human":p["humanId"],"actors":actors(p),"positions":positions,"agents":list(&p["agents"]).iter().map(|a|pick(a,&["id","spaceIds"])).collect::<Vec<_>>()}),
    )
}
fn state(c: &Core, pid: &str) -> Reply {
    if pid.is_empty() {
        return Ok(
            json!({"watchRevision":c.revision,"project":null,"projects":[],"appearance":store::settings(&c.db,None)?["appearance"],"startAtHome":true}),
        );
    }
    let p = c.projects.get(pid).ok_or("项目不存在")?;
    let blocked = c.revoked(pid);
    let mut snap = if blocked {
        json!({"messages":[],"open":[],"answered":[],"settings":store::settings(&c.db,Some(pid))?})
    } else {
        snapshot(c, p)?
    };
    let mut projects = vec![];
    for (id, other) in &c.projects {
        if other["demo"] == true {
            continue;
        }
        let total = if id == pid {
            snap["unread"]
                .as_object()
                .map_or(0, |o| o.values().filter_map(Value::as_u64).sum::<u64>())
        } else if c.revoked(id) {
            0
        } else {
            // The switcher needs counts only. Do not load the other projects' conversations.
            let cursors = json!(positions(other)).to_string();
            let mut stmt =
                c.db.prepare_cached(messages::sql("unread")?)
                    .map_err(|_| "无法读取未读数")?;
            let rows = stmt
                .query_map([cursors.as_str(), id, id, name(&other["humanId"])], |r| {
                    r.get::<_, u64>(1)
                })
                .map_err(|_| "无法读取未读数")?;
            rows.sum::<rusqlite::Result<u64>>()
                .map_err(|_| "无法读取未读数")?
        };
        projects.push(json!({"id":id,"name":other["name"],"demo":false,"unread":total}));
    }
    projects.sort_by(|a, b| {
        name(&a["name"])
            .cmp(name(&b["name"]))
            .then(name(&a["id"]).cmp(name(&b["id"])))
    });
    let mut spaces = list(&p["spaces"]).to_vec();
    for s in &mut spaces {
        let id = name(&s["id"]).to_owned();
        s["unread"] = json!(snap["unread"][&id].as_u64().unwrap_or_default());
        s["messageCount"] = json!(snap["counts"][&id].as_u64().unwrap_or_default());
        if !blocked {
            s["lastSeenId"] = p["cursors"][&id].clone()
        }
    }
    let mut roster = c.roster(pid);
    for a in &mut roster {
        if a["local"] != true || a["host"] == "Human" {
            continue;
        }
        if let Some(raw) = agent(p, &a["id"]) {
            if let Some(id) = raw.get("pluginId") {
                a["pluginId"] = id.clone()
            } else if raw["host"] != "Other" {
                a["pluginId"] = json!(plugin_id(raw))
            }
            a["pending"] = json!(snap["pending"][name(&a["id"])].as_u64().unwrap_or_default());
            if !blocked {
                merge(a, sessions::view(c, pid, raw))
            }
        }
    }
    for k in ["messages", "open", "answered"] {
        if let Some(rows) = snap[k].as_array_mut() {
            sessions::decorate(c, pid, rows)
        }
    }
    let kb = |op| knowledge::call(&c.paths.home, p, op, &json!({}));
    let mut out = json!({"watchRevision":c.revision,"revision":c.revision,"startAtHome":false,"projects":projects,
 "appearance":snap["settings"]["appearance"],"pins":snap["settings"]["pins"],"canLaunch":c.app.is_some(),"canInstallDrivers":c.app.is_some(),
 "reusableDrivers":reusable(c,pid).into_iter().map(|(key,r)|{let mut v=pick(&r["manifest"],&["id","label","version"]);v["key"]=json!(key);v}).collect::<Vec<_>>(),
 "project":pick(p,&["id","name","owner","humanId","demo"]),"spaces":spaces,"agents":roster,
 "messages":snap["messages"],"openItems":snap["open"],"answeredItems":snap["answered"],"knowledge":kb("status")?,"proposals":kb("proposals")?,"relay":team::status(c,pid)});
    for k in [
        "localPlugins",
        "driverPlugins",
        "disabledPlugins",
        "formerAgents",
    ] {
        out[k] = json!(list(&p[k]))
    }
    Ok(out)
}
fn read(c: &Core, pid: &str, op: &str, d: &Value) -> Reply {
    let p = &c.projects[pid];
    let mut q = pick(d, &["id", "spaceId", "before", "limit", "filter", "query"]);
    merge(
        &mut q,
        json!({"kind":if op=="readAttachment"{"attachment"}else{op},"projectId":pid,"human":p["humanId"],"actors":actors(p)}),
    );
    if op == "history" && q["limit"].is_null() {
        q["limit"] = json!(100)
    }
    if matches!(op, "searchMessages" | "inboxAnswerMatches") {
        q["query"] = field(&q["query"], 512, false)?;
    }
    if matches!(op, "activity" | "exchanges") {
        let a = agent(p, &d["id"]).ok_or("未找到此设备的 Agent")?;
        q["actor"] = a["id"].clone();
        q["spaces"] = json!(list(&p["spaces"])
            .iter()
            .filter(|s| list(&a["spaceIds"]).contains(&s["id"]))
            .map(|s| &s["id"])
            .collect::<Vec<_>>());
        if op == "activity" {
            if list(&q["spaces"]).is_empty() {
                return Ok(json!({"items":[]}));
            }
            q["source"] =
                knowledge::call(&c.paths.home, p, "status", &json!({}))?["sourceId"].take();
        } else {
            if q["filter"].is_null() {
                q["filter"] = json!("all")
            }
            if !matches!(
                name(&q["filter"]),
                "all" | "sent" | "received" | "decision" | "mine"
            ) {
                return Err("未知的记录类型".into());
            }
            q["query"] = field(&json!(name(&d["query"])), 256, true)?;
        }
    }
    let mut v = messages::read(&c.paths.home, &q)?;
    if v.is_null() {
        return Err("未找到消息附件".into());
    }
    if matches!(op, "history" | "thread" | "searchMessages") {
        if let Some(rows) = v["items"].as_array_mut() {
            sessions::decorate(c, pid, rows)
        }
    }
    Ok(v)
}
fn field(v: &Value, n: usize, empty: bool) -> Reply {
    let s = v.as_str().ok_or("请核对输入内容")?.trim();
    if (!empty && s.is_empty())
        || s.encode_utf16().count() > n
        || s.chars()
            .any(|x| x.is_control() || matches!(x,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        return Err("请核对输入内容及长度".into());
    }
    Ok(json!(s))
}
fn agent<'a>(p: &'a Value, id: &Value) -> Option<&'a Value> {
    list(&p["agents"])
        .iter()
        .find(|a| a["sample"] != true && a["id"] == *id)
}
fn selected(p: &Value, ids: &Value) -> Reply {
    let mut items = vec![];
    for id in list(ids) {
        if !list(&p["spaces"]).iter().any(|s| s["id"] == *id) {
            return Err("参与空间已变化，请重新选择".into());
        }
        if !items.contains(id) {
            items.push(id.clone())
        }
    }
    if items.is_empty() {
        return Err("请至少选择一个空间".into());
    }
    Ok(json!(items))
}
fn persist(c: &mut Core, pid: &str, p: Value) -> Result<(), String> {
    let old = c.projects.insert(pid.to_string(), p).unwrap();
    if let Err(e) = c.save(pid) {
        c.projects.insert(pid.to_string(), old);
        return Err(e);
    }
    Ok(())
}
fn manage(c: &mut Core, pid: &str, op: &str, d: &Value) -> Reply {
    let mut p = c.projects[pid].clone();
    let mut result = json!({"ok":true});
    let mut refresh = vec![];
    let mut invalidate = false;
    let stale = "会话或空间已变化，请重新选择";
    match op {
        "seen" => {
            let space = name(&d["spaceId"]);
            if !list(&p["spaces"]).iter().any(|s| s["id"] == space) {
                return Err("空间不存在".into());
            }
            let advances:bool=c.db.query_row("SELECT EXISTS(SELECT 1 FROM messages WHERE project=? AND id=? AND json_extract(data,'$.spaceId')=? AND rowid>COALESCE((SELECT rowid FROM messages WHERE project=? AND id=?),0))",rusqlite::params![pid,name(&d["id"]),space,pid,name(&p["cursors"][space])],|r|r.get(0)).map_err(|_|"无法核对已读位置")?;
            if !advances {
                return Ok(json!({"advanced":false}));
            }
            p["cursors"][space] = d["id"].clone();
            result = json!({"advanced":true});
        }
        "renameLocalMember" => {
            let s = team::status(c, pid);
            if !p["credentials"].is_null()
                || p["demo"] == true
                || s["status"] != "local"
                || !name(&s["pendingHost"]).is_empty()
                || team::enrolling(c)
            {
                return Err("请先核对团队连接，再修改本机项目中的名字".into());
            }
            if d["expectedOwner"] != p["owner"] {
                return Err("名字已发生变化，请重新打开个人资料".into());
            }
            p["owner"] = field(&d["name"], 32, false)?;
        }
        "addAgent" => {
            let id = guid();
            let plugin = plugin_id(d);
            let host = match plugin {
                "codex" => "Codex",
                "claude" => "Claude Code",
                _ => "Other",
            };
            if !enabled(&p, plugin) || d.get("host").is_some_and(|s| s != host) {
                return Err("接入插件不可用，或与所选宿主不匹配".into());
            }
            if (!p["credentials"].is_null() || team::enrolling(c)) && list(&p["agents"]).len() >= 47
            {
                return Err("每位团队成员最多接入 47 个会话".into());
            }
            let mut a = json!({"id":id,"name":field(&d["name"],128,false)?,"role":field(&json!(name(&d["role"])),1024,true)?,"host":host,"spaceIds":selected(&p,&d["spaceIds"])?,"key":secret(),"paused":false});
            if d.get("pluginId").is_some() || host != "Other" {
                a["pluginId"] = json!(plugin)
            }
            p["agents"].as_array_mut().ok_or(stale)?.push(a);
            result = json!({"id":id})
        }
        "linkAgents" => {
            let space = list(&p["spaces"])
                .iter()
                .find(|s| s["id"] == d["spaceId"] && s["name"] == d["spaceName"])
                .ok_or(stale)?;
            let mut reconnect = vec![];
            if !(1..=12).contains(&list(&d["items"]).len()) {
                return Err(stale.into());
            }
            for item in list(&d["items"]) {
                let a = agent(&p, &item["id"]).ok_or(stale)?;
                if list(&a["spaceIds"]).contains(&space["id"])
                    || item["version"] != sessions::version(c, pid, a)
                    || refresh.contains(&item["id"])
                {
                    return Err(stale.into());
                }
                if a["autoLinked"] == true && a["paused"] != true {
                    reconnect.push(item["id"].clone())
                }
                refresh.push(item["id"].clone());
            }
            for a in p["agents"].as_array_mut().ok_or(stale)? {
                if refresh.contains(&a["id"]) {
                    a["spaceIds"]
                        .as_array_mut()
                        .ok_or(stale)?
                        .push(d["spaceId"].clone())
                }
            }
            result = json!({"reconnect":reconnect})
        }
        _ => {
            let mut a = agent(&p, &d["id"]).ok_or("未找到此设备的 Agent")?.clone();
            let idx = list(&p["agents"])
                .iter()
                .position(|b| b["id"] == a["id"])
                .ok_or(stale)?;
            if d.get("participationVersion")
                .is_some_and(|v| *v != sessions::version(c, pid, &a))
            {
                return Err(stale.into());
            }
            if op == "removeAgent" {
                if d["confirmName"] != a["name"] {
                    return Err("请先核对要移除的身份名称".into());
                }
                let mut former = list(&p["formerAgents"]).to_vec();
                let mut f = pick(&a, &["id", "name", "host", "role"]);
                merge(
                    &mut f,
                    json!({"owner":p["owner"],"online":false,"local":false,"spaceIds":[],"removed":true}),
                );
                former.push(f);
                p["formerAgents"] = json!(former);
                p["agents"].as_array_mut().ok_or(stale)?.remove(idx);
                invalidate = true;
            } else {
                if op == "setFocusSpace" {
                    if a["paused"] == true
                        || d["previous"] != a["focusSpaceId"]
                        || (!d["spaceId"].is_null()
                            && !list(&a["spaceIds"]).contains(&d["spaceId"]))
                    {
                        return Err(stale.into());
                    }
                    a["focusSpaceId"] = d["spaceId"].clone();
                    result = json!({"focusSpaceId":d["spaceId"]});
                } else {
                    if d.get("name").is_some() {
                        a["name"] = field(&d["name"], 128, false)?;
                    }
                    if d.get("role").is_some() {
                        a["role"] = field(&d["role"], 1024, true)?;
                    }
                    if d.get("spaceIds").is_some() {
                        a["spaceIds"] = selected(&p, &d["spaceIds"])?;
                    }
                    if d["paused"].is_boolean() {
                        a["paused"] = d["paused"].clone()
                    }
                    if d["rotate"] == true {
                        a["key"] = json!(secret());
                        a["generation"] = json!(guid());
                        invalidate = true;
                        for key in [
                            "boundThread",
                            "claudeFingerprint",
                            "nativeFingerprint",
                            "autoLinked",
                        ] {
                            a.as_object_mut().unwrap().remove(key);
                        }
                    }
                    if !list(&a["spaceIds"]).contains(&a["focusSpaceId"]) {
                        a.as_object_mut().unwrap().remove("focusSpaceId");
                    }
                }
                p["agents"][idx] = a;
            }
            refresh.push(d["id"].clone());
        }
    }
    persist(c, pid, p)?;
    for id in refresh {
        if invalidate {
            sessions::invalidate(c, pid, name(&id))
        } else {
            sessions::update(c, pid, name(&id))
        }
    }
    Ok(result)
}
pub fn action(c: &mut Core, op: &str, d: &Value) -> Reply {
    if matches!(op, "createProject" | "joinProject" | "projectResult") {
        let method = if op == "projectResult" {
            name(&d["operation"])
        } else {
            op
        };
        let receipt = registration(method, d)?;
        if let Some(v) = &receipt {
            if let Some(p) = c
                .projects
                .values()
                .find(|p| p["registration"]["key"] == v["key"])
            {
                if p["registration"]["input"] != v["input"] {
                    return Err("项目请求内容已变化，请重新核对".into());
                }
                return Ok(json!({"id":p["id"],"replayed":true}));
            }
        }
        if let Some(answer) = team::registration_pending(c, receipt.as_ref()) {
            return answer;
        }
        if op == "projectResult" {
            return Ok(json!({"id":null}));
        }
        if op == "createProject" {
            let mut spec =
                json!({"name":field(&d["name"],128,false)?,"owner":field(&d["owner"],128,false)?});
            if let Some(v) = receipt {
                spec["receipt"] = v
            }
            let project = store::create(&c.paths.home, &spec)?;
            if project["replayed"] == true {
                return Ok(project);
            }
            let id = name(&project["id"]).to_owned();
            c.projects.insert(id.clone(), project);
            c.activate(&id);
            return Ok(json!({"id":id}));
        }
    }
    if op == "state" {
        return state(
            c,
            d["projectId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(&c.current),
        );
    }
    if matches!(op, "appearance" | "pinSpace") {
        let mut q = d.clone();
        q["kind"] = json!(op);
        let v = store::preferences(&c.paths.home, &q)?;
        c.notify();
        return Ok(v);
    }
    let pid = name(&d["projectId"]);
    if op == "selectProject" && c.projects.contains_key(pid) {
        c.activate(pid);
        return Ok(json!({"ok":true}));
    }
    if let Some(r) = team::action(c, op, d) {
        return r;
    }
    if c.projects
        .get(pid)
        .is_some_and(|p| p["connectionReplaced"] == true)
    {
        return Err("此身份已在其他客户端连接，请在项目设置中切回".into());
    }
    if c.revoked(pid) {
        return Err("该项目的团队访问权限已撤销".into());
    }
    if d.get("expectedTeam")
        .is_some_and(|t| *t == c.projects[pid]["credentials"].is_null())
    {
        return Err("项目共享范围已变化，请重新核对".into());
    }
    if let Some(r) = sessions::action(c, op, d) {
        return r;
    }
    let p = &c.projects[pid];
    let human = &p["humanId"];
    match op {
        "overview" => overview::run(&c.paths.home, p),
        "collaboration" => activity::collaboration(c, pid, d),
        "send" => c.route(pid, "send", json!({"actor":human,"message":d})),
        "decide" => c.route(
            pid,
            "decide",
            json!({"actor":human,"id":d["id"],"approved":d["approved"],"body":d["body"]}),
        ),
        "acceptQuestion" => c.route(pid, "accept", json!({"actor":human,"id":d["id"]})),
        "discardAnswerDraft" => {
            let id = name(&d["id"]);
            if c.message(pid, id)?["ownerHelp"] != *human
                || c.db
                    .execute(
                        "DELETE FROM answer_drafts WHERE project=? AND id=?",
                        [pid, id],
                    )
                    .ok()
                    != Some(1)
            {
                return Err("草稿已变化，请刷新后核对".into());
            }
            c.notify();
            Ok(json!({"ok":true}))
        }
        "readAttachment" | "history" | "thread" | "searchMessages" | "inboxAnswerMatches"
        | "activity" | "exchanges" => read(c, pid, op, d),
        "retryDelivery" | "cancelDelivery" | "replyAudience" | "deliveryDetails" => {
            team::delivery::action(c, pid, op, d)
        }
        "addAgent" | "setAgent" | "removeAgent" | "setFocusSpace" | "linkAgents" | "seen"
        | "renameLocalMember" => manage(c, pid, op, d),
        "addPlugin" | "installDriver" | "setPlugin" | "removePlugin" | "openPluginSession" => {
            plugins(c, pid, op, d)
        }
        "launchAgent" => launch(c, pid, d),
        "handoffKnowledge" | "publishedLinks" | "linkPublished" | "gitReferences"
        | "gitActivity" | "gitChanges" | "gitDiff" | "gitReapply" | "gitConfigure" | "gitList"
        | "gitSync" | "gitRead" | "questionSource" | "propose" | "review" | "approve"
        | "reject" => {
            // Network and repository commands must not stall relay heartbeats or inbox waits.
            let mut out = if let Some(job) = c.jobs.get(&c.request_id) {
                match job.try_recv() {
                    Ok(v) => v?,
                    Err(std::sync::mpsc::TryRecvError::Empty) => return Err("@wait".into()),
                    Err(_) => return Err("项目资料任务意外终止".into()),
                }
            } else {
                if c.jobs.len() >= 12 {
                    return Err("有多项资料操作正在进行，请稍后再试".into());
                }
                let home = c.paths.home.clone();
                let p = p.clone();
                let data = d.clone();
                let method = op.to_owned();
                let (tx, rx) = std::sync::mpsc::channel();
                std::thread::Builder::new()
                    .name("kude-knowledge".to_owned())
                    .spawn(move || {
                        let _ = tx.send(knowledge::call(&home, &p, &method, &data));
                    })
                    .map_err(|_| "无法启动项目资料任务")?;
                c.jobs.insert(c.request_id, rx);
                return Err("@wait".into());
            };
            c.jobs.remove(&c.request_id);
            if op == "linkPublished" {
                out["_request"] = d["_request"].clone();
                return team::set_refs(c, pid, &out);
            }
            if matches!(
                op,
                "gitConfigure" | "gitSync" | "propose" | "approve" | "reject"
            ) {
                c.notify()
            }
            Ok(out)
        }
        _ => Err("不支持的项目操作".into()),
    }
}
const BUILTINS: [&str; 6] = ["codex", "claude", "deepseek", "pi", "hermes", "config"];
pub(crate) fn plugin_id(a: &Value) -> &str {
    a["pluginId"].as_str().unwrap_or(match name(&a["host"]) {
        "Codex" => "codex",
        "Claude Code" => "claude",
        _ => "config",
    })
}
fn known(p: &Value, id: &str) -> bool {
    BUILTINS.contains(&id)
        || list(&p["localPlugins"]).iter().any(|r| r["id"] == id)
        || list(&p["driverPlugins"])
            .iter()
            .any(|r| r["manifest"]["id"] == id)
}
pub(crate) fn enabled(p: &Value, id: &str) -> bool {
    known(p, id) && !list(&p["disabledPlugins"]).iter().any(|v| v == id)
}
fn reusable<'a>(c: &'a Core, pid: &str) -> BTreeMap<String, &'a Value> {
    let mut rows = BTreeMap::new();
    if !c.revoked(pid) {
        for (id, p) in &c.projects {
            if id == pid || p["demo"] == true || c.revoked(id) {
                continue;
            }
            for row in list(&p["driverPlugins"]) {
                if !known(&c.projects[pid], name(&row["manifest"]["id"])) {
                    rows.insert(hash(row.to_string().as_bytes()), row);
                }
            }
        }
    }
    rows
}
fn validate(mut m: Value, driver: bool) -> Reply {
    let invalid = "请检查插件声明、标识和 SDK 版本";
    let id = name(&m["id"]).to_owned();
    if m["schemaVersion"] != 1
        || !(2..=40).contains(&id.len())
        || !id.as_bytes()[0].is_ascii_lowercase()
        || !id
            .bytes()
            .all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || x == b'-')
        || BUILTINS.contains(&id.as_str())
        || id == "constructor"
        || m.as_object().ok_or(invalid)?.keys().any(|k| {
            !matches!(
                k.as_str(),
                "id" | "schemaVersion" | "label" | "hint" | "format"
            ) && (!driver
                || !matches!(
                    k.as_str(),
                    "shell" | "sessionEnv" | "version" | "transport" | "openSession"
                ))
        })
    {
        return Err(invalid.into());
    }
    m["label"] = field(&m["label"], 48, false)?;
    if m.get("hint").is_some() {
        m["hint"] = field(&m["hint"], 200, false)?
    }
    if driver && m.get("format").is_none() {
        m["format"] = json!("config")
    }
    if !matches!(name(&m["format"]), "config" | "hermes" | "deepseek") {
        return Err(invalid.into());
    }
    if driver {
        let version = name(&m["version"]);
        let (base, tag) = version.split_once('-').unwrap_or((version, ""));
        let parts: Vec<_> = base.split('.').collect();
        if version.len() > 32
            || parts.len() != 3
            || parts
                .iter()
                .any(|s| s.is_empty() || !s.bytes().all(|v| v.is_ascii_digit()))
            || version.len() > base.len() && tag.is_empty()
            || !tag
                .bytes()
                .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || b".-".contains(&v))
            || !matches!(name(&m["shell"]), "bash" | "powershell" | "tools")
            || m.get("openSession").is_some_and(|v| !v.is_boolean())
        {
            return Err(invalid.into());
        }
        let default = format!("{}_SESSION_ID", id.to_ascii_uppercase().replace('-', "_"));
        if m["shell"] == "tools" && m.get("sessionEnv").is_none() {
            m["sessionEnv"] = json!(default)
        }
        let env = name(&m["sessionEnv"]);
        if !(4..=63).contains(&env.len())
            || !env.as_bytes()[0].is_ascii_uppercase()
            || !env.ends_with("_ID")
            || !env
                .bytes()
                .all(|v| v.is_ascii_uppercase() || v.is_ascii_digit() || v == b'_')
            || m.get("transport").is_some()
                && (m["transport"] != "registered"
                    || m["shell"] != "tools"
                    || m["openSession"] == true
                    || env != default)
        {
            return Err(invalid.into());
        }
        if m["openSession"] != true {
            m.as_object_mut().unwrap().remove("openSession");
        }
    }
    Ok(m)
}
fn check_catalog(p: &Value, m: &Value, driver: bool) -> Result<(), String> {
    let label = name(&m["label"]).to_lowercase();
    if list(
        &p[if driver {
            "driverPlugins"
        } else {
            "localPlugins"
        }],
    )
    .len()
        >= 32
        || known(p, name(&m["id"]))
        || [
            "codex",
            "claude",
            "claude code",
            "deepseek harness",
            "pi",
            "hermes",
            "json",
            "其他 mcp",
        ]
        .contains(&label.as_str())
        || list(&p["localPlugins"])
            .iter()
            .chain(list(&p["driverPlugins"]).iter().map(|v| &v["manifest"]))
            .any(|v| name(&v["label"]).to_lowercase() == label)
    {
        return Err("插件已存在或已达 32 个上限".into());
    }
    Ok(())
}
fn bounded(path: &std::path::Path, max: u64) -> Result<Vec<u8>, String> {
    use std::{io::Read, os::windows::fs::MetadataExt};
    let err = "文件为空、过大或为链接";
    let meta = fs::symlink_metadata(path).map_err(|_| "无法读取插件文件")?;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 || meta.len() > max || meta.len() == 0
    {
        return Err(err.into());
    }
    let mut bytes = vec![];
    fs::File::open(path)
        .and_then(|f| f.take(max + 1).read_to_end(&mut bytes))
        .map_err(|_| err)?;
    if bytes.is_empty() || bytes.len() as u64 > max {
        return Err(err.into());
    }
    Ok(bytes)
}
fn dialog(c: &Core, method: &str, d: &Value) -> Reply {
    native::handle(c.app.as_ref().ok_or("请在桌面端确认")?, method, d)
}
fn install(c: &mut Core, pid: &str, mut p: Value, d: &Value) -> Reply {
    let dir = c.paths.home.join("drivers");
    let bad = "本机驱动已变化，请重新选择";
    let (path, m, reuse) = if let Some(key) = d["reuseKey"].as_str() {
        if c.current != pid {
            return Err(bad.into());
        }
        let r = reusable(c, pid).get(key).copied().ok_or(bad)?;
        let sha = name(&r["sha256"]);
        if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(bad.into());
        }
        (
            dir.join(format!("{sha}.mjs")),
            r["manifest"].clone(),
            Some(sha.to_string()),
        )
    } else {
        let v = dialog(c, "chooseDriver", &Value::Null)?;
        let Some(path) = v.as_str().map(PathBuf::from) else {
            return Ok(json!({"cancelled":true}));
        };
        if path.file_name() != Some(std::ffi::OsStr::new("plugin.json")) {
            return Err("请选择插件的 plugin.json".into());
        }
        let m = serde_json::from_slice(&bounded(&path, 16384)?).map_err(|_| "插件清单无效")?;
        (path, m, None)
    };
    let m = validate(m, true)?;
    check_catalog(&p, &m, true)?;
    let registered = m["transport"] == "registered";
    let bytes = if registered {
        m.to_string().into_bytes()
    } else if reuse.is_some() {
        bounded(&path, 1048576)?
    } else {
        bounded(&path.with_file_name("driver.mjs"), 1048576)?
    };
    let sha = if registered && reuse.as_deref() != Some(&hash(&bytes)) {
        sessions::registered_digest(&m)
    } else {
        hash(&bytes)
    };
    if reuse.as_ref().is_some_and(|v| v != &sha) {
        return Err(bad.into());
    }
    let record = json!({"manifest":m,"sha256":sha});
    for other in c.projects.values() {
        if list(&other["driverPlugins"])
            .iter()
            .any(|r| r["manifest"]["id"] == m["id"] && r != &record)
        {
            return Err("其他项目正在使用该驱动的不同版本".into());
        }
    }
    let mut details = pick(&m, &["label", "transport", "version"]);
    merge(
        &mut details,
        json!({"projectName":p["name"],"sha256":sha,"path":if registered&&reuse.is_some(){format!("Kude · {}",name(&m["id"]))}else{path.display().to_string()}}),
    );
    if dialog(c, "confirmDriver", &details)? != true {
        return Ok(json!({"cancelled":true}));
    }
    if !registered && reuse.is_none() {
        use std::{io::Write, os::windows::fs::MetadataExt};
        let err = "无法保存本机驱动";
        fs::create_dir_all(&dir).map_err(|_| err)?;
        if fs::symlink_metadata(&dir)
            .map_err(|_| err)?
            .file_attributes()
            & 0x400
            != 0
        {
            return Err(err.into());
        }
        let file = dir.join(format!("{sha}.mjs"));
        if file.exists() {
            if bounded(&file, 1048576)? != bytes {
                return Err(bad.into());
            }
        } else {
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(file)
                .and_then(|mut f| f.write_all(&bytes))
                .map_err(|_| err)?
        }
    }
    let mut rows = list(&p["driverPlugins"]).to_vec();
    rows.push(record);
    p["driverPlugins"] = json!(rows);
    persist(c, pid, p)?;
    Ok(pick(&m, &["id", "label"]))
}
fn plugins(c: &mut Core, pid: &str, op: &str, d: &Value) -> Reply {
    let mut p = c.projects[pid].clone();
    let id = name(&d["pluginId"]);
    if op == "installDriver" {
        return install(c, pid, p, d);
    }
    if op == "openPluginSession" {
        let r = list(&p["driverPlugins"])
            .iter()
            .find(|r| {
                r["manifest"]["id"] == id && r["manifest"]["openSession"] == true && enabled(&p, id)
            })
            .ok_or("此插件不能新建会话")?;
        if dialog(c, "confirmOpen", &r["manifest"])? != true {
            return Ok(json!({"cancelled":true}));
        }
        c.driver(pid, id, "openSession", &json!({}))?;
        return Ok(json!({"opened":true}));
    }
    let mut removed = None;
    if op == "addPlugin" {
        let m = validate(d["manifest"].clone(), false)?;
        check_catalog(&p, &m, false)?;
        let mut rows = list(&p["localPlugins"]).to_vec();
        rows.push(m);
        p["localPlugins"] = json!(rows);
    } else {
        let remove = op == "removePlugin";
        if id == "config"
            || !known(&p, id)
            || remove && BUILTINS.contains(&id)
            || !remove && !d["enabled"].is_boolean()
        {
            return Err("该插件不可修改".into());
        }
        if (remove || d["enabled"] != true)
            && list(&p["agents"])
                .iter()
                .any(|a| a["sample"] != true && plugin_id(a) == id)
        {
            return Err("此插件仍有关联的本机会话，请先核对身份".into());
        }
        let mut disabled = list(&p["disabledPlugins"]).to_vec();
        disabled.retain(|v| v != id);
        if remove {
            if let Some(rows) = p["localPlugins"].as_array_mut() {
                rows.retain(|r| r["id"] != id)
            }
            if let Some(rows) = p["driverPlugins"].as_array_mut() {
                if let Some(idx) = rows.iter().position(|r| r["manifest"]["id"] == id) {
                    removed = Some(rows.remove(idx))
                }
            }
        } else if d["enabled"] != true {
            disabled.push(json!(id))
        }
        p["disabledPlugins"] = json!(disabled);
    }
    persist(c, pid, p)?;
    if let Some(r) = removed {
        c.drivers.remove(&r)
    }
    Ok(json!({"ok":true}))
}
pub fn open_desktop(c: &mut Core, d: &Value) -> Reply {
    let pid = name(&d["projectId"]);
    if c.revoked(pid)
        || !enabled(&c.projects[pid], name(&d["pluginId"]))
        || dialog(c, "openProtocol", d)? != true
    {
        return Err("原应用不可用".into());
    }
    Ok(json!({"opened":true}))
}
fn launch(c: &Core, pid: &str, d: &Value) -> Reply {
    use std::{os::windows::process::CommandExt, process::Command};
    let p = &c.projects[pid];
    let a = agent(p, &d["id"]).ok_or("未找到会话")?;
    let id = plugin_id(a);
    let resume = d["resume"] == true;
    if let Some(v) = d.get("expectedSession") {
        if ["name", "role", "host"].iter().any(|&k| v[k] != a[k])
            || a["spaceIds"] != json!([v["spaceId"]])
        {
            return Err("请重新核对会话的身份和空间".into());
        }
    }
    if !enabled(p, id)
        || a["paused"] == true
        || list(&a["spaceIds"]).is_empty()
        || sessions::busy(c, pid, name(&a["id"]))
        || !a["nativeFingerprint"].is_null()
        || !a["claudeFingerprint"].is_null()
        || !a["boundThread"].is_null() && !resume
    {
        return Err("身份已连接、已暂停或已有绑定，请重新核对".into());
    }
    let descriptor: Value = serde_json::from_str(match id {
        "codex" => include_str!("../../plugins/kude/codex/desktop.json"),
        "claude" => include_str!("../../plugins/kude/claude/desktop.json"),
        _ => return Err("请使用 MCP 配置接入".into()),
    })
    .map_err(|_| "无终端支持")?;
    let t = &descriptor["terminal"];
    let program = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|s| s.is_absolute())
        .find_map(|dir| {
            list(&t["programs"])
                .iter()
                .map(|n| dir.join(name(n)))
                .find(|s| s.is_file())
        })
        .ok_or("未在 PATH 找到目标终端程序")?;
    let directory = dialog(c, "chooseDirectory", d)?;
    let Some(cwd) = directory.as_str() else {
        return Ok(json!({"started":false}));
    };
    if dialog(
        c,
        "confirmLaunch",
        &json!({"host":a["host"],"name":a["name"],"projectName":p["name"],"directory":cwd,"program":program}),
    )? != true
    {
        return Ok(json!({"started":false}));
    }
    let b = sessions::binding(c, pid, a)?;
    let mut args = list(&b[name(&t["args"])]).to_vec();
    if resume {
        if t["resumeFirst"] == true {
            args.insert(0, t["resume"].clone())
        } else {
            args.push(t["resume"].clone())
        }
    }
    let shell = PathBuf::from(std::env::var_os("SystemRoot").ok_or("找不到终端")?)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    Command::new(shell).current_dir(cwd).creation_flags(0x10).env("KUDE_INTERACTIVE",json!({"program":program,"args":args}).to_string())
 .args(["-NoProfile","-NoLogo","-NoExit","-Command","$s=ConvertFrom-Json -InputObject $env:KUDE_INTERACTIVE; $env:KUDE_INTERACTIVE=$null; $options=[string[]]$s.args; $target=[string]$s.program; & $target @options"]).spawn().map_err(|_|"无法打开交互终端")?;
    Ok(json!({"started":true}))
}
