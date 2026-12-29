//! An MCP notice is bound to one lease and one sender. Authorize before
//! dispatch, then recheck membership and delivery when the host fetches it.
use super::*;
const TTL: u64 = 600000;
pub(super) const ASK: &str = r#"(json_extract(m.data,'$.kind')='ask'
 AND json_extract(m.data,'$.ownerHelp') IS NULL
 AND (json_extract(m.data,'$.acceptedBy') IS NULL OR json_extract(m.data,'$.acceptedBy')=json_extract(m.data,'$.to'))
 AND NOT EXISTS(SELECT 1 FROM messages r INDEXED BY message_thread
  JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id AND rd.target=json_extract(m.data,'$.from')
  WHERE r.project=m.project AND json_extract(r.data,'$.parentId')=+m.id
   AND json_extract(r.data,'$.kind')='reply' AND json_extract(r.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
   AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'))"#;
const ARRIVALS: &str = r#"SELECT m.id FROM messages m JOIN deliveries d ON d.project=m.project AND d.id=m.id AND d.target=?1
 WHERE m.project=?2 AND m.rowid>?3 AND d.state='delivered' AND json_extract(m.data,'$.spaceId')=?4
 AND json_extract(m.data,'$.from')=?5 AND json_extract(m.data,'$.to')=?1
 AND (json_extract(m.data,'$.kind')='reply' OR @ask)
 AND json_extract(m.data,'$.status') IS NOT 'cancelled'
 AND (?6=0 OR json_extract(m.data,'$.kind')='ask' OR EXISTS(
   SELECT 1 FROM messages q JOIN deliveries qd ON qd.project=q.project AND qd.id=q.id AND qd.target=?5
   WHERE q.project=m.project AND q.id=json_extract(m.data,'$.parentId')
    AND qd.state!='cancelled' AND json_extract(q.data,'$.kind')='ask' AND json_extract(q.data,'$.from')=?1
    AND json_extract(q.data,'$.to')=?5 AND json_extract(q.data,'$.spaceId')=?4
    AND json_extract(q.data,'$.status') IS NOT 'cancelled'
    AND m.rowid=(SELECT r.rowid FROM messages r INDEXED BY message_thread
      JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id AND rd.target=?1
      WHERE r.project=q.project AND json_extract(r.data,'$.parentId')=+q.id
       AND json_extract(r.data,'$.kind')='reply' AND json_extract(r.data,'$.spaceId')=?4
       AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled' ORDER BY r.rowid LIMIT 1)
 )) ORDER BY m.rowid LIMIT 20"#;
pub(super) fn delivery(c: &Core, pid: &str, mid: &Value, target: &Value) -> String {
    c.db.query_row(
        "SELECT state FROM deliveries WHERE project=? AND id=? AND target=?",
        params![pid, mid.as_str(), target.as_str()],
        |r| r.get(0),
    )
    .unwrap_or_default()
}
fn member(a: &Value) -> &str {
    if a["local"] == true {
        "local"
    } else {
        name(&a["memberId"])
    }
}
fn valid_owner(c: &Core, pid: &str, d: &Value, sender: &Value, roster: &[Value]) -> bool {
    let Some(owner) = roster
        .iter()
        .find(|v| v["id"] == d["replyOwnerId"] && active(v, &d["spaceId"]) && v["host"] == "Human")
    else {
        return false;
    };
    if sender["host"] == "Human" {
        return false;
    }
    if sender["local"] == true {
        return owner["local"] == true && owner["id"] == c.projects[pid]["humanId"];
    }
    let binding=c.db.query_row("SELECT json_extract(binding,'$.memberId') FROM delivery_meta WHERE project=? AND id=? AND target=?",params![pid,d["questionId"].as_str(),sender["id"].as_str()],|r|r.get::<_,String>(0)).unwrap_or_default();
    owner["local"] != true
        && !binding.is_empty()
        && owner["memberId"] == sender["memberId"]
        && sender["memberId"] == binding
}
fn waiting(c: &Core, pid: &str, id: &str, n: &Value) -> bool {
    let q = full(c, pid, &n["questionId"]);
    if q.is_null()
        || q["status"] == "cancelled"
        || delivery(c, pid, &q["id"], &n["senderId"]) == "cancelled"
    {
        return false;
    }
    q["answerId"].is_null()
        || ((q["answeredBy"] == n["senderId"]
            || (!n["replyOwnerId"].is_null() && q["answeredBy"] == n["replyOwnerId"]))
            && delivery(c, pid, &q["answerId"], &json!(id)) == "delivered")
}
fn finish(c: &mut Core, n: &mut Value, state: &str, why: Option<&str>) {
    merge(
        n,
        json!({"state":state,"stopReason":why,"token":null,"batch":null,"noticeId":null}),
    );
    c.notify()
}
fn answerable(c: &Core, pid: &str, id: &str, n: &Value) -> bool {
    let q = full(c, pid, &n["incomingId"]);
    q["kind"] == "ask"
        && q["from"] == n["senderId"]
        && q["to"] == id
        && q["spaceId"] == n["spaceId"]
        && q["acceptedBy"].is_null()
        && q["ownerHelp"].is_null()
        && q["status"] != "cancelled"
        && q["answerId"].is_null()
        && delivery(c, pid, &q["id"], &q["to"]) == "delivered"
}
fn current(c: &mut Core, pid: &str, id: &str, n: &mut Value) -> bool {
    if !answerable(c, pid, id, n) {
        finish(c, n, "stopped", Some("handled"));
        return false;
    }
    if grants::tip(c, pid, &n["incomingId"], &n["spaceId"]) != n["incomingId"] {
        finish(c, n, "stopped", Some("updated"));
        return false;
    }
    true
}
pub(super) fn reconcile(c: &mut Core, pid: &str, id: &str, n: &mut Value) {
    let time = now();
    let armed = n["state"] == "armed";
    if !armed && n["batch"].is_null() {
        return;
    }
    let roster = c.roster(pid);
    let valid = actor(c, pid, id).is_some_and(|a| active(a, &n["spaceId"]))
        && roster.iter().any(|p| {
            p["id"] == n["senderId"]
                && active(p, &n["spaceId"])
                && member(p) == n["member"]
                && (n["replyOwnerId"].is_null() || valid_owner(c, pid, n, p, &roster))
        })
        && check_space(c, pid, &n["spaceId"]).is_ok();
    if !valid || (armed && n["questionId"].is_string() && !waiting(c, pid, id, n)) {
        finish(c, n, "stopped", Some("access"));
        return;
    }
    let expired = time >= n["expiresAt"].as_u64().unwrap_or(0);
    if n["answerOnce"] == true {
        if expired {
            finish(c, n, "expired", None);
            return;
        }
        if n["incomingId"].is_string() && !current(c, pid, id, n) {
            return;
        }
    }
    let elapsed = time.saturating_sub(n["lastAt"].as_u64().unwrap_or(0));
    if n["state"] == "sending" && elapsed >= 15000 {
        finish(c, n, "failed", None);
        return;
    }
    if armed && expired {
        n["state"] = json!("expired");
        n["token"] = Value::Null;
        c.notify()
    }
    if n["batch"].is_array() && elapsed >= TTL {
        if n["state"] == "armed" && n["fetchedAt"].is_null() && n["checkedEmpty"] != true {
            finish(c, n, "stopped", Some("unfetched"));
            return;
        }
        n["batch"] = Value::Null;
        n["noticeId"] = Value::Null;
        c.notify()
    }
}
pub(super) fn view(n: &Value) -> Value {
    if n.is_null() {
        return Value::Null;
    }
    let mut v = select(
        n,
        &[
            "mode",
            "transport",
            "threadHint",
            "session",
            "state",
            "questionId",
            "replyOwnerId",
            "supportsWindow",
            "supportsAnswer",
            "answerOnce",
            "incomingId",
            "grantId",
            "window",
            "used",
            "stopReason",
            "spaceId",
            "senderId",
            "expiresAt",
            "lastAt",
            "fetchedAt",
            "checkedEmpty",
            "fetchedCount",
        ],
    );
    v["armed"] = json!(matches!(name(&n["state"]), "armed" | "answering"));
    v["nextAt"] = if n["state"] == "armed" {
        n["nextAt"].clone()
    } else {
        Value::Null
    };
    v
}
pub(super) fn stop_many(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let mut selected = HashSet::new();
    let error = "提醒范围已变更，请重新核对";
    require(
        !array(&d["items"]).is_empty() && array(&d["items"]).len() <= c.sessions.rows.len(),
        error,
    )?;
    for item in array(&d["items"]) {
        let id = name(&item["id"]);
        let k = key(pid, id);
        let mut n = c
            .sessions
            .rows
            .get(&k)
            .filter(|r| r.valid(c, pid, id))
            .ok_or(error)?
            .notice
            .clone();
        reconcile(c, pid, id, &mut n);
        require(
            selected.insert(k)
                && n["grantId"].is_string()
                && n["grantId"] == item["grantId"]
                && n["session"] == item["session"]
                && matches!(name(&n["state"]), "armed" | "sending" | "answering"),
            error,
        )?;
    }
    let count = selected.len();
    for k in selected {
        let mut n = c.sessions.rows[&k].notice.clone();
        finish(c, &mut n, "stopped", Some("manual"));
        c.sessions.rows.get_mut(&k).unwrap().notice = n
    }
    Ok(json!({"stopped":count}))
}
pub(super) fn control(
    c: &mut Core,
    pid: &str,
    a: &Value,
    n: &mut Value,
    d: &Value,
    arm: bool,
) -> Reply {
    require(
        n["session"].is_string() && n["session"] == d["session"],
        "连接已变更，请重新打开收信方式",
    )?;
    let id = name(&a["id"]);
    reconcile(c, pid, id, n);
    require(
        n["state"] != "sending" || (!arm && (!n["window"].is_null() || n["answerOnce"] == true)),
        "提醒正在提交，请稍后核对结果",
    )?;
    if !arm {
        require(d.get("grantId").is_none_or(|v| *v == n["grantId"]), STALE)?;
        if n["state"] == "armed" || n["state"] == "sending" || n["batch"].is_array() {
            finish(c, n, "stopped", Some("manual"))
        }
        return Ok(view(n));
    }
    require(
        n["transport"].is_null() || n["watcher"].is_number(),
        "请在原会话重新开始监听",
    )?;
    require(
        !matches!(name(&n["state"]), "armed" | "answering"),
        "已在等候下一条消息，请先停止旧提醒",
    )?;
    let window = &d["window"];
    if !window.is_null() {
        require(
            n["supportsWindow"] == true && d["questionId"].is_null(),
            "请重新接入新版桥接后使用限时多次提醒",
        )?;
        require(
            window.as_object().is_some_and(|o| o.len() == 3)
                && matches!(window["minutes"].as_u64(), Some(30 | 120 | 480))
                && matches!(window["limit"].as_u64(), Some(2 | 3 | 5 | 10))
                && matches!(window["gapMinutes"].as_u64(), Some(1 | 5 | 15)),
            "请重新选择提醒时长、次数和间隔",
        )?;
    }
    check_space(c, pid, &d["spaceId"])?;
    require(active(a, &d["spaceId"]), "当前会话不在此空间或已暂停")?;
    let roster = c.roster(pid);
    let sender = roster
        .iter()
        .find(|p| {
            p["id"] == d["senderId"]
                && p["id"] != id
                && active(p, &d["spaceId"])
                && !member(p).is_empty()
        })
        .ok_or("请选择该空间内的另一位有效发件人")?;
    require(
        d.get("answerOnce").is_none_or(Value::is_boolean),
        "请核对答复权限",
    )?;
    if d["answerOnce"] == true {
        require(
            n["supportsAnswer"] == true
                && window.is_null()
                && d["questionId"].is_null()
                && sender["host"] != "Human",
            "仅可单独授权答复另一会话的下一个问题",
        )?
    }
    if !d["questionId"].is_null() {
        field(&d["questionId"], 100)?;
        let q = full(c, pid, &d["questionId"]);
        require(
            q["kind"] == "ask"
                && q["from"] == id
                && q["to"] == sender["id"]
                && q["spaceId"] == d["spaceId"]
                && q["status"] != "cancelled"
                && q["answerId"].is_null()
                && matches!(
                    delivery(c, pid, &q["id"], &sender["id"]).as_str(),
                    "queued" | "delivered" | "read"
                ),
            "该问题已答复、已取消或不属于当前会话",
        )?
    }
    if !d["replyOwnerId"].is_null() {
        require(
            (n["supportsWindow"] == true || n["transport"].is_string())
                && d["questionId"].is_string()
                && valid_owner(c, pid, d, sender, &roster),
            "仅可为原问题选择收件会话对应的负责人，请重新核对身份",
        )?
    }
    let expires = (now() + window["minutes"].as_u64().unwrap_or(10) * 60000)
        .min(n["until"].as_u64().unwrap_or(u64::MAX));
    merge(
        n,
        json!({"batch":null,"noticeId":null,"replyOwnerId":d["replyOwnerId"],"window":window,"answerOnce":d["answerOnce"]==true,"incomingId":null,"grantId":guid(),"used":0,"nextAt":null,"stopReason":null,"state":"armed","questionId":d["questionId"],"spaceId":d["spaceId"],"senderId":sender["id"],"member":member(sender),"expiresAt":expires,"after":cutoff(c,pid)?,"token":guid(),"lastAt":null,"checkedEmpty":false,"fetchedAt":null,"fetchedCount":0}),
    );
    Ok(view(n))
}
fn matches(c: &mut Core, pid: &str, id: &str, n: &mut Value) -> Reply {
    if n["questionId"].is_string() {
        let q = full(c, pid, &n["questionId"]);
        return Ok(if q["answerId"].is_string() && waiting(c, pid, id, n) {
            json!([q["answerId"]])
        } else {
            json!([])
        });
    }
    if n["answerOnce"] == true {
        let first:Option<String>=c.db.query_row("SELECT id FROM messages WHERE project=? AND rowid>? AND json_extract(data,'$.spaceId')=? AND json_extract(data,'$.from')=? AND json_extract(data,'$.to')=? AND json_extract(data,'$.kind')='ask' ORDER BY rowid LIMIT 1",
            params![pid,n["after"].as_u64(),n["spaceId"].as_str(),n["senderId"].as_str(),id],|r|r.get(0)).optional().map_err(|_|DB)?;
        let Some(first) = first else {
            return Ok(json!([]));
        };
        n["incomingId"] = json!(first);
        return Ok(if current(c, pid, id, n) {
            json!([first])
        } else {
            json!([])
        });
    }
    let mut stmt =
        c.db.prepare_cached(&ARRIVALS.replace("@ask", ASK))
            .map_err(|_| DB)?;
    let ids = stmt
        .query_map(
            params![
                id,
                pid,
                n["after"].as_u64(),
                n["spaceId"].as_str(),
                n["senderId"].as_str(),
                n["window"].is_object()
            ],
            |r| r.get::<_, String>(0),
        )
        .map_err(|_| DB)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| DB)?;
    Ok(json!(ids))
}
fn ready(n: &Value) -> bool {
    n["state"] == "armed"
        && (n["lastAt"].is_null()
            || ((!n["fetchedAt"].is_null() || n["checkedEmpty"] == true)
                && now() >= n["nextAt"].as_u64().unwrap_or(u64::MAX)))
}
fn watch(
    c: &mut Core,
    pid: &str,
    a: &Value,
    n: &mut Value,
    p: &Value,
    transport: Option<(&str, u64)>,
) -> Reply {
    let id = name(&a["id"]);
    let policy = crate::catalog::manual(name(&a["host"])).ok_or("当前身份不支持此提醒方式")?;
    let channel = policy["mcpNotice"]["channel"].is_string();
    require(
        policy["noticeMode"].is_string()
            && p["mode"] == policy["noticeMode"]
            && (channel || (policy["identity"] == "thread" && hex(&p["threadHint"], 8))),
        "当前身份不支持此提醒方式",
    )?;
    if n.is_null() {
        *n = json!({"mode":p["mode"],"supportsWindow":p["supportsWindow"]==true,"supportsAnswer":p["supportsAnswer"]==true,
            "threadHint":if channel{Value::Null}else{p["threadHint"].clone()},"session":guid(),"state":"idle","spaceId":null,
            "senderId":null,"expiresAt":null,"lastAt":null,"answerOnce":false,"used":0,"checkedEmpty":false,"fetchedCount":0});
        if let Some((kind, until)) = transport {
            n["transport"] = json!(kind);
            n["until"] = json!(until)
        }
        c.notify()
    }
    require(
        n["mode"] == p["mode"]
            && n["supportsWindow"] == (p["supportsWindow"] == true)
            && n["supportsAnswer"] == (p["supportsAnswer"] == true)
            && (channel || n["threadHint"] == p["threadHint"])
            && (n["watcher"].is_null() || n["watcher"] == c.request_id),
        "收信连接冲突",
    )?;
    n["watcher"] = json!(c.request_id);
    reconcile(c, pid, id, n);
    let result = if ready(n) && !array(&matches(c, pid, id, n)?).is_empty() {
        json!({"ready":n["token"]})
    } else if transport.is_some()
        && (matches!(name(&n["state"]), "expired" | "failed" | "stopped")
            || now() >= n["until"].as_u64().unwrap_or_default())
    {
        json!({})
    } else if transport.is_none() && c.elapsed >= 17500 {
        json!({})
    } else {
        return Err(WAIT.into());
    };
    n["watcher"] = Value::Null;
    Ok(result)
}
fn dispatch(c: &mut Core, pid: &str, id: &str, n: &mut Value, token: &Value) -> Reply {
    reconcile(c, pid, id, n);
    if !token.is_string() || n["token"] != *token || !ready(n) {
        return Ok(json!({}));
    }
    let ids = matches(c, pid, id, n)?;
    if array(&ids).is_empty() {
        return Ok(json!({}));
    }
    let mut reply = json!({"deliver":true});
    if n["window"].is_object()
        || n["answerOnce"] == true
        || n["transport"].is_string()
        || n["replyOwnerId"].is_string()
    {
        reply["noticeId"] = json!(guid())
    }
    if n["answerOnce"] == true {
        reply["answerOnce"] = json!(true)
    }
    merge(
        n,
        json!({"batch":ids,"after":cutoff(c,pid)?,"used":n["used"].as_u64().unwrap_or_default()+1,"state":"sending","lastAt":now(),"checkedEmpty":false,"fetchedAt":null,"fetchedCount":0,"nextAt":null,"noticeId":reply["noticeId"]}),
    );
    c.notify();
    Ok(reply)
}
fn result(c: &mut Core, pid: &str, id: &str, n: &mut Value, token: &Value, ok: bool) -> Reply {
    reconcile(c, pid, id, n);
    if n["state"] != "sending" || !token.is_string() || *token != n["token"] {
        return Ok(json!({}));
    }
    if !ok {
        finish(c, n, "failed", None);
        return Ok(json!({}));
    }
    n["token"] = Value::Null;
    if n["answerOnce"] == true {
        n["state"] = json!("answering")
    } else if n["window"].is_null() || n["used"].as_u64() >= n["window"]["limit"].as_u64() {
        n["state"] = json!("sent")
    } else if now() >= n["expiresAt"].as_u64().unwrap_or_default() {
        n["state"] = json!("expired")
    } else {
        n["state"] = json!("armed");
        n["nextAt"] = json!(
            n["lastAt"].as_u64().unwrap_or_default()
                + n["window"]["gapMinutes"].as_u64().unwrap_or(1) * 60000
        );
        n["token"] = json!(guid())
    }
    c.notify();
    Ok(json!({}))
}
pub(super) fn inbox(c: &mut Core, pid: &str, id: &str, n: &mut Value, notice: &Value) -> Reply {
    reconcile(c, pid, id, n);
    if !n["batch"].is_array() || n["checkedEmpty"] == true || *notice != n["noticeId"] {
        return Ok(json!([]));
    }
    let mut handled = 0;
    let mut items = vec![];
    for mid in array(&n["batch"]) {
        if delivery(c, pid, mid, &json!(id)) != "delivered" {
            continue;
        }
        let mut m = msg(c, pid, mid);
        if m["to"] != id
            || (m["from"] != n["senderId"]
                && (n["replyOwnerId"].is_null() || m["from"] != n["replyOwnerId"]))
            || m["spaceId"] != n["spaceId"]
            || m["status"] == "cancelled"
        {
            continue;
        }
        if n["questionId"].is_string()
            && (m["kind"] != "reply"
                || m["parentId"] != n["questionId"]
                || full(c, pid, &n["questionId"])["answerId"] != *mid)
        {
            continue;
        }
        if m["kind"]=="ask" && !c.db.query_row(&format!("SELECT EXISTS(SELECT 1 FROM messages m WHERE m.project=? AND m.id=? AND {ASK})"),params![pid,mid.as_str()],|r|r.get::<_,bool>(0)).map_err(|_|DB)?{
            handled+=1;continue
        }
        m["status"] = json!("delivered");
        items.push(m)
    }
    if n["fetchedAt"].is_null() {
        if !items.is_empty() {
            n["fetchedAt"] = json!(now());
            n["fetchedCount"] = json!(items.len());
            c.notify()
        } else if handled > 0 && handled == array(&n["batch"]).len() {
            n["checkedEmpty"] = json!(true);
            c.notify()
        }
    }
    Ok(Value::Array(items))
}
pub(super) fn request(c: &mut Core, pid: &str, a: &Value, row: &mut Session, d: &Value) -> Reply {
    let id = name(&a["id"]);
    let p = &d["params"];
    let op = name(&d["action"]);
    if op == "noticeDisable" {
        row.notice = Value::Null;
        c.notify();
        return Ok(json!({}));
    }
    if crate::catalog::thread_host(name(&a["host"])) {
        require(
            row.ready()
                && row.codex
                && a["boundThread"].is_object()
                && (op != "noticeWatch" || p["threadHint"] == a["boundThread"]["hint"]),
            "请先在当前会话调用 Kude 工具核对身份",
        )?
    }
    let n = &mut row.notice;
    match op {
        "noticeWatch" => watch(c, pid, a, n, p, None),
        "noticeDispatch" => dispatch(c, pid, id, n, &p["token"]),
        "noticeResult" => result(c, pid, id, n, &p["token"], p["ok"] == true),
        _ => Err("无效的宿主请求".into()),
    }
}
pub(super) fn listen(c: &mut Core, pid: &str, a: &Value, row: &mut Session, d: &Value) -> Reply {
    let id = name(&a["id"]);
    let op = name(&d["op"]);
    let pair = row.pair.as_ref().ok_or(INVALID)?;
    let n = &mut row.notice;
    if op == "result" {
        require(
            n["transport"] == "push"
                && n["state"] == "sending"
                && d["ticket"].is_string()
                && n["token"] == d["ticket"],
            INVALID,
        )?;
        return result(c, pid, id, n, &d["ticket"], d["ok"] == true);
    }
    require(
        op == "listen" || (pair.push.is_string() && d["push"] == pair.push),
        "提醒方式已变更，请重新配对或使用前台等候。",
    )?;
    if n["watcher"] != c.request_id {
        reconcile(c, pid, id, n);
        require(
            n["watcher"].is_null()
                && !matches!(name(&n["state"]), "armed" | "sending" | "answering"),
            "当前仍在等候或处理上一次授权",
        )?;
        *n = Value::Null;
        row.in_use.insert(c.request_id);
    }
    let cfg = json!({"mode":pair.plugin["noticeMode"],"threadHint":pair.hint,"supportsAnswer":true,"supportsWindow":false});
    let r = watch(
        c,
        pid,
        a,
        n,
        &cfg,
        Some((op, pair.expires.min(now() + TTL))),
    )?;
    let token = &r["ready"];
    let reply = dispatch(c, pid, id, n, token)?;
    if reply["deliver"] != true {
        *n = Value::Null;
        return Ok(json!({"stopped":true}));
    }
    if op == "push" {
        return Ok(
            json!({"push":true,"ticket":token,"noticeId":reply["noticeId"],"answerOnce":reply["answerOnce"]==true}),
        );
    }
    result(c, pid, id, n, token, true)?;
    let items = inbox(c, pid, id, n, &reply["noticeId"])?;
    Ok(json!({"items":items,"noticeId":reply["noticeId"],"answerOnce":reply["answerOnce"]==true}))
}
pub(super) fn answer(c: &mut Core, pid: &str, a: &Value, n: &mut Value, args: &Value) -> Reply {
    let id = name(&a["id"]);
    reconcile(c, pid, id, n);
    require(
        n["answerOnce"] == true
            && matches!(name(&n["state"]), "sending" | "answering")
            && n["fetchedAt"].is_number()
            && n["noticeId"].is_string()
            && args["noticeId"] == n["noticeId"]
            && n["incomingId"] == args["id"],
        "没有匹配的单次答复授权，或该问题已处理。请停止，不要改用其他工具发送。",
    )?;
    require(
        args.as_object().is_some_and(|o| {
            o.keys()
                .all(|k| matches!(k.as_str(), "id" | "noticeId" | "body" | "needsOwner"))
        }) && (if args["needsOwner"] == true {
            args.get("body").is_none()
        } else {
            args.get("needsOwner").is_none_or(|v| *v == false)
        }),
        "只能答复原问题，或请本机负责人处理",
    )?;
    require(answerable(c, pid, id, n), "原问题已变化")?;
    let mut params = json!({"actor":id,"id":args["id"],"expectedReplyTip":args["id"]});
    let (op, status) = if args["needsOwner"] == true {
        ("refer", "referred")
    } else {
        params["body"] = json!(field(&args["body"], 800)?);
        ("reply", "answered")
    };
    finish(c, n, "failed", None);
    let reply = c.route(pid, op, params)?;
    finish(c, n, status, None);
    Ok(reply)
}
