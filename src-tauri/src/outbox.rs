//! Read a consistent outbound batch without holding a write lock during I/O.
//! A batch is a proposal. The owner validates it before sending and records only
//! frames accepted by the current connection.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

const MESSAGES: &str = include_str!("../../gateway/pending.sql");
const RECEIPTS: &str = include_str!("../../gateway/receipts.sql");
const ERROR: &str = "无法读取待发送消息，将自动重试";

fn delay(n: u32) -> u32 {
    (2000 << n.min(6)).min(120000)
}

pub fn prepare(home: &Path, request: &Value) -> Result<Value, String> {
    let project = request["project"].as_str().ok_or(ERROR)?;
    let now = request["now"]
        .as_i64()
        .filter(|v| (0..=9_007_199_254_740_991).contains(v))
        .ok_or(ERROR)?;
    let routes = request["routes"].as_array().ok_or(ERROR)?;
    let paused = request["receiptOnly"].as_array().ok_or(ERROR)?;
    let mut db = Connection::open_with_flags(
        home.join("workspace.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| ERROR)?;
    db.busy_timeout(Duration::from_secs(3)).map_err(|_| ERROR)?;
    let tx = db.transaction().map_err(|_| ERROR)?;
    batch(&tx, project, now, routes, paused).map_err(|_| ERROR.into())
}

fn batch(
    db: &Connection,
    project: &str,
    now: i64,
    routes: &[Value],
    paused: &[Value],
) -> rusqlite::Result<Value> {
    let mut receipts = Vec::new();
    let mut messages = Vec::new();
    let all = Value::Array(routes.iter().chain(paused).cloned().collect()).to_string();
    let mut stmt = db.prepare(RECEIPTS)?;
    let mut rows = stmt.query(params![all, project, now, now + 125000, 16])?;
    while let Some(row) = rows.next()? {
        let n: u32 = row.get("attempts")?;
        let confirmed: bool = row.get("wantsConfirm")?;
        let mut packet = json!({"type":"receipt","id":row.get::<_,String>("id")?,
            "from":row.get::<_,String>("source")?,"to":row.get::<_,String>("target")?,
            "spaceId":row.get::<_,String>("space")?,"read":row.get::<_,bool>("isRead")?,
            "wantConfirm":confirmed});
        if let Some(id) = row.get::<_, Option<String>>("acceptedBy")? {
            packet["acceptedBy"] = json!(id);
        }
        receipts.push(json!({"packet":packet,"due":row.get::<_,i64>("nextAt")?,"attempts":n}));
    }
    let mut stmt = db.prepare(MESSAGES)?;
    let mut rows = stmt.query(params![
        json!(routes).to_string(),
        project,
        project,
        now,
        now + 125000,
        20
    ])?;
    let mut files = db.prepare("SELECT content FROM message_files WHERE project=? AND id=?")?;
    let mut audiences = db.prepare("SELECT addresses FROM audiences WHERE project=? AND id=?")?;
    while let Some(row) = rows.next()? {
        let id: String = row.get("id")?;
        let data: String = row.get("data")?;
        let attempts: u32 = row.get("attempts")?;
        let msg: Value = serde_json::from_str(&data).map_err(|_| rusqlite::Error::InvalidQuery)?;
        if msg["id"] != id {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let mut packet = json!({"type":"message","from":msg["from"],"spaceId":msg["spaceId"],
            "to":row.get::<_,String>("target")?,"wantConfirm":true});
        if msg["kind"] == "post" {
            if let Some(raw) = audiences
                .query_row(params![project, id], |r| r.get::<_, String>(0))
                .optional()?
            {
                packet["audience"] =
                    serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
            }
        }
        // Preserve the original JS field order for duplicate checks on legacy peers.
        let mut entry =
            json!({"packet":packet,"data":data,"due":row.get::<_,i64>("due")?,"attempts":attempts});
        if !msg["attachment"].is_null() {
            entry["fileText"] =
                json!(files.query_row(params![project, id], |r| r.get::<_, String>(0))?);
        }
        messages.push(entry);
    }
    Ok(json!({"receipts":receipts,"messages":messages}))
}

// A write may race a manual retry, read marker, reconnect or cancellation.
// Only advance the exact queue state from which the accepted frames came.
fn record(
    db: &mut Connection,
    project: &str,
    now: i64,
    entries: &[Value],
) -> rusqlite::Result<usize> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut changed = 0;
    for entry in entries {
        let invalid = || rusqlite::Error::InvalidQuery;
        let key = entry["id"].as_str().ok_or_else(invalid)?;
        let target = entry["to"].as_str().ok_or_else(invalid)?;
        let attempts = u32::try_from(entry["attempts"].as_u64().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        let due = entry["due"].as_i64().ok_or_else(invalid)?;
        let next = now + i64::from(delay(attempts));
        match entry["type"].as_str() {
            Some("message") => {
                changed+=tx.execute("INSERT INTO delivery_meta(project,id,target,attempts,lastAttemptAt,nextAttemptAt,updatedAt)
                    SELECT project,id,target,1,?1,?2,?1 FROM deliveries
                    WHERE project=?3 AND id=?4 AND target=?5 AND state='queued'
                    ON CONFLICT(project,id,target) DO UPDATE SET
                    attempts=?6+1,lastAttemptAt=?1,nextAttemptAt=?2,updatedAt=?1
                    WHERE coalesce(attempts,0)=?6 AND coalesce(nextAttemptAt,0)=?7",
                    params![now,next,project,key,target,attempts,due])?;
            }
            Some("receipt") => {
                let source = entry["from"].as_str().ok_or_else(invalid)?;
                let space = entry["spaceId"].as_str().ok_or_else(invalid)?;
                let read = entry["read"].as_bool().ok_or_else(invalid)?;
                let wants = entry["wantConfirm"].as_bool().ok_or_else(invalid)?;
                let accepted = entry["acceptedBy"].as_str();
                let filter="WHERE project=?1 AND id=?2 AND source=?3 AND target=?4 AND space=?5
                    AND isRead=?6 AND wantsConfirm=?7 AND attempts=?8 AND nextAt=?9
                    AND EXISTS(SELECT 1 FROM messages WHERE project=?1 AND id=?2 AND json_extract(data,'$.acceptedBy') IS ?10)";
                if wants && attempts < 7 {
                    changed += tx.execute(
                        &format!(
                            "UPDATE receipt_queue SET attempts=attempts+1,nextAt=?11 {filter}"
                        ),
                        params![
                            project, key, source, target, space, read, wants, attempts, due,
                            accepted, next
                        ],
                    )?;
                } else {
                    changed += tx.execute(
                        &format!("DELETE FROM receipt_queue {filter}"),
                        params![
                            project, key, source, target, space, read, wants, attempts, due,
                            accepted
                        ],
                    )?;
                }
            }
            _ => return Err(invalid()),
        }
    }
    tx.commit()?;
    Ok(changed)
}

pub fn commit(home: &Path, p: &Value) -> Result<Value, String> {
    const FAIL: &str = "无法保存消息投递状态";
    let project = p["project"].as_str().ok_or(FAIL)?;
    let now = p["now"]
        .as_i64()
        .filter(|v| (0..=9_007_199_254_740_991).contains(v))
        .ok_or(FAIL)?;
    let entries = p["entries"]
        .as_array()
        .filter(|a| a.len() <= 36)
        .ok_or(FAIL)?;
    let mut db = crate::store::open(home).map_err(|_| FAIL)?;
    record(&mut db, project, now, entries)
        .map(|n| json!(n))
        .map_err(|_| FAIL.into())
}

#[test]
fn paused_receipts_member_binding_and_order() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../../gateway/schema.sql"))
        .unwrap();
    let routes = [json!(["a", "s", null]), json!(["b", "s", "member"])];
    let paused = [json!(["paused", "s", null])];
    let run = |now| batch(&db, "p", now, &routes, &paused).unwrap();
    for id in ["first", "second", "wrong", "paused", "post"] {
        let mut msg = json!({"id":id,"from":"a","spaceId":"s","to":"b","kind":"ask"});
        match id {
            "first" | "second" => {
                msg["kind"] = json!("answer");
                msg["parentId"] = json!("question");
            }
            "paused" => msg["from"] = json!("paused"),
            "post" => {
                msg["kind"] = json!("post");
                msg["to"] = json!("*");
                msg["attachment"] = json!({"name":"demo.md"});
            }
            _ => {}
        }
        db.execute(
            "INSERT INTO messages VALUES('p',?,?)",
            params![id, msg.to_string()],
        )
        .unwrap();
        db.execute("INSERT INTO deliveries VALUES('p',?,'b','queued')", [id])
            .unwrap();
    }
    db.execute_batch(r#"
        INSERT INTO audiences VALUES('p','post','["a","b"]');
        INSERT INTO message_files VALUES('p','post','📝');
        INSERT INTO delivery_meta(project,id,target,binding) VALUES('p','wrong','b','{"memberId":"other"}');
        INSERT INTO delivery_meta(project,id,target,attempts,nextAttemptAt) VALUES('p','first','b',6,50);
        INSERT INTO receipt_queue(project,id,source,target,space,wantsConfirm,isRead)
          VALUES('p','paused','paused','b','s',1,1);
    "#).unwrap();
    let initial = run(1);
    assert_eq!(initial["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        initial["messages"][0]["packet"]["audience"],
        json!(["a", "b"])
    );
    assert_eq!(initial["messages"][0]["fileText"], "📝");
    assert_eq!(initial["receipts"][0]["packet"]["read"], true);
    assert_eq!(initial["receipts"][0]["due"], 0);
    let retry = run(50);
    assert_eq!(retry["messages"].as_array().unwrap().len(), 2);
    assert!(retry["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["due"] == 50));
    db.execute_batch("UPDATE deliveries SET state='delivered' WHERE id='first'; UPDATE receipt_queue SET attempts=7;").unwrap();
    let next = run(51);
    assert_eq!(next["receipts"][0]["attempts"], 7);
    assert!(next["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["data"].as_str().unwrap().contains("second")));
}

#[test]
fn stale_batch_cannot_reset_queue() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../../gateway/schema.sql"))
        .unwrap();
    db.execute_batch(r#"
        INSERT INTO messages VALUES('p','q','{"id":"q"}');
        INSERT INTO deliveries VALUES('p','q','b','queued');
        INSERT INTO delivery_meta(project,id,target,attempts,nextAttemptAt) VALUES('p','q','b',6,50);
        INSERT INTO receipt_queue(project,id,source,target,space,wantsConfirm,isRead)
          VALUES('p','q','a','b','s',1,0);
    "#).unwrap();
    let mut msg = json!({"type":"message","to":"b","id":"q","attempts":6,"due":50});
    let mut ack = json!({"type":"receipt","to":"b","id":"q","from":"a","spaceId":"s","read":false,"wantConfirm":true,"attempts":0,"due":0});
    let batch = [msg.clone(), ack.clone()];
    assert_eq!(record(&mut db, "p", 100, &batch).unwrap(), 2);
    assert_eq!(record(&mut db, "p", 100, &batch).unwrap(), 0);
    let state: (i64, i64) = db
        .query_row(
            "SELECT nextAttemptAt,nextAt FROM delivery_meta JOIN receipt_queue USING(project,id)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(state, (120100, 2100));
    msg["attempts"] = json!(7);
    msg["due"] = json!(120100);
    ack["attempts"] = json!(1);
    ack["due"] = json!(2100);
    db.execute_batch(
        "UPDATE delivery_meta SET nextAttemptAt=-1; UPDATE receipt_queue SET isRead=1",
    )
    .unwrap();
    assert_eq!(
        record(&mut db, "p", 101, &[msg.clone(), ack.clone()]).unwrap(),
        0
    );
    db.execute_batch("UPDATE deliveries SET state='cancelled'; UPDATE receipt_queue SET attempts=7; UPDATE messages SET data=json_set(data,'$.acceptedBy','a')").unwrap();
    msg["due"] = json!(-1);
    ack["read"] = json!(true);
    ack["attempts"] = json!(7);
    assert_eq!(record(&mut db, "p", 102, &[msg, ack.clone()]).unwrap(), 0);
    ack["acceptedBy"] = json!("a");
    assert_eq!(record(&mut db, "p", 103, &[ack]).unwrap(), 1);
    let pending: i64 = db
        .query_row("SELECT count(*) FROM receipt_queue", [], |r| r.get(0))
        .unwrap();
    assert_eq!(pending, 0);
}

// Manual edits may arrive after a read receipt or a new follow-up has committed.
// Re-check the entire selection under one write lock before changing any recipient.
pub fn edit(home: &Path, p: &Value) -> Result<Value, String> {
    let mut db = crate::store::open(home).map_err(|_| "无法打开本地投递队列")?;
    change(&mut db, p).map_err(String::from)
}

fn change(db: &mut Connection, p: &Value) -> Result<Value, &'static str> {
    const FAIL: &str = "未能修改投递队列，请重试";
    let project = p["project"].as_str().ok_or(FAIL)?;
    let id = p["id"].as_str().ok_or(FAIL)?;
    let targets = p["targets"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or(FAIL)?;
    let now = p["now"].as_i64().filter(|t| *t >= 0).ok_or(FAIL)?;
    let cancel = match p["action"].as_str() {
        Some("cancel") => true,
        Some("retry") => false,
        _ => return Err(FAIL),
    };
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| FAIL)?;
    for target in targets {
        let target = target.as_str().ok_or(FAIL)?;
        let key = params![project, id, target];
        let root = tx
            .query_row(
                "SELECT json_extract(m.data,'$.parentId') IS NULL
           FROM deliveries d JOIN messages m USING(project,id)
           WHERE d.project=? AND d.id=? AND d.target=? AND d.state='queued'",
                key,
                |row| row.get::<_, bool>(0),
            )
            .optional()
            .map_err(|_| FAIL)?
            .ok_or("投递状态已变化，请刷新后重试")?;
        if cancel {
            if root && tx.query_row("SELECT EXISTS(SELECT 1 FROM messages m INDEXED BY message_thread
                JOIN deliveries d USING(project,id)
                WHERE m.project=? AND json_extract(m.data,'$.parentId')=? AND d.target=? AND d.state='queued')",
                key,|r| r.get::<_,bool>(0)).map_err(|_|FAIL)? {
                return Err("请先停止向同一收件人投递待发送的补充消息");
            }
            tx.execute(
                "UPDATE deliveries SET state='cancelled' WHERE project=? AND id=? AND target=?",
                key,
            )
            .map_err(|_| FAIL)?;
            tx.execute("UPDATE delivery_meta SET nextAttemptAt=0,updatedAt=?4 WHERE project=?1 AND id=?2 AND target=?3",
                params![project,id,target,now]).map_err(|_|FAIL)?;
        } else {
            tx.execute(
                "INSERT INTO delivery_meta(project,id,target,nextAttemptAt) VALUES(?,?,?,-1)
                ON CONFLICT(project,id,target) DO UPDATE SET nextAttemptAt=-1",
                key,
            )
            .map_err(|_| FAIL)?;
        }
    }
    tx.commit().map_err(|_| FAIL)?;
    Ok(json!(true))
}

#[test]
fn manual_edits_are_atomic_and_preserve_receipts() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../../gateway/schema.sql"))
        .unwrap();
    db.execute_batch(r#"
        INSERT INTO messages VALUES('p','m','{}'),('p','child','{"parentId":"m"}');
        INSERT INTO deliveries VALUES('p','m','a','queued'),('p','m','b','queued'),
          ('p','child','b','queued'),('p','m','c','read'),('other','m','a','queued');
        INSERT INTO delivery_meta(project,id,target,attempts,nextAttemptAt) VALUES('p','m','a',5,700);
    "#).unwrap();
    let req = |op: &str, id: &str, targets: &[&str]| json!({"project":"p","action":op,"id":id,"targets":targets,"now":99});
    change(&mut db, &req("retry", "m", &["a", "b"])).unwrap();
    assert!(change(&mut db, &req("cancel", "m", &["a", "b"]))
        .unwrap_err()
        .contains("补充"));
    assert!(change(&mut db, &req("retry", "m", &["c"])).is_err());
    assert!(change(&mut db, &req("cancel", "m", &["a", "c"])).is_err());
    let meta = |db: &Connection| {
        db.query_row(
            "SELECT attempts,nextAttemptAt FROM delivery_meta WHERE target='a'",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
        .unwrap()
    };
    assert_eq!(meta(&db), (5, -1));
    change(&mut db, &req("cancel", "child", &["b"])).unwrap();
    change(&mut db, &req("cancel", "m", &["a", "b"])).unwrap();
    assert_eq!(meta(&db), (5, 0));
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM deliveries WHERE state='cancelled' AND project='p'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        3
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM deliveries WHERE state='queued' AND project='other'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}
