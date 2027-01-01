//! Project documents. Team data goes through the authenticated relay route;
//! this table is only for projects that have never been shared.
use crate::{
    engine::{name, now},
    service::Reply,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
const IO: &str = "无法访问本机资料库";
pub fn local(db: &Connection, p: &Value, d: &Value) -> Reply {
    let pid = name(&p["id"]);
    let path = name(&d["path"]);
    let op = name(&d["op"]);
    db.execute_batch("CREATE TABLE IF NOT EXISTS library_revisions(project TEXT NOT NULL,path TEXT NOT NULL,version INTEGER NOT NULL,author TEXT NOT NULL,member TEXT NOT NULL,updated INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(project,path,version)) STRICT").map_err(|_|IO)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS library_assets(project TEXT,path TEXT,version INTEGER,mime TEXT,data BLOB,PRIMARY KEY(project,path,version)) STRICT").map_err(|_|IO)?;
    if op != "list"
        && (path.encode_utf16().count() > 200
            || path.split('/').any(|s| {
                s.is_empty()
                    || s.trim() != s
                    || matches!(s, "." | "..")
                    || s.chars().any(|c| c.is_control() || c == '\\')
            }))
    {
        return Err("请填写资料标题，目录之间用 / 分隔".into());
    }
    if op == "save" {
        let body = name(&d["content"]);
        if body.trim().is_empty() || body.contains('\0') || body.len() > 49152 {
            return Err("请填写正文，最多 48 KB".into());
        }
        let base = d["base"].as_u64().ok_or(IO)?;
        let tx = db.unchecked_transaction().map_err(|_| IO)?;
        let last: u64 = tx
            .query_row(
                "SELECT coalesce(max(version),0) FROM library_revisions WHERE project=? AND path=?",
                params![pid, path],
                |r| r.get(0),
            )
            .map_err(|_| IO)?;
        if last != base {
            return Err("资料已有新版本，请对照最新内容后再保存。".into());
        }
        if !d["asset"].is_null() {
            let data = name(&d["asset"]);
            let invalid = "支持 1 MB 以内的 PNG、JPEG 和 PDF";
            if data.len() > 1398104 {
                return Err(invalid.into());
            }
            let bytes = B64.decode(data).map_err(|_| invalid)?;
            if bytes.len() > 1048576 {
                return Err(invalid.into());
            }
            let mime = if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
                "image/png"
            } else if bytes.starts_with(&[255, 216, 255]) {
                "image/jpeg"
            } else if bytes.starts_with(b"%PDF-") {
                "application/pdf"
            } else {
                return Err(invalid.into());
            };
            let used: usize = tx
                .query_row(
                    "SELECT COALESCE(SUM(length(data)),0) FROM library_assets WHERE project=?",
                    [pid],
                    |r| r.get(0),
                )
                .map_err(|_| IO)?;
            if used + bytes.len() > 134217728 {
                return Err("资料库已达容量上限".into());
            }
            tx.execute(
                "INSERT INTO library_assets VALUES(?,?,?,?,?)",
                params![pid, path, base + 1, mime, bytes],
            )
            .map_err(|_| IO)?;
        }
        let at = now();
        tx.execute(
            "INSERT INTO library_revisions VALUES(?,?,?,?,?,?,?)",
            params![
                pid,
                path,
                base + 1,
                name(&p["owner"]),
                name(&p["humanId"]),
                at,
                body
            ],
        )
        .map_err(|_| IO)?;
        tx.commit().map_err(|_| IO)?;
        return Ok(
            json!({"path":path,"version":base+1,"snapshotId":(base+1).to_string(),"updated":at,"author":p["owner"],"member":p["humanId"]}),
        );
    }
    let sql=match op {
 "list"=>"SELECT path,version,author,member,updated,body FROM library_revisions WHERE project=?1 AND (path,version) IN (SELECT path,max(version) FROM library_revisions WHERE project=?1 GROUP BY path) ORDER BY updated DESC,path",
 "history"|"read"=>"SELECT path,version,author,member,updated,body FROM library_revisions WHERE project=?1 AND path=?2 ORDER BY version DESC",
 _=>return Err("未知资料操作".into())
 };
    let mut stmt = db.prepare(sql).map_err(|_| IO)?;
    let mut rows = if op == "list" {
        stmt.query([pid])
    } else {
        stmt.query([pid, path])
    }
    .map_err(|_| IO)?;
    let q = name(&d["query"]).trim().to_lowercase();
    let mut items = vec![];
    while let Some(r) = rows.next().map_err(|_| IO)? {
        let path: String = r.get(0).map_err(|_| IO)?;
        let ver: u64 = r.get(1).map_err(|_| IO)?;
        if op == "read" && !d["version"].is_null() && d["version"] != ver {
            continue;
        }
        let mut item = json!({"path":path,"version":ver,"snapshotId":ver.to_string(),"author":r.get::<_,String>(2).map_err(|_|IO)?,"member":r.get::<_,String>(3).map_err(|_|IO)?,"updated":r.get::<_,u64>(4).map_err(|_|IO)?});
        if op == "read" || !q.is_empty() {
            let body: String = r.get(5).map_err(|_| IO)?;
            if op == "read" {
                item["content"] = json!(body);
                let asset= db.query_row("SELECT mime,data FROM library_assets WHERE project=? AND path=? AND version<=? ORDER BY version DESC LIMIT 1", params![pid,path,ver],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?))).optional().map_err(|_|IO)?;
                if let Some((mime, data)) = asset {
                    item["mediaType"] = json!(mime);
                    item["bytes"] = json!(data.len());
                    if d["metadataOnly"] != true {
                        item["asset"] = json!(B64.encode(data));
                    }
                }
                return Ok(item);
            }
            if !path.to_lowercase().contains(&q) {
                let folded = body.to_lowercase();
                let Some(at) = folded.find(&q) else { continue };
                if op == "list" && d["excerpts"] == true && items.len() < 80 {
                    let start = folded[..at].chars().count().saturating_sub(24);
                    let mut chars = body.chars().skip(start);
                    let snippet: String = chars
                        .by_ref()
                        .take(104 + q.chars().count().min(256))
                        .collect();
                    item["excerpt"] = json!(format!(
                        "{}{}{}",
                        if start > 0 { "…" } else { "" },
                        snippet,
                        if chars.next().is_some() { "…" } else { "" }
                    ));
                }
            }
        }
        items.push(item)
    }
    if op == "read" {
        return Err("没有找到这份资料".into());
    }
    Ok(json!({"items":items}))
}
#[test]
fn isolated_documents() {
    let db = Connection::open_in_memory().unwrap();
    let p = json!({"id":"a","owner":"Lin","humanId":"m"});
    let mut d = json!({"op":"save","path":"计划/发布","base":0,"content":"First"});
    assert_eq!(local(&db, &p, &d).unwrap()["version"], 1);
    assert!(local(&db, &p, &d).is_err());
    d["base"] = json!(1);
    d["content"] = json!("Next");
    assert_eq!(local(&db, &p, &d).unwrap()["version"], 2);
    for (q, n) in [("First", 0), ("next", 1)] {
        assert_eq!(
            local(&db, &p, &json!({"op":"list","query":q})).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            n
        )
    }
    for (q, excerpts, expected) in [
        ("nex", true, json!("Next")),
        ("next", false, Value::Null),
        ("", true, Value::Null),
    ] {
        let row = &local(&db, &p, &json!({"op":"list","query":q,"excerpts":excerpts})).unwrap()
            ["items"][0];
        assert_eq!(row["excerpt"], expected);
        assert!(row["content"].is_null());
    }
    d["op"] = json!("read");
    d["version"] = json!(1);
    assert_eq!(local(&db, &p, &d).unwrap()["content"], "First");
    assert!(local(&db, &json!({"id":"b"}), &d).is_err());
}

/// Drafts stay on the member's device until a person reviews and saves a revision.
pub fn suggestions(db: &Connection, p: &Value, actor: Option<&str>, op: &str, d: &Value) -> Reply {
    db.execute_batch("CREATE TABLE IF NOT EXISTS library_drafts(id TEXT PRIMARY KEY, project TEXT, team INTEGER, actor TEXT, path TEXT, base INTEGER, note TEXT, content TEXT, at INTEGER, status TEXT) STRICT").map_err(|_|IO)?;
    let pid = name(&p["id"]);
    let team = !p["credentials"].is_null();
    let id = name(&d["id"]);
    let missing = "没有找到这份草稿";
    match (actor,op){
  (None,"readers")=>{
    let source=if team{"library-team"}else{"library-local"};
    let mut q=db.prepare("SELECT actor,version,at FROM (SELECT actor,version,at,ROW_NUMBER() OVER (PARTITION BY actor ORDER BY at DESC,rowid DESC) n FROM tool_reads WHERE project=? AND source=? AND path=?) WHERE n=1 ORDER BY at DESC").map_err(|_|IO)?;
    let items=q.query_map(params![pid,source,name(&d["path"])],|r|Ok(json!({"actor":r.get::<_,String>(0)?,"version":r.get::<_,String>(1)?,"at":r.get::<_,i64>(2)?}))).map_err(|_|IO)?.collect::<Result<Vec<_>,_>>().map_err(|_|IO)?;
    Ok(json!({"items":items}))
  }
  (Some(a),"propose_change")=>{
   let path=name(&d["path"]);let note=name(&d["note"]);let body=name(&d["content"]);
   let base=name(&d["base"]).parse::<u64>().map_err(|_|"请指定文档版本")?;
   if base>8192||d.get("expectedSnapshot").is_some_and(|v|name(v)!=base.to_string())||path.encode_utf16().count()>200||path.split('/').any(|s|s.is_empty()||s.trim()!=s||matches!(s,"."|"..")||s.chars().any(|c|c.is_control()||c=='\\'))||note.trim().is_empty()||note.encode_utf16().count()>2000||body.trim().is_empty()||body.len()>49152||body.contains('\0'){
    return Err("请检查文档标题、版本、正文和修改说明".into())
   }
   let n:u32=db.query_row("SELECT count(*) FROM library_drafts WHERE project=? AND team=? AND status='pending'",params![pid,team],|r|r.get(0)).map_err(|_|IO)?;
   if n>=64{return Err("请先处理资料库里的草稿".into())}
   let id=crate::engine::guid();
   db.execute("INSERT INTO library_drafts VALUES(?,?,?,?,?,?,?,?,?,'pending')",params![id,pid,team,a,path,base,note,body,now()]).map_err(|_|IO)?;
   Ok(json!({"id":id,"path":path,"status":"pending"}))
  }
  (Some(a),"change_status")=>db.query_row("SELECT path,status FROM library_drafts WHERE project=? AND team=? AND id=? AND actor=?",params![pid,team,id,a],|r|Ok(json!({"id":id,"path":r.get::<_,String>(0)?,"status":r.get::<_,String>(1)?}))).map_err(|_|missing.into()),
  (None,"pending"|"draft")=>{
    let mut q=db.prepare("SELECT id,actor,path,base,note,at,content FROM library_drafts WHERE project=? AND team=? AND status='pending' ORDER BY at DESC").map_err(|_|IO)?;
    let mut rows=q.query(params![pid,team]).map_err(|_|IO)?;
    let mut items=vec![];
    while let Some(r)=rows.next().map_err(|_|IO)?{
     let mut v=json!({"id":r.get::<_,String>(0).map_err(|_|IO)?,"actor":r.get::<_,String>(1).map_err(|_|IO)?,"path":r.get::<_,String>(2).map_err(|_|IO)?,"base":r.get::<_,u64>(3).map_err(|_|IO)?,"note":r.get::<_,String>(4).map_err(|_|IO)?,"at":r.get::<_,u64>(5).map_err(|_|IO)?});
     if op=="draft"&&v["id"]==id{v["content"]=json!(r.get::<_,String>(6).map_err(|_|IO)?);return Ok(v)}
     items.push(v)
    }
    if op=="draft"{return Err(missing.into())}
    Ok(json!({"items":items}))
  }
  (None,"dismiss"|"published")=>{
    db.execute("UPDATE library_drafts SET content='',note='',status=? WHERE project=? AND team=? AND id=? AND status='pending'",params![op,pid,team,id]).map_err(|_|IO)?;
    Ok(json!({"ok":true}))
  }
  _=>Err("未知操作".into())
 }
}
#[test]
fn private_suggestion() {
    let db = Connection::open_in_memory().unwrap();
    let p = json!({"id":"p","credentials":{"token":"example"}});
    let id = suggestions(
        &db,
        &p,
        Some("a"),
        "propose_change",
        &json!({"path":"Demo","base":"0","note":"First","content":"draft"}),
    )
    .unwrap();
    assert!(suggestions(&db, &p, Some("b"), "change_status", &id).is_err());
    assert!(suggestions(&db, &json!({"id":"p"}), None, "draft", &id).is_err());
    assert_eq!(
        suggestions(&db, &p, None, "draft", &id).unwrap()["content"],
        "draft"
    );
    suggestions(&db, &p, None, "published", &id).unwrap();
    assert_eq!(
        suggestions(&db, &p, Some("a"), "change_status", &id).unwrap()["status"],
        "published"
    );
}

// Pinned documents are read-only copies. There is intentionally no path from
// this table into the agent's live search results or optimistic revision checks.
pub fn offline(db: &Connection, p: &Value, d: &Value) -> Reply {
    let id = name(&p["id"]);
    let member = name(&p["credentials"]["memberId"]);
    if member.is_empty() || p["accessBlocked"] == true {
        return Err("项目不可用".into());
    }
    db.execute_batch("CREATE TABLE IF NOT EXISTS library_cache(project TEXT, member TEXT, path TEXT, version INTEGER, body TEXT, saved INTEGER, PRIMARY KEY(project,member,path)) STRICT").map_err(|_|IO)?;
    let path = name(&d["path"]);
    match name(&d["op"]){
  "list"=>{
   let mut q=db.prepare("SELECT path,version,saved FROM library_cache WHERE project=? AND member=? ORDER BY saved DESC").map_err(|_|IO)?;
   let items=q.query_map(params![id,member],|r|Ok(json!({"path":r.get::<_,String>(0)?,"version":r.get::<_,i64>(1)?,"saved":r.get::<_,i64>(2)?}))).map_err(|_|IO)?.collect::<Result<Vec<_>,_>>().map_err(|_|IO)?;
   Ok(json!({"items":items}))
  },
  "save"=>{
   let v=d["version"].as_i64().filter(|v|*v>0).ok_or(IO)?;
   let text=name(&d["content"]);
   if path.trim().is_empty()||path.encode_utf16().count()>200||text.is_empty()||text.len()>49152||text.contains('\0'){return Err(IO.into())}
   db.execute("INSERT INTO library_cache VALUES(?,?,?,?,?,?) ON CONFLICT(project,member,path) DO UPDATE SET version=excluded.version,body=excluded.body,saved=excluded.saved WHERE excluded.version>=version",params![id,member,path,v,text,now()]).map_err(|_|IO)?;
   Ok(json!({"ok":true}))
  },
  "read"=>db.query_row("SELECT version,body,saved FROM library_cache WHERE project=? AND member=? AND path=?",params![id,member,path],|r|Ok(json!({"path":path,"version":r.get::<_,i64>(0)?,"content":r.get::<_,String>(1)?,"saved":r.get::<_,i64>(2)?}))).map_err(|_|IO.into()),
  "remove"=>{db.execute("DELETE FROM library_cache WHERE project=? AND member=? AND path=?",params![id,member,path]).map_err(|_|IO)?;Ok(json!({"ok":true}))},
  _=>Err(IO.into())
 }
}

#[test]
fn offline_copy_is_member_scoped() {
    let db = Connection::open_in_memory().unwrap();
    let mut p = json!({"id":"a","credentials":{"memberId":"A"}});
    let read = json!({"op":"read","path":"test"});
    offline(
        &db,
        &p,
        &json!({"op":"save","path":"test","content":"offline","version":1}),
    )
    .unwrap();
    assert_eq!(offline(&db, &p, &read).unwrap()["content"], "offline");
    p["credentials"]["memberId"] = json!("B");
    assert!(offline(&db, &p, &read).is_err());
    p["credentials"]["memberId"] = json!("A");
    p["accessBlocked"] = json!(true);
    assert!(offline(&db, &p, &read).is_err());
}

#[test]
fn asset_stays_attached_to_updated_description() {
    let db = Connection::open_in_memory().unwrap();
    let p = json!({"id":"a","owner":"A","humanId":"m"});
    let bytes = B64.encode(b"%PDF-test");
    let mut d = json!({"op":"save","path":"guide","content":"Guide","base":0,"asset":bytes});
    local(&db, &p, &d).unwrap();
    d["base"] = json!(1);
    d["content"] = json!("New");
    d["asset"] = Value::Null;
    local(&db, &p, &d).unwrap();
    let mut q = json!({"op":"read","path":"guide"});
    assert_eq!(local(&db, &p, &q).unwrap()["asset"], bytes);
    q["metadataOnly"] = json!(true);
    let read = local(&db, &p, &q).unwrap();
    assert_eq!(read["mediaType"], "application/pdf");
    assert!(read.get("asset").is_none());
}
