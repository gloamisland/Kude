//! Operator-only read API. The agent view shares row decoding, with a separate
//! actor and grant predicate and an explicit allowlist of returned fields.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

const ROWS: &str = include_str!("../../gateway/message-rows.sql");
const ERROR: &str = "无法读取项目消息";
pub(crate) fn rows(
    db: &Connection,
    clause: &str,
    args: impl rusqlite::Params,
) -> Result<Vec<Value>, String> {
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
    let kind = field("kind")?;
    let mut conn = Connection::open_with_flags(
        home.join("workspace.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| ERROR)?;
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| ERROR)?;
    let tx = conn.transaction().map_err(|_| ERROR)?;
    if kind == "snapshot" {
        return snapshot(&tx, project, p);
    }
    if matches!(
        kind,
        "activity" | "exchanges" | "searchMessages" | "inboxAnswerMatches"
    ) {
        return operator(&tx, project, kind, p);
    }
    let space = field("spaceId")?;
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

// These statements are also used by the standalone server. Only the fixed
// operator query names below can reach the desktop database.
pub(crate) fn sql(name: &str) -> Result<&'static str, String> {
    include_str!("../../gateway/operator.sql")
        .split("-- @")
        .find_map(|part| {
            let (key, stmt) = part.split_once('\n')?;
            (key.trim() == name).then_some(stmt.trim())
        })
        .ok_or(ERROR.into())
}
fn select(db: &Connection, name: &str, args: impl rusqlite::Params) -> Result<Vec<Value>, String> {
    use rusqlite::types::ValueRef;
    let mut stmt = db.prepare(sql(name)?).map_err(|_| ERROR)?;
    let mut cursor = stmt.query(args).map_err(|_| ERROR)?;
    let mut items = Vec::new();
    while let Some(row) = cursor.next().map_err(|_| ERROR)? {
        let mut item = json!({});
        for (idx, col) in row.as_ref().column_names().iter().enumerate() {
            item[*col] = match row.get_ref(idx).map_err(|_| ERROR)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Text(t) => json!(std::str::from_utf8(t).map_err(|_| ERROR)?),
                _ => return Err(ERROR.into()),
            };
        }
        items.push(item);
    }
    Ok(items)
}
fn ids(items: &[Value], fields: &[&str]) -> String {
    let mut result = Vec::new();
    for item in items {
        for &field in fields {
            if let Some(v) = item[field].as_str() {
                result.push(v)
            }
        }
    }
    json!(result).to_string()
}
fn snapshot(tx: &Connection, project: &str, p: &Value) -> Result<Value, String> {
    let actors = p["actors"].to_string();
    let human = p["human"].as_str().ok_or(ERROR)?;
    let mut messages = rows(tx, "ORDER BY rowid DESC LIMIT 1000", params![project])?;
    messages.reverse();
    let open = rows(
        tx,
        sql("openItems")?,
        params![project, project, actors, project, actors, project, human, project, actors],
    )?;
    let answered = rows(tx, sql("answered")?, params![project, actors, project])?;
    let counts = |key, params: &[&dyn rusqlite::ToSql]| -> Result<Value, String> {
        let mut o = json!({});
        for r in select(tx, key, params)? {
            o[r["space"].as_str().ok_or(ERROR)?] = r["n"].clone();
        }
        Ok(o)
    };
    let spaces = counts("spaceCounts", &[&project])?;
    let unread = counts(
        "unread",
        &[&p["positions"].to_string(), &project, &project, &human],
    )?;
    let mut pending = json!({});
    let mut query = tx.prepare(sql("inboxCount")?).map_err(|_| ERROR)?;
    for a in p["agents"].as_array().ok_or(ERROR)? {
        let id = a["id"].as_str().ok_or(ERROR)?;
        let n: i64 = query
            .query_row(params![project, id, 1, a["spaceIds"].to_string()], |row| {
                row.get(0)
            })
            .map_err(|_| ERROR)?;
        pending[id] = json!(n);
    }
    Ok(
        json!({"messages":messages,"open":open,"answered":answered,"counts":spaces,"unread":unread,"pending":pending,"settings":crate::store::settings(tx,Some(project))?}),
    )
}

fn operator(tx: &Connection, project: &str, kind: &str, p: &Value) -> Result<Value, String> {
    let actor = p["actor"].as_str().unwrap_or_default();
    let spaces = p["spaces"].to_string();
    let query = p["query"].as_str().unwrap_or_default();
    let needle = query.to_lowercase();
    if matches!(kind, "exchanges" | "searchMessages") {
        use rusqlite::functions::FunctionFlags;
        tx.create_scalar_function(
            "fold_case",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |args| {
                Ok(args
                    .get::<Option<String>>(0)?
                    .unwrap_or_default()
                    .to_lowercase())
            },
        )
        .map_err(|_| ERROR)?;
    }
    match kind {
        "activity" => {
            let mut items = select(
                tx,
                "activityReads",
                params![project, actor, p["source"].as_str(), spaces],
            )?;
            let spaces_re = regex::Regex::new(r"[\s\u{feff}]+").map_err(|_| ERROR)?;
            for r in select(tx, "activitySent", params![project, actor, spaces])? {
                let msg: Value =
                    serde_json::from_str(r["data"].as_str().ok_or(ERROR)?).map_err(|_| ERROR)?;
                let raw = msg["body"]
                    .as_str()
                    .unwrap_or_default()
                    .chars()
                    .take(96)
                    .collect::<String>();
                let mut event = json!({"message":msg["id"],"kind":msg["kind"],"to":msg["to"],"space":msg["spaceId"],"at":msg["createdAt"],"excerpt":spaces_re.replace_all(&raw," ")});
                if let Some(mentions) = msg.get("mentions") {
                    event["mentions"] = mentions.clone();
                }
                items.push(event);
            }
            items.sort_by_key(|v| std::cmp::Reverse(v["at"].as_i64().unwrap_or(0)));
            Ok(json!({"items":items}))
        }
        "searchMessages" => {
            let mut items = rows(tx, sql("search")?, params![project, needle, needle])?;
            let more = items.len() > 80;
            items.truncate(80);
            if !items.is_empty() {
                for mut r in select(tx, "laterReplies", params![project, ids(&items, &["id"])])? {
                    let hit = r
                        .as_object_mut()
                        .and_then(|o| o.remove("hit"))
                        .ok_or(ERROR)?;
                    if let Some(item) = items.iter_mut().find(|m| m["id"] == hit) {
                        item["laterReply"] = r;
                    }
                }
            }
            Ok(json!({"items":items,"hasMore":more}))
        }
        "inboxAnswerMatches" => {
            let terms = needle
                .split(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>();
            if terms.len() > 32 {
                return Err("请使用不超过 32 个关键词".into());
            }
            let mut answered = rows(
                tx,
                sql("answered")?,
                params![project, p["actors"].to_string(), project],
            )?;
            if let Some(space) = p["spaceId"].as_str().filter(|s| !s.is_empty()) {
                answered.retain(|q| q["spaceId"] == space);
            }
            let answer_ids = ids(&answered, &["answerId", "latestAnswerId"]);
            let mut hits = Vec::new();
            for r in select(tx, "answerBodies", params![project, answer_ids])? {
                let text = format!(
                    "{}\n{}",
                    r["body"].as_str().unwrap_or_default(),
                    r["fileName"].as_str().unwrap_or_default()
                )
                .to_lowercase();
                let indexes = terms
                    .iter()
                    .enumerate()
                    .filter_map(|(i, t)| text.contains(t).then_some(i))
                    .collect::<Vec<_>>();
                if !indexes.is_empty() {
                    hits.push(json!([r["id"], indexes]));
                }
            }
            Ok(Value::Array(hits))
        }
        "exchanges" => {
            let before = p["before"].as_str();
            let start = if before.is_none() { i64::MAX } else { 0 };
            let mut items = rows(
                tx,
                sql("exchanges")?,
                params![
                    project,
                    project,
                    before,
                    start,
                    spaces,
                    actor,
                    actor,
                    query,
                    needle,
                    needle,
                    needle,
                    needle,
                    p["filter"].as_str(),
                    actor,
                    actor,
                    p["human"].as_str(),
                    21
                ],
            )?;
            let more = items.len() > 20;
            items.truncate(20);
            let decisions = items
                .iter()
                .filter(|m| m["kind"] == "decision")
                .map(|m| &m["id"])
                .collect::<Vec<_>>();
            let replies = rows(
                tx,
                sql("answerPreviews")?,
                params![
                    project,
                    project,
                    ids(&items, &["answerId", "latestAnswerId"]),
                    project,
                    json!(decisions).to_string()
                ],
            )?;
            for item in &mut items {
                for (key, field) in [("answerId", "answer"), ("latestAnswerId", "latestAnswer")] {
                    let hit = if item["kind"] == "decision" && key == "answerId" {
                        replies.iter().find(|r| r["parentId"] == item["id"])
                    } else {
                        replies.iter().find(|r| r["id"] == item[key])
                    };
                    if let Some(reply) = hit {
                        let mut out = json!({});
                        for prop in [
                            "from",
                            "body",
                            "attachment",
                            "status",
                            "createdAt",
                            "sessionFetchedAt",
                        ] {
                            if let Some(v) = reply.get(prop) {
                                out[prop] = v.clone()
                            }
                        }
                        item[field] = out;
                    }
                }
            }
            Ok(json!({"items":items,"hasMore":more}))
        }
        _ => Err(ERROR.into()),
    }
}
