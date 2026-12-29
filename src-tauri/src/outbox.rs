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
        receipts.push(
            json!({"packet":packet,"attempts":n,"delay":if confirmed && n<7 {delay(n)} else {0}}),
        );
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
            json!({"packet":packet,"data":data,"attempts":attempts,"delay":delay(attempts)});
        if !msg["attachment"].is_null() {
            entry["fileText"] =
                json!(files.query_row(params![project, id], |r| r.get::<_, String>(0))?);
        }
        messages.push(entry);
    }
    Ok(json!({"receipts":receipts,"messages":messages}))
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
    assert_eq!(initial["receipts"][0]["delay"], 2000);
    let retry = run(50);
    assert_eq!(retry["messages"].as_array().unwrap().len(), 2);
    assert!(retry["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["delay"] == 120000));
    db.execute_batch("UPDATE deliveries SET state='delivered' WHERE id='first'; UPDATE receipt_queue SET attempts=7;").unwrap();
    let next = run(51);
    assert_eq!(next["receipts"][0]["delay"], 0);
    assert!(next["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["data"].as_str().unwrap().contains("second")));
}
