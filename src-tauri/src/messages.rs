//! Operator-only local reads. Agent tools have narrower visibility and must
//! never call this API. Every query is bound to the selected project and space.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

const ROWS: &str = include_str!("../../gateway/message-rows.sql");
const ERROR: &str = "无法读取项目消息";
fn rows(db: &Connection, clause: &str, args: impl rusqlite::Params) -> Result<Vec<Value>, String> {
    let mut query = db.prepare(&format!("{ROWS} {clause}")).map_err(|_| ERROR)?;
    let mut cursor = query.query(args).map_err(|_| ERROR)?;
    let mut out = Vec::new();
    while let Some(row) = cursor.next().map_err(|_| ERROR)? {
        let parse = |col: usize| -> Result<Value, String> {
            let text: String = row.get(col).map_err(|_| ERROR)?;
            serde_json::from_str(&text).map_err(|_| ERROR.into())
        };
        let mut msg = parse(0)?;
        if !msg.is_object() {
            return Err(ERROR.into());
        }
        let mut delivery = parse(3)?;
        if delivery["blocked"] == 0 {
            delivery.as_object_mut().ok_or(ERROR)?.remove("blocked");
        }
        if msg["status"].as_str().unwrap_or("").is_empty() {
            let state = ["queued", "delivered", "read", "cancelled"]
                .into_iter()
                .find(|s| delivery[*s].as_i64().unwrap_or(0) > 0)
                .unwrap_or("delivered");
            msg["status"] = json!(state);
        }
        msg["delivery"] = delivery;
        if !matches!(row.get_ref(1), Ok(rusqlite::types::ValueRef::Null)) {
            let Value::Object(answer) = parse(1)? else {
                return Err(ERROR.into());
            };
            msg.as_object_mut().ok_or(ERROR)?.extend(answer);
        }
        if let Some(time) = row
            .get::<_, Option<i64>>(2)
            .map_err(|_| ERROR)?
            .filter(|t| *t != 0)
        {
            msg["sessionFetchedAt"] = json!(time)
        }
        out.push(msg)
    }
    Ok(out)
}

pub fn read(home: &Path, p: &Value) -> Result<Value, String> {
    let field = |name: &str| p[name].as_str().ok_or("请核对项目和空间");
    let project = field("projectId")?;
    let space = field("spaceId")?;
    let mut conn = Connection::open_with_flags(
        home.join("workspace.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| ERROR)?;
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| ERROR)?;
    let tx = conn.transaction().map_err(|_| ERROR)?;
    let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM projects p,json_each(p.data,'$.spaces') s WHERE p.id=? AND json_extract(s.value,'$.id')=?)",params![project,space],|r|r.get(0)).map_err(|_|ERROR)?;
    if !exists {
        return Err("空间不存在".into());
    }
    match field("kind")? {
        "history" => {
            let limit = p["limit"]
                .as_i64()
                .filter(|n| (1..=250).contains(n))
                .ok_or("每页限 1 至 250 条消息")?;
            let before = if p["before"].is_null() {
                i64::MAX
            } else {
                tx.query_row("SELECT rowid FROM messages WHERE project=? AND id=? AND json_extract(data,'$.spaceId')=?",params![project,field("before")?,space],|r|r.get(0)).optional().map_err(|_|ERROR)?.unwrap_or(0)
            };
            let mut items = rows(
                &tx,
                "AND json_extract(data,'$.spaceId')=? AND rowid<? ORDER BY rowid DESC LIMIT ?",
                params![project, space, before, limit + 1],
            )?;
            let more = items.len() > limit as usize;
            items.truncate(limit as usize);
            items.reverse();
            Ok(json!({"items":items,"hasMore":more}))
        }
        "thread" => {
            let root:Option<String>=tx.query_row("SELECT coalesce(json_extract(data,'$.parentId'),id) FROM messages WHERE project=? AND id=? AND json_extract(data,'$.spaceId')=?",params![project,field("id")?,space],|r|r.get(0)).optional().map_err(|_|ERROR)?;
            let Some(id) = root else {
                return Ok(json!({"items":[]}));
            };
            let mut items=rows(&tx,"AND id=? AND json_extract(data,'$.spaceId')=? AND json_extract(data,'$.parentId') IS NULL",params![project,id,space])?;
            if !items.is_empty() {
                items.extend(rows(&tx,"AND json_extract(data,'$.parentId')=? AND json_extract(data,'$.spaceId')=? ORDER BY rowid",params![project,id,space])?);
            }
            Ok(json!({"items":items}))
        }
        "attachment" => {
            let pair:Option<(String,String)>=tx.query_row("SELECT json_extract(m.data,'$.attachment'),f.content FROM messages m JOIN message_files f USING(project,id) WHERE m.project=? AND m.id=? AND json_extract(m.data,'$.spaceId')=?",params![project,field("id")?,space],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(|_|ERROR)?;
            let Some((meta, content)) = pair else {
                return Ok(Value::Null);
            };
            let mut file: Value = serde_json::from_str(&meta).map_err(|_| ERROR)?;
            if !file.is_object() {
                return Err(ERROR.into());
            }
            file["content"] = Value::String(content);
            Ok(file)
        }
        _ => Err("不支持的读取操作".into()),
    }
}
