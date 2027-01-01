//! Operator delivery details. Manual changes apply only to the selected queued
//! endpoints and are revalidated atomically by outbox::edit.
use super::*;
use crate::inbound::id;
use rusqlite::{params, Connection};

const READ: &str = "无法读取消息投递情况";

pub fn action(c: &mut Core, pid: &str, op: &str, d: &Value) -> Reply {
    let project = c.projects.get(pid).ok_or("未找到该项目")?;
    if project["connectionReplaced"] == true {
        return Err("其他客户端正在使用本机的连接凭据，请在项目设置中切回".into());
    }
    if project["accessBlocked"] == true {
        return Err("该项目的团队访问权限已撤销".into());
    }
    if op == "replyAudience" {
        return c.route(
            pid,
            op,
            json!({"actor":project["humanId"],"spaceId":d["spaceId"],"id":d["id"]}),
        );
    }
    let target = &d["target"];
    if op != "deliveryDetails" && !target.is_null() && !id(target) {
        return Err("收件地址无效".into());
    }
    if !id(&d["id"]) {
        return Err("未找到消息".into());
    }
    let mid = name(&d["id"]);
    let info = details(c, pid, mid)?;
    if op == "deliveryDetails" {
        return Ok(info);
    }
    let retry = match op {
        "retryDelivery" => true,
        "cancelDelivery" => false,
        _ => return Err("未知操作".into()),
    };
    let mut targets = vec![];
    for row in rows(&info["recipients"]) {
        if !target.is_null() && row["target"] != *target {
            continue;
        }
        if retry && row["canRetry"] != true || row["state"] != "queued" {
            continue;
        }
        if !retry && row["followUp"].is_object() {
            return Err("请先停止向同一收件人投递待发送的补充消息".into());
        }
        targets.push(&row["target"]);
    }
    if targets.is_empty() {
        return Err(if retry {
            "收件设备尚未就绪或已无需重试"
        } else {
            "只能取消待发送的收件项"
        }
        .into());
    }
    crate::outbox::edit(
        &c.paths.home,
        &json!({"project":pid,"id":mid,
        "action":if retry{"retry"}else{"cancel"},"now":now(),"targets":targets}),
    )?;
    c.notify();
    if online(c, pid) {
        transport::flush(c, pid);
    }
    details(c, pid, mid)
}

fn details(c: &Core, pid: &str, mid: &str) -> Reply {
    let m = crate::messages::rows(&c.db, "AND m.id=?", params![pid, mid])?
        .pop()
        .ok_or("未找到消息")?;
    let roster = c.roster(pid);
    let addresses: HashMap<_, _> = roster
        .iter()
        .filter(|a| a["sample"] != true && rows(&a["spaceIds"]).contains(&m["spaceId"]))
        .map(|a| (name(&a["id"]), a))
        .collect();
    let mut recipients =
        recipients(&c.db, pid, &m, &addresses, online(c, pid)).map_err(|_| READ)?;
    if let Some(link) = c.team.links.get(pid).filter(|l| l.online) {
        for row in recipients.iter_mut().filter(|r| r["canRetry"] == true) {
            let Some(peer) = addresses.get(name(&row["target"])) else {
                continue;
            };
            let Some(device) = link.members.iter().find(|m| m["id"] == peer["memberId"]) else {
                continue;
            };
            let reason = match name(&device["protection"]) {
                "unverified" => "请在「项目设置 → 消息保护」核对设备指纹",
                "changed" => "对方设备密钥已变化，已暂停投递",
                "unsupported" => "对方设备暂不支持消息加密，请联系对方升级 Kude",
                _ => continue,
            };
            row["canRetry"] = json!(false);
            row["nextAttemptAt"] = Value::Null;
            row["reason"] = json!(reason);
            if device["protection"] == "unverified" {
                row["verifyDevice"] = device["id"].clone();
            }
        }
    }
    let mut summary = m["delivery"].clone();
    remove(&mut summary, "blocked");
    let mut result =
        json!({"id":mid,"status":m["status"],"summary":summary,"recipients":recipients});
    if m["kind"] == "ask" {
        for key in [
            "acceptedBy",
            "acceptedAt",
            "answerId",
            "answeredAt",
            "answeredBy",
            "latestAnswerId",
            "latestAnsweredAt",
            "latestAnsweredBy",
        ] {
            if let Some(value) = m.get(key) {
                result[key] = value.clone();
            }
        }
        result["canAccept"] = json!(
            m["acceptedBy"].is_null()
                && m["answerId"].is_null()
                && matches!(name(&m["status"]), "delivered" | "read")
                && m["from"] != c.projects[pid]["humanId"]
                && addresses.contains_key(name(&m["from"]))
                && addresses
                    .get(name(&m["to"]))
                    .is_some_and(|a| a["local"] == true)
        );
    }
    Ok(result)
}

fn pending(db: &Connection, pid: &str, m: &Value) -> rusqlite::Result<HashMap<String, Value>> {
    let mut first = HashMap::new();
    if m["delivery"]["queued"] == 0 {
        return Ok(first);
    }
    let parent = m["parentId"].as_str();
    // Public replies from different speakers are independent. On private
    // threads a human taking over still waits for the preceding reply.
    let speaker = if parent.is_some() && m["to"] == "*" {
        m["from"].as_str()
    } else {
        None
    };
    let mut stmt = db.prepare_cached(
        "SELECT d.target,d.id FROM messages m INDEXED BY message_thread
        JOIN deliveries d USING(project,id)
        WHERE m.project=?1 AND json_extract(m.data,'$.parentId')=?2 AND +d.state='queued'
          AND (?3 IS NULL OR json_extract(m.data,'$.from')=?3)
        ORDER BY m.rowid",
    )?;
    let mut rows = stmt.query(params![
        pid,
        parent.unwrap_or_else(|| name(&m["id"])),
        speaker
    ])?;
    while let Some(row) = rows.next()? {
        let target: String = row.get(0)?;
        let mid: String = row.get(1)?;
        let item = first
            .entry(target)
            .or_insert_with(|| json!({"id":mid,"count":0}));
        item["count"] = json!(item["count"].as_u64().unwrap_or(0) + 1);
    }
    Ok(first)
}

fn recipients(
    db: &Connection,
    pid: &str,
    m: &Value,
    addresses: &HashMap<&str, &Value>,
    online: bool,
) -> rusqlite::Result<Vec<Value>> {
    let first = pending(db, pid, m)?;
    let author = addresses.get(name(&m["from"]));
    let mut stmt=db.prepare_cached("SELECT d.target,d.state,coalesce(t.attempts,0),nullif(t.lastAttemptAt,0),t.nextAttemptAt,t.updatedAt,t.binding,parent.state
          FROM deliveries d LEFT JOIN delivery_meta t USING(project,id,target)
          LEFT JOIN deliveries parent ON parent.project=d.project AND parent.target=d.target AND parent.id=?3
          WHERE d.project=?1 AND d.id=?2 ORDER BY d.rowid")?;
    let mut rows = stmt.query(params![pid, m["id"].as_str(), m["parentId"].as_str()])?;
    let mut items = vec![];
    while let Some(row) = rows.next()? {
        let target: String = row.get(0)?;
        let state: String = row.get(1)?;
        let attempts: u64 = row.get(2)?;
        let last: Option<i64> = row.get(3)?;
        let next: Option<i64> = row.get(4)?;
        let updated: Option<i64> = row.get(5)?;
        let raw: Option<String> = row.get(6)?;
        let binding: Value = serde_json::from_str(raw.as_deref().unwrap_or("{}"))
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let parent: Option<String> = row.get(7)?;
        let peer = addresses.get(target.as_str()).copied();
        let identity = peer.unwrap_or(&binding);
        let queued = state == "queued";
        let has_parent = m["parentId"].is_string();
        let blocked = queued && parent.as_deref() == Some("cancelled");
        let follow = first.get(&target);
        let mut reason = if !queued {
            if state == "cancelled" {
                "已停止后续重试，无法撤回在途消息"
            } else {
                ""
            }
        } else if blocked {
            "原消息已停止投递。请取消这条补充，仍需发送时请另开讨论。"
        } else if !author.is_some_and(|a| a["local"] == true && a["paused"] != true) {
            "发件身份暂停或已退出空间"
        } else if peer.is_none_or(|a| {
            a["local"] == true
                || (binding["memberId"].is_string() && a["memberId"] != binding["memberId"])
        }) {
            "收件身份已退出或访问已撤销"
        } else if !online {
            "本机未连接团队服务"
        } else if identity["gatewayOnline"] != true {
            "对方设备离线，上线后自动补投"
        } else if parent.as_deref() == Some("queued") {
            "等待原消息送达，确认后自动发送补充"
        } else if has_parent && follow.is_some_and(|entry| entry["id"] != m["id"]) {
            "同一讨论中有较早的回复待发。前一条送达或停止投递后，这条会自动发送。"
        } else {
            ""
        };
        let ready = queued && reason.is_empty();
        if ready {
            reason = if attempts > 0 {
                "等待对方设备确认，超时自动重试"
            } else {
                "等待发送"
            };
        }
        let mut recipient = json!({"target":target,"state":state,"attempts":attempts,
            "name":identity["name"].as_str().filter(|s|!s.is_empty()).unwrap_or(&target),
            "host":name(&identity["host"]),"owner":name(&identity["owner"]),
            "lastAttemptAt":last,"nextAttemptAt":next.filter(|n|ready && *n>0),
            "updatedAt":updated.filter(|n|*n!=0).map_or_else(||m["createdAt"].clone(),Value::from),
            "reason":reason,"canRetry":ready,"canCancel":queued && (has_parent || follow.is_none())});
        if blocked {
            recipient["blocked"] = json!(true);
        }
        if queued && !has_parent {
            if let Some(follow) = follow {
                recipient["followUp"] = follow.clone();
            }
        }
        items.push(recipient);
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dependent_replies_wait_and_do_not_allow_early_cancellation() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../../../gateway/schema.sql"))
            .unwrap();
        db.execute_batch(r#"
            INSERT INTO messages VALUES('p','root','{}'),('p','one','{"parentId":"root"}'),('p','two','{"parentId":"root"}');
            INSERT INTO deliveries VALUES('p','root','b','queued'),('p','one','b','queued'),('p','two','b','queued');
        "#).unwrap();
        let source = json!({"local":true});
        let target = json!({"gatewayOnline":true,"memberId":"m"});
        let addrs = HashMap::from([("a", &source), ("b", &target)]);
        let get = |id: &str, parent: Option<&str>| {
            recipients(
                &db,
                "p",
                &json!({"id":id,"parentId":parent,"from":"a","to":"b","delivery":{"queued":1}}),
                &addrs,
                true,
            )
            .unwrap()
            .pop()
            .unwrap()
        };
        assert_eq!(get("root", None)["followUp"], json!({"id":"one","count":2}));
        assert_eq!(get("root", None)["canCancel"], false);
        assert_eq!(get("one", Some("root"))["canRetry"], false);
        db.execute(
            "UPDATE deliveries SET state='delivered' WHERE id='root'",
            [],
        )
        .unwrap();
        assert_eq!(get("one", Some("root"))["canRetry"], true);
        assert_eq!(get("two", Some("root"))["canRetry"], false);
        db.execute("UPDATE deliveries SET state='cancelled' WHERE id='one'", [])
            .unwrap();
        assert_eq!(get("two", Some("root"))["canRetry"], true);
        db.execute(
            "UPDATE deliveries SET state='cancelled' WHERE id='root'",
            [],
        )
        .unwrap();
        assert_eq!(get("two", Some("root"))["blocked"], true);
    }
}
