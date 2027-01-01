//! Resolve the current project membership, validate the packet and persist its
//! effects under one SQLite write transaction. Confirm only committed packets.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::Path,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) fn id(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        (1..=100).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}
pub(super) fn group(v: &Value, max: usize) -> bool {
    v.as_array().is_some_and(|a| {
        !a.is_empty()
            && a.len() <= max
            && a.iter().all(id)
            && a.iter().map(Value::as_str).collect::<HashSet<_>>().len() == a.len()
    })
}
pub(super) fn attachment(m: &Value) -> Option<Value> {
    static NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]{0,89}\.(?i:txt|md|json)$").unwrap()
    });
    static DEVICE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *\.").unwrap()
    });
    let a = &m["attachment"];
    let name = a["name"].as_str()?;
    let text = m["fileText"].as_str()?;
    if text.is_empty()
        || text.len() > 8192
        || text.bytes().any(|c| matches!(c,0..=8|11|12|14..=31))
        || !NAME.is_match(name)
        || DEVICE.is_match(name)
    {
        return None;
    }
    let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
    if a["bytes"] != text.len() || a["sha256"] != hash {
        return None;
    }
    Some(json!({"name":name,"bytes":text.len(),"sha256":hash}))
}
struct View<'a> {
    db: &'a Connection,
    project: &'a str,
    peers: &'a [Value],
}
impl View<'_> {
    fn member(&self, who: &Value) -> Option<&Value> {
        self.peers.iter().find(|r| r["id"] == *who)
    }
    fn record(&self, key: &Value, audience: bool) -> rusqlite::Result<Option<Value>> {
        let sql = if audience {
            "SELECT addresses FROM audiences WHERE project=? AND id=?"
        } else {
            "SELECT data FROM messages WHERE project=? AND id=?"
        };
        let raw: Option<String> = self
            .db
            .query_row(sql, params![self.project, key.as_str()], |row| row.get(0))
            .optional()?;
        raw.map(|s| serde_json::from_str(&s).map_err(|_| rusqlite::Error::InvalidQuery))
            .transpose()
    }
    fn delivery(&self, key: &Value, target: &Value) -> rusqlite::Result<Option<Value>> {
        self.db.query_row("SELECT d.state,t.attempts,t.binding FROM deliveries d LEFT JOIN delivery_meta t USING(project,id,target) WHERE d.project=? AND d.id=? AND d.target=?",
            params![self.project,key.as_str(),target.as_str()],|r|{
                let raw:Option<String>=r.get(2)?;
                let binding:Value=serde_json::from_str(raw.as_deref().unwrap_or("{}")).map_err(|_|rusqlite::Error::InvalidQuery)?;
                Ok(json!({"state":r.get::<_,String>(0)?,"attempts":r.get::<_,Option<i64>>(1)?,"binding":binding}))
            }).optional()
    }
    fn reply(&self, p: &Value, m: &Value, sender: &Value) -> rusqlite::Result<bool> {
        let (from, to, key) = (&p["from"], &p["to"], &m["parentId"]);
        if !id(key) {
            return Ok(false);
        }
        let Some(root) = self.record(key, false)? else {
            return Ok(false);
        };
        if root["spaceId"] != p["spaceId"]
            || !root["parentId"].is_null()
            || (root["to"] == "*") != (m["to"] == "*")
        {
            return Ok(false);
        }
        if root["to"] == "*" {
            let audience = self.record(key, true)?;
            if let Some(ids) = m.get("mentions") {
                if !group(ids, 8)
                    || !audience
                        .as_ref()
                        .and_then(Value::as_array)
                        .is_some_and(|a| {
                            ids.as_array()
                                .unwrap()
                                .iter()
                                .all(|v| v != from && a.contains(v))
                        })
                {
                    return Ok(false);
                }
            }
            for who in [from, to] {
                let state = self.delivery(key, who)?;
                if state.as_ref().is_some_and(|v| v["state"] == "cancelled") {
                    return Ok(false);
                }
                if let Some(a) = &audience {
                    if !a.as_array().is_some_and(|a| a.contains(who)) {
                        return Ok(false);
                    }
                } else if root["from"] != *who && state.is_none() {
                    return Ok(false);
                }
                if who == to && root["from"] != *who && state.is_none() {
                    return Ok(false);
                }
            }
            return Ok(true);
        }
        let outgoing = root["from"] == *to;
        if root["kind"] != "ask" || (!outgoing && root["to"] != *to) {
            return Ok(false);
        }
        let other = if outgoing { &root["to"] } else { &root["from"] };
        if from != other && sender["host"] != "Human" {
            return Ok(false);
        }
        let Some(d) = self.delivery(key, &root["to"])? else {
            return Ok(false);
        };
        if outgoing && d["attempts"] == 0 {
            return Ok(false);
        }
        let bound = &d["binding"][if outgoing {
            "memberId"
        } else {
            "senderMemberId"
        }];
        let live = self.member(other);
        if live.is_some_and(|v| v["memberId"] != p["memberId"]) {
            return Ok(false);
        }
        Ok(if bound.is_null() {
            live.is_some()
        } else {
            *bound == p["memberId"]
        })
    }

    fn plan(&self, p: &Value) -> rusqlite::Result<Value> {
        macro_rules! check {
            ($ok:expr) => {
                if !($ok) {
                    return Ok(Value::Null);
                }
            };
        }
        let (from, to, member, space) = (&p["from"], &p["to"], &p["memberId"], &p["spaceId"]);
        check!(p["projectId"] == self.project && [from, to, member, space].into_iter().all(id));
        let Some(sender) = self.member(from) else {
            return Ok(Value::Null);
        };
        check!(
            sender["local"] != true
                && sender["memberId"] == *member
                && self.member(to).is_some_and(|v| v["local"] == true)
        );
        if p["type"] == "receipt" || p["type"] == "confirmed" {
            let key = &p["id"];
            check!(id(key) && p["read"].is_boolean());
            let Some(local) = self.record(key, false)? else {
                return Ok(Value::Null);
            };
            check!(local["spaceId"] == *space);
            if p["type"] == "confirmed" {
                check!(
                    local.get("acceptedBy") == p.get("acceptedBy")
                        && local["from"] == *from
                        && (local["to"] == *to || local["to"] == "*")
                );
                return Ok(json!({"type":"confirmed"}));
            }
            check!(local["from"] == *to && (local["to"] == "*" || local["to"] == *from));
            let Some(d) = self.delivery(key, from)? else {
                return Ok(Value::Null);
            };
            let owner = &d["binding"]["memberId"];
            check!(d["attempts"] != 0 && (owner.is_null() || owner == member));
            if let Some(actor) = p.get("acceptedBy") {
                check!(id(actor) && local["kind"] == "ask" && local["to"] == *from);
                check!(
                    actor == from
                        || self.member(actor).is_some_and(|a| a["local"] != true
                            && a["host"] == "Human"
                            && a["memberId"] == *member)
                );
                check!(local["acceptedBy"].is_null() || local["acceptedBy"] == *actor);
            }
            return Ok(
                json!({"type":"receipt","first":d["state"]=="queued"||d["state"]=="cancelled"}),
            );
        }
        let m = &p["message"];
        check!(
            p["type"] == "message"
                && id(&m["id"])
                && m["spaceId"] == *space
                && m["from"] == *from
                && (m["to"] == *to || m["to"] == "*")
        );
        if m["kind"] == "reply" {
            check!(self.reply(p, m, sender)?);
        } else {
            check!(
                m["parentId"].is_null() && m["kind"] == if m["to"] == "*" { "post" } else { "ask" }
            );
        }
        let audience = &p["audience"];
        if !audience.is_null() {
            check!(
                m["kind"] == "post"
                    && group(audience, 384)
                    && audience
                        .as_array()
                        .is_some_and(|a| a.contains(from) && a.contains(to))
            );
        }
        if let Some(mentions) = m.get("mentions") {
            check!(
                (m["kind"] == "reply" && m["to"] == "*")
                    || m["kind"] == "post"
                        && group(mentions, 8)
                        && audience.as_array().is_some_and(|a| mentions
                            .as_array()
                            .unwrap()
                            .iter()
                            .all(|v| v != from && a.contains(v)))
            );
        }
        let body = m["body"]
            .as_str()
            .unwrap_or("")
            .trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}');
        check!(!body.is_empty() && !body.contains('\0') && body.encode_utf16().count() <= 8000);
        let mut msg = json!({"id":m["id"],"from":from,"to":m["to"],"spaceId":space,"kind":m["kind"],"parentId":m["parentId"],"body":body});
        if let Some(mentions) = m.get("mentions") {
            msg["mentions"] = mentions.clone();
        }
        if let Some(quote) = m.get("replyTo") {
            check!(
                m["kind"] == "reply"
                    && m["to"] == "*"
                    && id(quote)
                    && sender["host"] == "Human"
                    && m["mentions"].as_array().is_some_and(|ids| ids.len() == 1)
            );
            msg["replyTo"] = quote.clone();
        }
        if m.get("attachment").is_some() || m.get("fileText").is_some() {
            let Some(info) = attachment(m) else {
                return Ok(Value::Null);
            };
            msg["attachment"] = info;
        }
        let existing = self.record(&m["id"], false)?;
        if let Some(prev) = &existing {
            check!([
                "from",
                "to",
                "spaceId",
                "kind",
                "parentId",
                "body",
                "attachment",
                "mentions",
                "replyTo"
            ]
            .iter()
            .all(|k| prev[*k] == msg[*k]));
            if m["kind"] == "post" {
                let prior = self.record(&m["id"], true)?;
                check!(prior
                    .as_ref()
                    .is_none_or(|v| v.as_array().is_some_and(|a| a.contains(to))));
                check!(audience.is_null() || prior.as_ref() == Some(audience));
            }
        }
        Ok(json!({"type":"message","new":existing.is_none(),"message":msg}))
    }
}

fn roster(project: &Value, space: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    let Some(spaces) = project["spaces"].as_array() else {
        return rows;
    };
    if !spaces.iter().any(|s| s["id"] == *space)
        || project["accessBlocked"] == true
        || project["connectionReplaced"] == true
        || !project["credentials"].is_object()
    {
        return rows;
    }
    rows.push(json!({"id":project["humanId"],"local":true,"host":"Human","name":project["owner"],"owner":project["owner"]}));
    for (key, local) in [("agents", true), ("peers", false)] {
        for a in project[key].as_array().into_iter().flatten() {
            if a["sample"] == true || !a["spaceIds"].as_array().is_some_and(|v| v.contains(space)) {
                continue;
            }
            let mut row = json!({"id":a["id"],"host":a["host"],"local":local});
            if local {
                row["name"] = a["name"].clone();
                row["owner"] = project["owner"].clone();
            } else {
                row["memberId"] = a["memberId"].clone();
            }
            rows.push(row)
        }
    }
    rows
}

impl View<'_> {
    fn apply(&self, p: &Value, now: i64) -> rusqlite::Result<Value> {
        let mut plan = self.plan(p)?;
        if plan.is_null() {
            return Ok(Value::Null);
        }
        let (db, pid) = (self.db, self.project);
        let (from, to, space) = (p["from"].as_str(), p["to"].as_str(), p["spaceId"].as_str());
        let read = p["read"] == true;
        let wants = p["wantConfirm"] == true;
        let key = p["id"].as_str();
        match plan["type"].as_str() {
            Some("confirmed") => {
                db.execute("DELETE FROM receipt_queue WHERE project=? AND id=? AND source=? AND target=? AND space=? AND isRead=?",params![pid,key,to,from,space,read])?;
                Ok(json!({"type":"confirmed"}))
            }
            Some("receipt") => {
                let state = if read { "read" } else { "delivered" };
                if db.execute("UPDATE deliveries SET state=? WHERE project=? AND id=? AND target=? AND state!='read' AND state!=?",params![state,pid,key,from,state])?!=0{
                    db.execute("UPDATE delivery_meta SET updatedAt=?,nextAttemptAt=0 WHERE project=? AND id=? AND target=?",params![now,pid,key,from])?;
                }
                if let Some(actor) = p["acceptedBy"].as_str() {
                    db.execute("UPDATE messages SET data=json_set(data,'$.acceptedBy',?,'$.acceptedAt',?) WHERE project=? AND id=? AND json_extract(data,'$.acceptedBy') IS NULL",params![actor,now,pid,key])?;
                }
                if wants {
                    let mut confirm = json!({"type":"confirmed","id":key,"spaceId":space,"from":to,"to":from,"read":read});
                    if let Some(actor) = p.get("acceptedBy") {
                        confirm["acceptedBy"] = actor.clone();
                    }
                    plan["confirm"] = confirm;
                }
                Ok(plan)
            }
            Some("message") => {
                let fresh = plan["new"] == true;
                let m = &mut plan["message"];
                m["createdAt"] = json!(now);
                let id = m["id"].as_str();
                if fresh {
                    db.execute(
                        "INSERT INTO messages(project,id,data) VALUES(?,?,?)",
                        params![pid, id, m.to_string()],
                    )?;
                    if let Some(text) = p["message"]["fileText"].as_str() {
                        db.execute(
                            "INSERT INTO message_files(project,id,content) VALUES(?,?,?)",
                            params![pid, id, text],
                        )?;
                    }
                    if !p["audience"].is_null() {
                        db.execute(
                            "INSERT INTO audiences(project,id,addresses) VALUES(?,?,?)",
                            params![pid, id, p["audience"].to_string()],
                        )?;
                    }
                    crate::sessions::discussion::follow(db, pid, m, now as u64)?;
                }
                if db.execute("INSERT INTO deliveries(project,id,target,state) VALUES(?,?,?,'delivered') ON CONFLICT(project,id,target) DO NOTHING",params![pid,id,to])?!=0{
                    let recipient=self.member(&p["to"]).ok_or(rusqlite::Error::InvalidQuery)?;
                    let mut binding=json!({"name":recipient["name"],"host":recipient["host"],"owner":recipient["owner"],"wantConfirm":wants});
                    if m["kind"]=="ask"{binding["senderMemberId"]=p["memberId"].clone();}
                    db.execute("INSERT INTO delivery_meta(project,id,target,binding,updatedAt) VALUES(?,?,?,?,?)",params![pid,id,to,binding.to_string(),now])?;
                }
                db.execute("INSERT INTO receipt_queue(project,id,source,target,space,isRead,wantsConfirm)
                   SELECT project,id,target,?, ?,state='read',? FROM deliveries WHERE project=? AND id=? AND target=?
                   ON CONFLICT(project,id,source) DO UPDATE SET isRead=max(isRead,excluded.isRead),
                   wantsConfirm=max(wantsConfirm,excluded.wantsConfirm),attempts=0,nextAt=0",
                   params![from,space,wants,pid,id,to])?;
                Ok(json!({"type":"message"}))
            }
            _ => Err(rusqlite::Error::InvalidQuery),
        }
    }
}

fn write(db: &mut Connection, project: &str, p: &Value, now: i64) -> rusqlite::Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let raw: Option<String> = tx
        .query_row("SELECT data FROM projects WHERE id=?", [project], |row| {
            row.get(0)
        })
        .optional()?;
    let Some(raw) = raw else {
        return Ok(Value::Null);
    };
    let profile: Value = serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let peers = roster(&profile, &p["spaceId"]);
    let result = View {
        db: &tx,
        project,
        peers: &peers,
    }
    .apply(p, now)?;
    tx.commit()?;
    Ok(result)
}

pub fn commit(home: &Path, r: &Value) -> Result<Value, String> {
    const FAIL: &str = "无法保存团队消息或回执";
    let project = r["project"].as_str().ok_or(FAIL)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FAIL)?
        .as_millis() as i64;
    let mut db = crate::store::open(home).map_err(|_| FAIL)?;
    write(&mut db, project, &r["packet"], now).map_err(|_| FAIL.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(db: &Connection) {
        let p = json!({"id":"p","credentials":{"memberId":"local"},"humanId":"h","owner":"A",
            "spaces":[{"id":"s"}],"agents":[{"id":"a","host":"Codex","name":"A1","spaceIds":["s"]}],
            "peers":[{"id":"b","memberId":"m","spaceIds":["s"]}]});
        db.execute(
            "INSERT INTO projects(id,data) VALUES('p',?)",
            [p.to_string()],
        )
        .unwrap();
    }
    #[test]
    fn rollback_replay_and_revocation() {
        let (mut db, _) = fixture();
        setup(&db);
        let text = "正文";
        let mut packet = json!({"projectId":"p","spaceId":"s","memberId":"m","from":"b","to":"a",
            "type":"message","wantConfirm":true,"audience":["a","b","h"],
            "message":{"id":"post","kind":"post","body":"test","spaceId":"s","from":"b","to":"*",
            "attachment":{"name":"项目.md","bytes":text.len(),"sha256":format!("{:x}",Sha256::digest(text.as_bytes()))},"fileText":text}});
        db.execute_batch("CREATE TRIGGER reject_ack BEFORE INSERT ON receipt_queue BEGIN SELECT RAISE(ABORT,'forced'); END;").unwrap();
        assert!(write(&mut db, "p", &packet, 1).is_err());
        for table in [
            "messages",
            "message_files",
            "audiences",
            "deliveries",
            "delivery_meta",
            "receipt_queue",
        ] {
            let count: i64 = db
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "partial write in {table}");
        }
        db.execute_batch("DROP TRIGGER reject_ack").unwrap();
        assert_eq!(write(&mut db, "p", &packet, 2).unwrap()["type"], "message");
        db.execute_batch("UPDATE deliveries SET state='read'")
            .unwrap();
        packet["wantConfirm"] = json!(false);
        write(&mut db, "p", &packet, 3).unwrap();
        let row:(i64,i64,i64)=db.query_row("SELECT isRead,wantsConfirm,json_extract(data,'$.createdAt') FROM messages JOIN receipt_queue USING(project,id)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(row, (1, 1, 2));
        packet["to"] = json!("h");
        assert_eq!(write(&mut db, "p", &packet, 4).unwrap()["type"], "message");
        db.execute_batch("UPDATE projects SET data=json_remove(data,'$.peers[0]')")
            .unwrap();
        assert!(write(&mut db, "p", &packet, 5).unwrap().is_null());
        packet["message"]["id"] = json!("new");
        assert!(write(&mut db, "p", &packet, 6).unwrap().is_null());
    }
    #[test]
    fn receipt_monotonic_and_confirm_after_commit() {
        let (mut db, _) = fixture();
        setup(&db);
        db.execute_batch(r#"
        INSERT INTO messages VALUES('p','q','{"id":"q","spaceId":"s","from":"a","to":"b","kind":"ask"}');
        INSERT INTO deliveries VALUES('p','q','b','queued');
        INSERT INTO delivery_meta(project,id,target,binding,attempts) VALUES('p','q','b','{"memberId":"m"}',1);
        "#).unwrap();
        let mut p = json!({"type":"receipt","projectId":"p","id":"q","from":"b","to":"a","spaceId":"s","memberId":"m","acceptedBy":"b","read":true,"wantConfirm":true});
        let r = write(&mut db, "p", &p, 10).unwrap();
        assert_eq!(r["first"], true);
        assert_eq!(r["confirm"]["from"], "a");
        assert_eq!(r["confirm"]["acceptedBy"], "b");
        p["read"] = json!(false);
        assert_eq!(write(&mut db, "p", &p, 11).unwrap()["first"], false);
        let row:(String,i64)=db.query_row("SELECT state,json_extract(data,'$.acceptedAt') FROM deliveries JOIN messages USING(project,id)",[],|r| Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(row, ("read".into(), 10));
    }

    fn fixture() -> (Connection, Value) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../../gateway/schema.sql"))
            .unwrap();
        let peers = json!([
            {"local":true,"id":"a"},
            {"local":false,"id":"b","memberId":"m"},
            {"local":false,"id":"h","memberId":"m","host":"Human"},
            {"local":false,"id":"other","memberId":"x","host":"Human"}
        ]);
        (db, peers)
    }
    #[test]
    fn validate_sender_attachment_and_replay() {
        let (db, peers) = fixture();
        let view = View {
            db: &db,
            project: "p",
            peers: peers.as_array().unwrap(),
        };
        let body = "协作";
        let mut p = json!({"projectId":"p","spaceId":"s","memberId":"m","from":"b","to":"a","type":"message",
            "message":{"from":"b","to":"*","spaceId":"s","id":"post","kind":"post","body":" text ","mentions":["a"],
            "attachment":{"name":"说明.md","bytes":body.len(),"sha256":format!("{:x}",Sha256::digest(body.as_bytes()))},"fileText":body},
            "audience":["b","a"]});
        let first = view.plan(&p).unwrap();
        assert_eq!(first["new"], true);
        assert_eq!(first["message"]["body"], "text");
        db.execute(
            "INSERT INTO messages VALUES('p','post',?)",
            [first["message"].to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO audiences VALUES('p','post',?)",
            [p["audience"].to_string()],
        )
        .unwrap();
        assert_eq!(view.plan(&p).unwrap()["new"], false);
        for (key, value) in [
            ("memberId", json!("x")),
            ("projectId", json!("wrong")),
            ("audience", json!(["b", "a", "h"])),
        ] {
            let mut bad = p.clone();
            bad[key] = value;
            assert!(view.plan(&bad).unwrap().is_null());
        }
        for (key, value) in [
            ("body", json!("different")),
            ("fileText", json!("change")),
            ("mentions", json!(["h"])),
        ] {
            let mut bad = p.clone();
            bad["message"][key] = value;
            assert!(view.plan(&bad).unwrap().is_null());
        }
        p["message"]["id"] = json!("new");
        p["message"]["attachment"]["name"] = json!("CON.txt");
        assert!(view.plan(&p).unwrap().is_null());
    }

    #[test]
    fn original_member_only_and_late_confirm() {
        let (db, peers) = fixture();
        let view = View {
            db: &db,
            project: "p",
            peers: peers.as_array().unwrap(),
        };
        db.execute_batch(r#"
        INSERT INTO messages VALUES('p','q','{"id":"q","spaceId":"s","from":"a","to":"b","kind":"ask"}');
        INSERT INTO deliveries VALUES('p','q','b','queued');
        INSERT INTO delivery_meta(project,id,target,binding,attempts) VALUES('p','q','b','{"memberId":"m"}',0);
        INSERT INTO messages VALUES('p','incoming','{"id":"incoming","spaceId":"s","from":"b","to":"a","kind":"ask","acceptedBy":"a"}');
        "#).unwrap();
        let mut ack = json!({"projectId":"p","spaceId":"s","memberId":"m","from":"b","to":"a","type":"receipt","id":"q","read":true,"acceptedBy":"h"});
        assert!(view.plan(&ack).unwrap().is_null());
        db.execute_batch("UPDATE delivery_meta SET attempts=1")
            .unwrap();
        assert_eq!(view.plan(&ack).unwrap()["first"], true);
        ack["acceptedBy"] = json!("other");
        assert!(view.plan(&ack).unwrap().is_null());
        let mut reply = json!({"projectId":"p","spaceId":"s","memberId":"m","from":"h","to":"a","type":"message",
            "message":{"from":"h","to":"a","spaceId":"s","id":"r","kind":"reply","body":"ok","parentId":"q"}});
        assert_eq!(view.plan(&reply).unwrap()["new"], true);
        reply["from"] = json!("other");
        reply["message"]["from"] = json!("other");
        reply["memberId"] = json!("x");
        assert!(view.plan(&reply).unwrap().is_null());
        ack["id"] = json!("incoming");
        ack["type"] = json!("confirmed");
        ack.as_object_mut().unwrap().remove("acceptedBy");
        assert!(view.plan(&ack).unwrap().is_null());
        ack["acceptedBy"] = json!("a");
        assert_eq!(view.plan(&ack).unwrap()["type"], "confirmed");
    }
}
