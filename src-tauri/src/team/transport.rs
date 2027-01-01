//! Route work is serialized by the same dispatcher as pause, cancellation
//! and roster changes. Never advance a delivery until its frame is accepted
//! by this connection. The receiver acknowledges only durable commits.
use super::*;
use rusqlite::{params, Connection};
use std::collections::HashSet;

fn refresh(
    db: &mut Connection,
    pid: &str,
    roster: &[Value],
    old: &[Value],
) -> rusqlite::Result<()> {
    let was_online: HashSet<_> = old
        .iter()
        .filter(|a| a["gatewayOnline"] == true)
        .map(|a| name(&a["id"]))
        .collect();
    let awake: Vec<_> = roster
        .iter()
        .filter(|a| {
            a["local"] != true
                && a["sample"] != true
                && a["gatewayOnline"] == true
                && !was_online.contains(name(&a["id"]))
        })
        .map(|a| &a["id"])
        .collect();
    let any: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM receipt_queue WHERE project=?)",
        [pid],
        |r| r.get(0),
    )?;
    if !any && awake.is_empty() {
        return Ok(());
    }
    let tx = db.transaction()?;
    if any {
        let grants: Vec<_> = roster
            .iter()
            .filter(|a| a["sample"] != true)
            .flat_map(|a| {
                rows(&a["spaceIds"])
                    .iter()
                    .map(move |space| json!([a["id"], space]))
            })
            .collect();
        tx.execute("WITH current AS MATERIALIZED (
            SELECT json_extract(value,'$[0]') AS endpoint,json_extract(value,'$[1]') AS channel FROM json_each(?)
          ) DELETE FROM receipt_queue WHERE project=? AND (
            NOT EXISTS (SELECT 1 FROM current WHERE endpoint=target AND channel=space)
            OR NOT EXISTS (SELECT 1 FROM current WHERE endpoint=source AND channel=space)
          )",params![json!(grants).to_string(),pid])?;
    }
    if !awake.is_empty() {
        let active = json!(awake).to_string();
        tx.execute(
            "UPDATE delivery_meta SET nextAttemptAt=0 WHERE project=? AND nextAttemptAt>0
            AND target IN (SELECT value FROM json_each(?))",
            params![pid, active],
        )?;
        tx.execute(
            "UPDATE receipt_queue SET nextAt=0 WHERE project=? AND nextAt>0
            AND target IN (SELECT value FROM json_each(?))",
            params![pid, active],
        )?;
    }
    tx.commit()
}
pub(super) fn reconcile(c: &mut Core, pid: &str, old: &[Value]) {
    let roster = c.roster(pid);
    if refresh(&mut c.db, pid, &roster, old).is_err() {
        c.team.links.get_mut(pid).unwrap().outbox_error = true;
        return;
    }
    flush(c, pid);
}

fn in_space(a: &Value, address: &Value, space: &Value) -> bool {
    a["id"] == *address && rows(&a["spaceIds"]).contains(space)
}

fn send(c: &mut Core, pid: &str, packet: &Value) -> bool {
    let link = c.team.links.get_mut(pid).unwrap();
    if !link.online
        || !rows(&link.registered)
            .iter()
            .any(|a| in_space(a, &packet["from"], &packet["spaceId"]))
        || !rows(&c.projects[pid]["peers"])
            .iter()
            .any(|a| a["gatewayOnline"] == true && in_space(a, &packet["to"], &packet["spaceId"]))
    {
        return false;
    }
    let Some(peer) = rows(&c.projects[pid]["peers"])
        .iter()
        .find(|a| a["id"] == packet["to"])
    else {
        return false;
    };
    let Some(sealed) = link
        .channel
        .as_ref()
        .and_then(|ch| ch.seal(name(&peer["memberId"]), packet))
    else {
        return false;
    };
    link.write(&c.tx, json!({"op":"route","data":sealed}))
}

fn batch(c: &mut Core, pid: &str) -> Result<bool, String> {
    let at = now();
    let p = &c.projects[pid];
    if p["accessBlocked"] == true || !rows(&p["peers"]).iter().any(|a| a["gatewayOnline"] == true) {
        return Ok(false);
    }
    let due=c.db.prepare_cached("SELECT 1 FROM deliveries d LEFT JOIN delivery_meta m USING(project,id,target)
        WHERE d.project=?1 AND d.state='queued' AND (coalesce(m.nextAttemptAt,0)<=?2 OR m.nextAttemptAt>?3)
        UNION ALL SELECT 1 FROM receipt_queue WHERE project=?1 AND (nextAt<=?2 OR nextAt>?3) LIMIT 1")
        .and_then(|mut s|s.exists(params![pid,at,at+125000])).map_err(|_|"无法读取待发送消息")?;
    if !due {
        return Ok(false);
    }
    let mut routes = vec![];
    let mut paused = vec![];
    for a in c.local(pid).iter().chain(rows(&p["peers"])) {
        if a["sample"] == true || a["gatewayOnline"] != true {
            continue;
        }
        let local = a["local"] == true;
        if !local
            && !c.team.links[pid]
                .channel
                .as_ref()
                .is_some_and(|ch| ch.allows(name(&a["memberId"])))
        {
            continue;
        }
        let list = if local && a["paused"] == true {
            &mut paused
        } else {
            &mut routes
        };
        let member = if local {
            Value::Null
        } else {
            a["memberId"].clone()
        };
        for space in rows(&a["spaceIds"]) {
            list.push(json!([a["id"], space, member]));
        }
    }
    let prepared = crate::outbox::prepare(
        &c.paths.home,
        &json!({"project":pid,"now":at,"routes":routes,"receiptOnly":paused}),
    )?;
    let mut entries = vec![];
    for row in rows(&prepared["receipts"]) {
        let mut packet = row["packet"].clone();
        if !send(c, pid, &packet) {
            break;
        }
        packet["attempts"] = row["attempts"].clone();
        packet["due"] = row["due"].clone();
        entries.push(packet);
    }
    for row in rows(&prepared["messages"]) {
        let mut packet = row["packet"].clone();
        packet["message"] =
            serde_json::from_str(name(&row["data"])).map_err(|_| "待发送消息无效")?;
        if let Some(text) = row.get("fileText") {
            packet["message"]["fileText"] = text.clone();
        }
        if !send(c, pid, &packet) {
            break;
        }
        entries.push(
            json!({"type":"message","id":packet["message"]["id"],"to":packet["to"],
            "attempts":row["attempts"],"due":row["due"]}),
        );
    }
    if entries.is_empty() {
        return Ok(false);
    }
    let touched = crate::outbox::commit(
        &c.paths.home,
        &json!({"project":pid,"now":now(),"entries":entries}),
    )?;
    Ok(touched != 0)
}

pub(super) fn flush(c: &mut Core, pid: &str) {
    let result = batch(c, pid);
    let link = c.team.links.get_mut(pid).unwrap();
    let changed = link.outbox_error != result.is_err();
    link.outbox_error = result.is_err();
    if changed || matches!(result, Ok(true)) {
        c.notify();
    }
}

pub(super) fn receive(c: &mut Core, pid: &str, packet: &Value) {
    let p = &c.projects[pid];
    if p["accessBlocked"] == true
        || packet["projectId"] != pid
        || !rows(&p["peers"]).iter().any(|a| {
            a["memberId"] == packet["memberId"] && in_space(a, &packet["from"], &packet["spaceId"])
        })
        || !rows(&c.team.links[pid].registered)
            .iter()
            .any(|a| in_space(a, &packet["to"], &packet["spaceId"]))
    {
        return;
    }
    let result = crate::inbound::commit(&c.paths.home, &json!({"project":pid,"packet":packet}));
    let link = c.team.links.get_mut(pid).unwrap();
    let Ok(result) = result else {
        if !link.inbound_error {
            link.inbound_error = true;
            c.notify();
        }
        return;
    };
    if result.is_null() {
        return;
    }
    link.inbound_error = false;
    c.notify();
    if let Some(confirm) = result.get("confirm") {
        send(c, pid, confirm);
    }
    if result["type"] == "message" || result["first"] == true {
        flush(c, pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_keeps_offline_receipts_and_wakes_only_new_connections() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../../../gateway/schema.sql"))
            .unwrap();
        let mut roster = vec![json!({"id":"src","local":true,"spaceIds":["s"]})];
        for id in ["online", "offline", "back", "gone"] {
            if id != "gone" {
                roster.push(json!({"id":id,"gatewayOnline":id!="offline","spaceIds":["s"]}));
            }
            db.execute("INSERT INTO receipt_queue(project,id,source,target,space,nextAt) VALUES('p',?1,'src',?1,'s',123)",[id]).unwrap();
        }
        refresh(&mut db, "p", &roster, &roster[1..2]).unwrap();
        let mut s = db
            .prepare("SELECT id,nextAt FROM receipt_queue ORDER BY id")
            .unwrap();
        let result = s
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            result,
            vec![
                ("back".into(), 0),
                ("offline".into(), 123),
                ("online".into(), 123)
            ]
        );
    }
}
