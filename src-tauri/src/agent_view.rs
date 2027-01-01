//! Agent-scoped operations are intentionally separate from the operator view.
//! The private dispatcher supplies the authenticated actor. Re-read the actor's
//! grants within the same snapshot as the message, even on a long poll.
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;

const DENIED: &str = "接入权限已变化";
const FILE: &str = "当前会话未收到此附件";
const ERR: &str = "无法读取会话记录";
pub fn run(home: &Path, p: &Value) -> Result<Value, String> {
    let key = |k: &str| p[k].as_str().filter(|s| !s.is_empty()).ok_or(DENIED);
    let (project, actor, kind) = (key("projectId")?, key("actor")?, key("kind")?);
    let mut db = crate::store::open(home).map_err(|_| ERR)?;
    let writing = matches!(kind, "record" | "read");
    let tx = db
        .transaction_with_behavior(if writing {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })
        .map_err(|_| ERR)?;
    let spaces:String=tx.query_row(
        "SELECT json_extract(a.value,'$.spaceIds') FROM projects p,json_each(p.data,'$.agents') a
        WHERE p.id=? AND json_extract(a.value,'$.id')=? AND NOT coalesce(json_extract(a.value,'$.paused'),0)",
        params![project,actor],|r|r.get(0)).map_err(|_|DENIED)?;
    let grants: Vec<String> = serde_json::from_str(&spaces).map_err(|_| DENIED)?;
    if grants.is_empty() {
        return Err(DENIED.into());
    }
    let allowed = |s: &str| grants.iter().any(|g| g == s);
    let now = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    };
    match kind {
        "inbox" => {
            let scope = p["spaceIds"].as_array().ok_or(DENIED)?;
            if scope.is_empty() || !scope.iter().all(|s| s.as_str().is_some_and(allowed)) {
                return Err(DENIED.into());
            }
            let first = if let Some(id) = p.get("after") {
                let row: Option<i64> = tx
                    .query_row(
                        "SELECT messages.rowid FROM deliveries JOIN messages USING(project,id)
                WHERE project=? AND target=? AND id=? AND state IN ('delivered','read')",
                        params![project, actor, id.as_str().ok_or(DENIED)?],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|_| ERR)?;
                let Some(pos) = row else { return Ok(json!([])) };
                pos
            } else {
                0
            };
            let mut stmt = tx
                .prepare(crate::messages::sql("sessionInbox")?)
                .map_err(|_| ERR)?;
            let mut rows = stmt
                .query(params![
                    project,
                    actor,
                    p["includeRead"] == true,
                    first,
                    9007199254740991_i64,
                    1,
                    p["spaceIds"].to_string(),
                    100
                ])
                .map_err(|_| ERR)?;
            let mut out = Vec::new();
            while let Some(r) = rows.next().map_err(|_| ERR)? {
                let mut msg: Value = serde_json::from_str(&r.get::<_, String>(0).map_err(|_| ERR)?)
                    .map_err(|_| ERR)?;
                let obj = msg.as_object_mut().ok_or(ERR)?;
                obj.insert("status".into(), Value::String(r.get(1).map_err(|_| ERR)?));
                if let Some(answer) = r.get::<_, Option<String>>(2).map_err(|_| ERR)? {
                    let Value::Object(fields) = serde_json::from_str(&answer).map_err(|_| ERR)?
                    else {
                        return Err(ERR.into());
                    };
                    obj.extend(fields);
                }
                out.push(msg)
            }
            Ok(Value::Array(out))
        }
        "reply" | "status" => {
            let id = key("id")?;
            let mut sent = crate::messages::rows(
                &tx,
                "AND m.id=? AND json_extract(m.data,'$.from')=?
                AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each(?))",
                params![project, id, actor, spaces],
            )?
            .pop()
            .ok_or("找不到本人发出的消息")?;
            let mut result = json!({});
            if sent["kind"] == "ask" {
                for name in [
                    "answerId",
                    "answeredBy",
                    "answeredAt",
                    "latestAnswerId",
                    "latestAnsweredAt",
                    "latestAnsweredBy",
                ] {
                    if !sent[name].is_null() {
                        result[name] = sent[name].take()
                    }
                }
            }
            if kind == "status" {
                result["id"] = json!(id);
                result["spaceId"] = sent["spaceId"].take();
                result["status"] = sent["status"].take();
                let mut summary = sent["delivery"].take();
                summary.as_object_mut().ok_or(ERR)?.remove("blocked");
                result["summary"] = summary;
                if sent["kind"] == "ask" && sent["acceptedBy"].is_string() {
                    result["acceptedBy"] = sent["acceptedBy"].take();
                    result["acceptedAt"] = sent["acceptedAt"].take();
                }
                return Ok(result);
            }
            if sent["kind"] != "ask" && sent["kind"] != "decision" {
                return Err("未找到本人发出的问题".into());
            }
            let data: Option<String> = tx
                .query_row(
                    crate::messages::sql("sessionReply")?,
                    params![project, actor, id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|_| ERR)?;
            if let Some(data) = data {
                result["status"] = json!("answered");
                result["response"] = serde_json::from_str(&data).map_err(|_| ERR)?;
                Ok(result)
            } else {
                let cancelled:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM deliveries WHERE project=? AND id=? AND target=? AND state='cancelled')",params![project,id,sent["to"].as_str()],|r|r.get(0)).map_err(|_|ERR)?;
                Ok(json!({"status":if cancelled{"cancelled"}else{"waiting"}}))
            }
        }
        "attachment" => {
            let space = key("spaceId")?;
            if !allowed(space) {
                return Err(FILE.into());
            }
            let (data, content): (String, String) = tx
                .query_row(
                    "SELECT json_extract(m.data,'$.attachment'),f.content FROM messages m
                 JOIN deliveries d USING(project,id) JOIN message_files f USING(project,id)
                 WHERE m.project=? AND m.id=? AND d.target=? AND d.state IN ('delivered','read')
                 AND json_extract(m.data,'$.spaceId')=?",
                    params![project, key("id")?, actor, space],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|_| FILE)?;
            let mut file: Value = serde_json::from_str(&data).map_err(|_| FILE)?;
            file.as_object_mut()
                .ok_or(FILE)?
                .insert("content".into(), Value::String(content));
            Ok(file)
        }
        "read" => {
            let space = p["space"].as_str();
            if space.is_some_and(|s| !allowed(s)) || space.is_some() != p["message"].is_string() {
                return Err(DENIED.into());
            }
            tx.execute("INSERT INTO tool_reads(project,actor,at,source,path,version,message,space) VALUES(?,?,?,?,?,?,?,?)",
                params![project,actor,now(),p["source"].as_str(),key("path")?,key("version")?,p["message"].as_str(),space]).map_err(|_|ERR)?;
            if let Some(id) = p["questionId"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 100)
            {
                // An absent or unrelated question cannot prevent a legitimate
                // read, grant access, or tell the requester whether an id exists.
                tx.execute(
                    crate::messages::sql("linkQuestionRead")?,
                    params![tx.last_insert_rowid(), id],
                )
                .map_err(|_| ERR)?;
            }
            tx.execute("DELETE FROM tool_reads WHERE rowid IN (SELECT rowid FROM tool_reads WHERE project=? AND actor=? ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 100)",params![project,actor]).map_err(|_|ERR)?;
            tx.commit().map_err(|_| ERR)?;
            Ok(json!(true))
        }
        "record" => {
            // Never credit an operator preview, a broadcast without a mention,
            // or a reply delivered to a different participant.
            if !p["ids"].is_array() {
                return Err(DENIED.into());
            }
            let count=tx.execute("INSERT OR IGNORE INTO session_fetches(project,id,target,fetchedAt)
            SELECT d.project,d.id,d.target,? FROM deliveries d JOIN messages m USING(project,id)
            WHERE d.project=? AND d.target=? AND d.id IN (SELECT value FROM json_each(?))
            AND d.state IN ('read','delivered')
            AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each(?))
            AND ((json_extract(m.data,'$.kind') IN ('ask','reply') AND json_extract(m.data,'$.to')=d.target)
            OR (json_extract(m.data,'$.to')='*' AND json_extract(m.data,'$.kind') IN ('post','reply')
              AND (EXISTS (SELECT 1 FROM json_each(m.data,'$.mentions') WHERE value=d.target)
                OR EXISTS (SELECT 1 FROM discussion_handoffs h WHERE h.project=m.project AND h.id=m.id AND h.target=d.target))))",
            params![now(),project,actor,p["ids"].to_string(),spaces]).map_err(|_|ERR)?;
            tx.commit().map_err(|_| ERR)?;
            Ok(json!(count > 0))
        }
        _ => Err(DENIED.into()),
    }
}

#[test]
fn actor_scope_replies_and_revocation() {
    let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&home).unwrap();
    crate::store::initialize(&home).unwrap();
    let db = crate::store::open(&home).unwrap();
    db.execute(
        "INSERT INTO projects VALUES('p',?)",
        [
            json!({"agents":[{"id":"me","spaceIds":["s"]},{"id":"other","spaceIds":["s"]}]})
                .to_string(),
        ],
    )
    .unwrap();
    let call = |kind: &str| {
        run(
            &home,
            &json!({"kind":kind,"actor":"me","projectId":"p","id":"q"}),
        )
    };
    let add = |id: &str, from: &str, to: &str, kind: &str, state: &str, space: &str| {
        let parent = if kind == "reply" { Some("q") } else { None };
        db.execute("INSERT INTO messages VALUES('p',?,?)",params![id,json!({"id":id,"body":"private","kind":kind,"to":to,"from":from,"parentId":parent,"spaceId":space}).to_string()]).unwrap();
        db.execute(
            "INSERT INTO deliveries VALUES('p',?,?,?)",
            params![id, to, state],
        )
        .unwrap();
    };
    add("q", "me", "other", "ask", "delivered", "s");
    assert_eq!(call("reply").unwrap()["status"], "waiting");
    let query = |ids: Value| {
        run(
            &home,
            &json!({"kind":"record","actor":"me","projectId":"p","ids":ids}),
        )
        .unwrap()
        .as_bool()
        .unwrap()
    };
    add("other-space", "other", "me", "reply", "delivered", "else");
    add("cancelled", "other", "me", "reply", "cancelled", "s");
    add("follow", "me", "other", "reply", "delivered", "s");
    assert!(!query(json!(["q", "other-space", "cancelled", "follow"])));
    assert_eq!(call("reply").unwrap()["status"], "waiting");
    add("r1", "other", "me", "reply", "delivered", "s");
    add("r2", "other", "me", "reply", "read", "s");
    assert!(query(json!(["r1", "r2"])));
    assert!(!query(json!(["r1", "r2"])));
    let answer = call("reply").unwrap();
    assert_eq!(answer["answerId"], "r1");
    assert_eq!(answer["response"]["id"], "r2");
    let status = call("status").unwrap();
    assert_eq!(status["latestAnswerId"], "r2");
    assert_eq!(status["summary"]["delivered"], 1);
    assert!(status.get("body").is_none() && status.get("recipients").is_none());
    let inbox = || {
        run(
            &home,
            &json!({"kind":"inbox","actor":"me","projectId":"p","spaceIds":["s"]}),
        )
    };
    assert_eq!(inbox().unwrap().as_array().unwrap().len(), 1);
    assert!(run(
        &home,
        &json!({"kind":"status","actor":"other","projectId":"p","id":"q"})
    )
    .is_err());
    db.execute(
        "UPDATE projects SET data=json_set(data,'$.agents[0].paused',1)",
        [],
    )
    .unwrap();
    assert!(call("reply").is_err() && inbox().is_err());
    drop(db);
    std::fs::remove_dir_all(home).unwrap();
}
