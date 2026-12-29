//! Recipient-scoped read models. Permission and delivery checks precede
//! pagination, including on each individual reply. Attachment bytes are never
//! loaded as part of full-text discovery or a thread read.
use super::*;
use sha2::{Digest, Sha256};

const INVALID_QUESTION: &str = "未找到本人发出的定向问题或有效翻页位置，请重新核对空间和身份";
const INVALID_UPDATE: &str = "找不到本会话可查看的空间讨论或翻页位置";

fn scope<'a>(d: &'a Value, space: &Value) -> HashMap<&'a str, &'a Value> {
    array(&d["roster"])
        .iter()
        .filter(|r| {
            r["sample"] != true
                && r["removed"] != true
                && array(&r["spaceIds"]).contains(&space["id"])
        })
        .map(|r| (string(&r["id"]), r))
        .collect()
}
fn visible(alias: &str) -> String {
    format!("{alias}.project=?1 AND json_extract({alias}.data,'$.spaceId')=?2
    AND json_extract({alias}.data,'$.to')='*' AND json_extract({alias}.data,'$.status') IS NOT 'cancelled'
    AND (json_extract({alias}.data,'$.from')=?3 OR (
      json_extract({alias}.data,'$.from') IN (SELECT value FROM json_each(?4))
      AND EXISTS (SELECT 1 FROM deliveries d WHERE d.project={alias}.project AND d.id={alias}.id
      AND d.target=?3 AND d.state IN ('delivered','read'))))")
}
fn hit(alias: &str) -> String {
    format!("(instr(fold_case(json_extract({alias}.data,'$.body')),value)>0 OR instr(fold_case(json_extract({alias}.data,'$.attachment.name')),value)>0)")
}
fn question_query() -> String {
    let answer = |order: &str| {
        format!("(SELECT x.rowid FROM messages x INDEXED BY message_thread
        JOIN deliveries rd ON rd.project=x.project AND rd.id=x.id AND rd.target=json_extract(q.data,'$.from')
        WHERE x.project=q.project AND json_extract(x.data,'$.parentId')=+q.id
        AND json_extract(x.data,'$.kind')='reply' AND json_extract(x.data,'$.spaceId')=json_extract(q.data,'$.spaceId')
        AND json_extract(x.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
        ORDER BY x.rowid {order} LIMIT 1)")
    };
    format!("SELECT q.id,d.target AS \"to\",d.state AS delivery,
        json_extract(q.data,'$.createdAt') AS createdAt,
        json_extract(q.data,'$.acceptedBy') AS acceptedBy,
        json_extract(q.data,'$.ownerHelp') AS ownerHelp,
        json_extract(q.data,'$.body') AS body,
        json_extract(q.data,'$.attachment.name') AS fileName,
        r.id AS replyId,json_extract(r.data,'$.body') AS replyBody,
        json_extract(r.data,'$.attachment.name') AS replyFileName,
        json_extract(r.data,'$.createdAt') AS repliedAt,json_extract(r.data,'$.from') AS repliedBy,
        CASE WHEN r.id IS NOT NULL THEN r.rowid!={} END AS updated
      FROM messages q JOIN deliveries d ON d.project=q.project AND d.id=q.id AND d.target=json_extract(q.data,'$.to')
      LEFT JOIN messages r ON r.rowid={}
      WHERE q.project=?1 AND json_extract(q.data,'$.spaceId')=?2
        AND json_extract(q.data,'$.kind')='ask' AND json_extract(q.data,'$.from')=?3
        AND json_extract(q.data,'$.status') IS NOT 'cancelled'
        AND d.state IN ('queued','delivered','read')
        AND d.target IN (SELECT value FROM json_each(?4))
        AND (r.id IS NULL OR json_extract(r.data,'$.from') IN (SELECT value FROM json_each(?4)))
        AND EXISTS (SELECT 1 FROM json_each(?5) WHERE {} OR {})
      ORDER BY q.rowid DESC LIMIT ?6 OFFSET ?7",answer("ASC"),answer("DESC"),hit("q"),hit("r"))
}
fn updates_query(search: bool) -> String {
    format!("WITH roots AS (
        SELECT m.rowid AS pos,m.id FROM messages m WHERE {}
          AND json_extract(m.data,'$.kind')='post' AND json_extract(m.data,'$.parentId') IS NULL
      ), entries AS (
        SELECT pos AS root,pos FROM roots
        UNION ALL
        SELECT q.pos,r.rowid FROM roots q JOIN messages r INDEXED BY message_thread
          ON json_extract(r.data,'$.parentId')=+q.id
          WHERE {} AND json_extract(r.data,'$.kind')='reply'
      ), hits AS (
        SELECT e.root,max(e.pos) AS latest,count(*)-1 AS replyCount,
          max(e.pos) FILTER (WHERE ?5 IS NULL OR EXISTS (SELECT 1 FROM json_each(?5)
            WHERE {})) AS hit
        FROM entries e JOIN messages m ON m.rowid=e.pos GROUP BY e.root
        HAVING hit IS NOT NULL ORDER BY latest DESC LIMIT ?6 OFFSET ?7
      )
      SELECT q.id,json_extract(q.data,'$.from') AS \"from\",json_extract(q.data,'$.createdAt') AS createdAt,
        json_extract(q.data,'$.body') AS body,h.replyCount,
        json_extract(q.data,'$.attachment.name') AS fileName,
        json_extract(z.data,'$.attachment.name') AS latestFileName,
        json_extract(x.data,'$.attachment.name') AS matchFileName,
        z.id AS latestId,json_extract(z.data,'$.from') AS latestFrom,
        json_extract(z.data,'$.body') AS latestBody,json_extract(z.data,'$.createdAt') AS latestAt,
        x.id AS matchId,json_extract(x.data,'$.body') AS matchBody,json_extract(x.data,'$.from') AS matchFrom
      FROM hits h JOIN messages q ON q.rowid=h.root JOIN messages z ON z.rowid=h.latest
      JOIN messages x ON x.rowid=h.hit ORDER BY h.latest DESC",visible("m"),visible("r"),if search{hit("m")}else{"1".to_string()})
}

// The project context only needs counts. For a full space brief, rank after
// filtering grants and deliveries and then load at most five items per group.
pub fn brief(
    db: &Connection,
    pid: &str,
    actor: &str,
    space: &str,
    peers: &[Value],
    full: bool,
) -> Result<Value> {
    let scope = json!(peers
        .iter()
        .filter(|a| a["sample"] != true
            && a["removed"] != true
            && array(&a["spaceIds"]).iter().any(|s| s == space))
        .map(|a| &a["id"])
        .collect::<Vec<_>>())
    .to_string();
    let tx = db.unchecked_transaction().stored()?;
    let mut pending = rows(
        &tx,
        "SELECT COUNT(*) AS n FROM deliveries d JOIN messages m USING(project,id)
      WHERE project=? AND target=? AND state='delivered' AND json_extract(m.data,'$.spaceId')=?",
        params![pid, actor, space],
    )?;
    let mut result = json!({"pending":pending.pop().ok_or(DB_ERROR)?["n"],"incoming":{"count":0,"items":[]},"awaitingReply":{"count":0,"items":[]},"accepted":0});
    let sql="WITH ranked AS (
      SELECT q.rowid AS pos,d.state,(d.target=?3) AS incoming,
        count(*) OVER (PARTITION BY d.target=?3) AS total,
        count(json_extract(q.data,'$.acceptedBy')) OVER (PARTITION BY d.target=?3) AS accepted,
        row_number() OVER (PARTITION BY d.target=?3 ORDER BY q.rowid DESC) AS n
      FROM messages q JOIN deliveries d ON d.project=q.project AND d.id=q.id AND d.target=json_extract(q.data,'$.to')
      WHERE q.project=?1 AND json_extract(q.data,'$.spaceId')=?2 AND json_extract(q.data,'$.kind')='ask'
        AND json_extract(q.data,'$.status') IS NOT 'cancelled'
        AND ((d.target=?3 AND d.state IN ('delivered','read')) OR (json_extract(q.data,'$.from')=?3 AND d.state IN ('queued','delivered','read')))
        AND (CASE WHEN d.target=?3 THEN json_extract(q.data,'$.from') ELSE d.target END) IN (SELECT value FROM json_each(?4))
        AND NOT EXISTS (SELECT 1 FROM messages r INDEXED BY message_thread
          JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id AND rd.target=json_extract(q.data,'$.from')
          WHERE r.project=q.project AND json_extract(r.data,'$.parentId')=+q.id AND json_extract(r.data,'$.kind')='reply'
            AND json_extract(r.data,'$.spaceId')=?2 AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled')
      )
      SELECT m.id,json_extract(m.data,'$.from') AS \"from\",json_extract(m.data,'$.to') AS \"to\",
        json_extract(m.data,'$.createdAt') AS createdAt,substr(json_extract(m.data,'$.body'),1,220) AS excerpt,
        json_extract(m.data,'$.acceptedBy') AS acceptedBy,json_extract(m.data,'$.acceptedAt') AS acceptedAt,
        json_extract(m.data,'$.ownerHelp') AS ownerHelp,r.state,r.incoming,r.accepted,r.total
      FROM ranked r JOIN messages m ON m.rowid=r.pos WHERE r.n<=?5 ORDER BY r.pos DESC";
    for mut item in rows(
        &tx,
        sql,
        params![pid, space, actor, scope, if full { 5 } else { 1 }],
    )? {
        let incoming = item["incoming"] == 1;
        let key = if incoming {
            "incoming"
        } else {
            "awaitingReply"
        };
        result[key]["count"] = item["total"].clone();
        if incoming {
            result["accepted"] = item["accepted"].clone();
        }
        if full {
            let fields = item.as_object_mut().ok_or(DB_ERROR)?;
            for k in ["incoming", "total", "accepted"] {
                fields.remove(k);
            }
            if !incoming {
                fields.remove("ownerHelp");
            }
            result[key]["items"]
                .as_array_mut()
                .ok_or(DB_ERROR)?
                .push(item);
        }
    }
    if full {
        let mut posts = Vec::new();
        let excerpt = |v: &Value| {
            String::from_utf16_lossy(&string(v).encode_utf16().take(220).collect::<Vec<_>>())
        };
        for row in rows(
            &tx,
            &updates_query(false),
            params![pid, space, actor, scope, Option::<String>::None, 5, 0],
        )? {
            let latest=(row["replyCount"]!=0).then(||json!({"id":row["latestId"],"from":row["latestFrom"],"createdAt":row["latestAt"],"excerpt":excerpt(&row["latestBody"])}));
            posts.push(json!({"id":row["id"],"from":row["from"],"to":"*","createdAt":row["createdAt"],"excerpt":excerpt(&row["body"]),"replyCount":row["replyCount"],"latestReply":latest}));
        }
        result["recentPosts"] = Value::Array(posts);
        result.as_object_mut().ok_or(DB_ERROR)?.remove("accepted");
    }
    Ok(result)
}

fn preview(mut item: Value, body: &Value, file: &Value, words: &[String]) -> Value {
    let body = string(body);
    let lower = body.to_lowercase();
    let pos = words
        .iter()
        .find_map(|word| lower.find(word))
        .map_or(0, |pos| lower[..pos].encode_utf16().count());
    let units = body.encode_utf16().collect::<Vec<_>>();
    let start = pos.saturating_sub(60).min(units.len());
    let end = (start + 340).min(units.len());
    item["excerpt"] = json!(format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        String::from_utf16_lossy(&units[start..end]),
        if end < units.len() { "…" } else { "" }
    ));
    if let Some(name) = file.as_str() {
        item["fileName"] = file.clone();
        item["matched"] = json!(discovery::matching(&format!("{body}\n{name}"), words));
    } else {
        item["matched"] = json!(discovery::matching(body, words));
    }
    item
}
fn question_hit(r: &Value, words: &[String]) -> Value {
    let (status, reply) = if r["replyId"].is_string() {
        let row = json!({"id":r["replyId"],"from":r["repliedBy"],"createdAt":r["repliedAt"]});
        (
            if r["updated"] == 1 {
                "updated"
            } else {
                "answered"
            },
            preview(row, &r["replyBody"], &r["replyFileName"], words),
        )
    } else {
        (
            if r["acceptedBy"].is_string() {
                "accepted"
            } else {
                "waiting"
            },
            Value::Null,
        )
    };
    let row = json!({"id":r["id"],"to":r["to"],"delivery":r["delivery"],"createdAt":r["createdAt"],"acceptedBy":r["acceptedBy"],
    "ownerHelp":r["ownerHelp"],"status":status,"latestReply":reply});
    preview(row, &r["body"], &r["fileName"], words)
}
fn update_hit(r: &Value, words: &[String]) -> Value {
    let mut row = json!({"id":r["id"],"from":r["from"],"createdAt":r["createdAt"],"replyCount":r["replyCount"],"latestReply":null});
    if r["replyCount"] != 0 {
        let reply = json!({"id":r["latestId"],"from":r["latestFrom"],"createdAt":r["latestAt"]});
        row["latestReply"] = preview(reply, &r["latestBody"], &r["latestFileName"], words);
    }
    if r["matchId"] != r["id"] && r["matchId"] != r["latestId"] {
        let earlier = json!({"id":r["matchId"],"from":r["matchFrom"]});
        row["earlierMatch"] = preview(earlier, &r["matchBody"], &r["matchFileName"], words);
    }
    preview(row, &r["body"], &r["fileName"], words)
}

pub(super) fn search(
    home: &Path,
    project: &Value,
    d: &Value,
    space: &Value,
    words: &[String],
    start: usize,
    limit: usize,
) -> Result<(Vec<Value>, Vec<Value>, bool, bool)> {
    let mut db = crate::store::open(home).stored()?;
    db.create_scalar_function(
        "fold_case",
        1,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            Ok(ctx
                .get::<Option<String>>(0)?
                .unwrap_or_default()
                .to_lowercase())
        },
    )
    .stored()?;
    let tx = db.transaction().stored()?;
    let scope = json!(scope(d, space).keys().collect::<Vec<_>>()).to_string();
    let args = params![
        string(&project["id"]),
        string(&space["id"]),
        string(&d["actor"]),
        scope,
        json!(words).to_string(),
        limit + 1,
        start
    ];
    let mut history = rows(&tx, &question_query(), args)?;
    let mut updates = rows(&tx, &updates_query(true), args)?;
    let more = history.len() > limit || updates.len() > limit;
    history.truncate(limit);
    updates.truncate(limit);
    let attachments = history.iter().chain(&updates).any(|r| {
        [
            "fileName",
            "replyFileName",
            "latestFileName",
            "matchFileName",
        ]
        .iter()
        .any(|k| r[*k].is_string())
    });
    Ok((
        history.iter().map(|r| question_hit(r, words)).collect(),
        updates.iter().map(|r| update_hit(r, words)).collect(),
        more,
        attachments,
    ))
}

fn parse(value: &Value) -> Result<Value> {
    serde_json::from_str(string(value)).map_err(|_| DB_ERROR.into())
}
fn item(message: &Value) -> Value {
    let mut item = json!({"id":message["id"],"from":message["from"],"createdAt":message["createdAt"],"body":message["body"]});
    if message["attachment"].is_object() {
        item["attachment"] = message["attachment"].clone();
    }
    item
}
fn read_update(
    db: &Connection,
    pid: &str,
    space: &str,
    actor: &str,
    members: &HashMap<&str, &Value>,
    id: &str,
    before: Option<&str>,
) -> Result<Value> {
    let scope = json!(members.keys().collect::<Vec<_>>()).to_string();
    let args = params![pid, space, actor, scope, id];
    let post=rows(db,&format!("SELECT m.data FROM messages m WHERE {} AND m.id=?5 AND json_extract(m.data,'$.kind')='post'
      AND json_extract(m.data,'$.parentId') IS NULL",visible("m")),args)?.pop().ok_or(INVALID_UPDATE)?;
    let post = item(&parse(&post["data"])?);
    let filter=format!("FROM messages r WHERE {} AND json_extract(r.data,'$.kind')='reply' AND json_extract(r.data,'$.parentId')=?5",visible("r"));
    let end = match before {
        Some(cursor) => db
            .query_row(
                &format!("SELECT r.rowid {filter} AND r.id=?6"),
                params![pid, space, actor, scope, id, cursor],
                |r| r.get(0),
            )
            .optional()
            .stored()?
            .ok_or(INVALID_UPDATE)?,
        None => i64::MAX,
    };
    let rows = rows(
        db,
        &format!("SELECT r.data {filter} AND r.rowid<?6 ORDER BY r.rowid DESC LIMIT 5"),
        params![pid, space, actor, scope, id, end],
    )?;
    let replies = rows
        .iter()
        .take(4)
        .map(|r| parse(&r["data"]).map(|m| item(&m)))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"post":post,"replies":replies,"nextBefore":(rows.len()>4).then(||&replies[3]["id"])}))
}

fn read_question(
    db: &Connection,
    pid: &str,
    space: &str,
    actor: &str,
    members: &HashMap<&str, &Value>,
    id: &str,
    before: Option<&str>,
) -> Result<Value> {
    let row=rows(db,"SELECT m.data,d.state FROM messages m JOIN deliveries d ON d.project=m.project AND d.id=m.id AND d.target=json_extract(m.data,'$.to')
        WHERE m.project=? AND m.id=? AND json_extract(m.data,'$.spaceId')=? AND json_extract(m.data,'$.from')=? AND json_extract(m.data,'$.kind')='ask'
        AND json_extract(m.data,'$.parentId') IS NULL AND json_extract(m.data,'$.status') IS NOT 'cancelled'
        AND d.state IN ('queued','delivered','read')",params![pid,id,space,actor])?.pop().ok_or(INVALID_QUESTION)?;
    let root = parse(&row["data"])?;
    if !members.contains_key(actor) || !members.contains_key(string(&root["to"])) {
        return Err(INVALID_QUESTION.into());
    }
    let mut question = item(&root);
    question["kind"] = json!("ask");
    question["status"] = row["state"].clone();
    question["to"] = root["to"].clone();
    if members.contains_key(string(&root["acceptedBy"])) {
        question["acceptedBy"] = root["acceptedBy"].clone();
        question["acceptedAt"] = root["acceptedAt"].clone();
    }
    let mut digest = Sha256::new();
    digest.update(json!([pid, space, actor, id, root["to"]]).to_string());
    let mut found = before.is_none();
    let mut more = false;
    let mut first = Value::Null;
    let mut latest = Value::Null;
    let mut count = 0;
    let mut page = vec![];
    for mut row in rows(db,"SELECT r.id,json_extract(r.data,'$.from') AS \"from\",d.target AS \"to\",d.state AS status
      FROM messages r INDEXED BY message_thread
      JOIN deliveries d ON d.project=r.project AND d.id=r.id AND d.target=json_extract(r.data,'$.to')
      WHERE r.project=? AND json_extract(r.data,'$.parentId')=?
      AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND d.state IN ('queued','delivered','read')
      ORDER BY r.rowid DESC",params![pid,id,space])?{
        if row["to"]==actor&&row["status"]!="queued"{
            if !members.contains_key(string(&row["from"])){return Err(INVALID_QUESTION.into())}
            first=row["id"].clone();
            if latest.is_null(){latest=first.clone();}
            count+=1;
        }else if row["from"]!=actor||row["to"]!=root["to"]{continue}
        digest.update(row["id"].to_string());
        if !found{found=before==row["id"].as_str();continue}
        if page.len()==4{more=true;continue}
        let author=members.get(string(&row["from"])).ok_or(INVALID_QUESTION)?;
        let raw:String=db.query_row("SELECT data FROM messages WHERE project=? AND id=?",params![pid,string(&row["id"])],|r|r.get(0)).stored()?;
        let message:Value=serde_json::from_str(&raw).map_err(|_|DB_ERROR)?;
        row["kind"]=json!("reply");
        row["body"]=message["body"].clone();
        row["createdAt"]=message["createdAt"].clone();
        if message["attachment"].is_object(){row["attachment"]=message["attachment"].clone();}
        row["direction"]=json!(if row["from"]==actor{"follow_up"}else{"answer"});
        row["sender"]=json!({"id":row["from"],"name":author["name"],"host":author["host"],"owner":author["owner"]});
        page.push(row);
    }
    if !found {
        return Err(INVALID_QUESTION.into());
    }
    Ok(
        json!({"question":question,"replies":page,"answerCount":count,"firstAnswerId":first,"latestAnswerId":latest,"version":format!("{:x}",digest.finalize()),
    "nextBefore":more.then(||&page[3]["id"])}),
    )
}

pub(super) fn read(home: &Path, project: &Value, d: &Value, question: bool) -> Result<Value> {
    let (actor, space) = discovery::space(project, d)?;
    let max = if question { 100 } else { 128 };
    let before = d.get("before").map(|v| field(v, max, false)).transpose()?;
    let id = field(&d["id"], max, false)?;
    let members = scope(d, space);
    let (pid, sid, actor) = (
        string(&project["id"]),
        string(&space["id"]),
        string(&actor["id"]),
    );
    let mut db = crate::store::open(home).stored()?;
    let tx = db.transaction().stored()?;
    if !question {
        return read_update(&tx, pid, sid, actor, &members, id, before);
    }
    if before.is_some() && string(&d["expectedVersion"]).is_empty() {
        return Err("翻页请同时传入 expectedVersion".into());
    }
    let result = read_question(&tx, pid, sid, actor, &members, id, before)?;
    if d.get("expectedVersion")
        .is_some_and(|v| *v != result["version"])
    {
        return Err("问题往来已变化，请从第一页重新核对".into());
    }
    Ok(result)
}
