//! Validate incoming relay frames against a single read-only database snapshot.
//! The owner rechecks the roster and watched rows before committing a plan.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path, sync::LazyLock, time::Duration};

fn id(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        (1..=100).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}
fn group(v: &Value, max: usize) -> bool {
    v.as_array().is_some_and(|a| {
        !a.is_empty()
            && a.len() <= max
            && a.iter().all(id)
            && a.iter().map(Value::as_str).collect::<HashSet<_>>().len() == a.len()
    })
}
fn attachment(m: &Value) -> Option<Value> {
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
                m["kind"] == "post"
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
                "mentions"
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

pub fn prepare(home: &Path, r: &Value) -> Result<Value, String> {
    const FAIL: &str = "无法核验团队消息";
    let project = r["project"].as_str().ok_or(FAIL)?;
    let peers = r["peers"].as_array().ok_or(FAIL)?;
    let mut db = Connection::open_with_flags(
        home.join("workspace.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| FAIL)?;
    db.busy_timeout(Duration::from_secs(3)).map_err(|_| FAIL)?;
    let tx = db.transaction().map_err(|_| FAIL)?;
    View {
        db: &tx,
        project,
        peers,
    }
    .plan(&r["packet"])
    .map_err(|_| FAIL.into())
}

#[cfg(test)]
mod tests {
    use super::*;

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
