//! Desktop-only overview. Rank row IDs before projecting bounded excerpts.
//! SQLite arrival order remains authoritative even with remote clock skew.
use rusqlite::params;
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};

const ERROR: &str = "无法读取空间总览";
const LATEST:&str="SELECT s.value, json_object('id',m.id,'sender',json_extract(m.data,'$.from'),
    'at',json_extract(m.data,'$.createdAt'),'excerpt',substr(json_extract(m.data,'$.body'),1,140))
    FROM json_each(?) s JOIN messages m ON m.rowid=(
      SELECT rowid FROM messages INDEXED BY message_space
      WHERE project=? AND json_extract(data,'$.spaceId')=s.value AND json_extract(data,'$.status') IS NOT 'cancelled'
        AND json_extract(data,'$.kind')='post' AND json_extract(data,'$.to')='*'
      ORDER BY rowid DESC LIMIT 1)";

fn ranked() -> String {
    let answer = |order: &str| {
        format!("(SELECT r.rowid FROM messages r INDEXED BY message_thread
        JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id AND rd.target=json_extract(m.data,'$.from')
        WHERE r.project=m.project AND json_extract(r.data,'$.parentId')=+m.id
        AND json_extract(r.data,'$.kind')='reply' AND json_extract(r.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
        AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
        ORDER BY r.rowid {order} LIMIT 1)")
    };
    format!("WITH local AS (SELECT value FROM json_each(?1)),
    scoped AS MATERIALIZED (
      SELECT m.rowid AS seq, json_extract(m.data,'$.spaceId') AS sid,
        CASE WHEN json_extract(m.data,'$.kind')='ask' THEN {} END AS reply,
        CASE WHEN json_extract(m.data,'$.kind')='decision' THEN 0
          WHEN coalesce(json_extract(m.data,'$.ownerHelp'),json_extract(m.data,'$.acceptedBy'),json_extract(m.data,'$.to'))=?2 THEN 1
          ELSE 2 END AS priority
      FROM messages m WHERE m.project=?3 AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each(?4))
        AND json_extract(m.data,'$.kind') IN ('decision','ask') AND (
          (json_extract(m.data,'$.kind')='decision' AND json_extract(m.data,'$.to')=?2 AND json_extract(m.data,'$.status')='pending')
          OR (json_extract(m.data,'$.kind')='ask' AND json_extract(m.data,'$.status') IS NOT 'cancelled'
            AND (json_extract(m.data,'$.from') IN local OR json_extract(m.data,'$.to') IN local)
            AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=m.project AND d.id=m.id AND d.state='cancelled'))
        )
    ), ranked AS (
      SELECT seq,sid,priority,reply,
        row_number() OVER (PARTITION BY sid,reply IS NULL ORDER BY reply DESC,priority,seq DESC) AS n,
        sum(reply IS NULL AND priority<2) OVER (PARTITION BY sid) AS mine,
        sum(reply IS NULL AND priority=2) OVER (PARTITION BY sid) AS follow FROM scoped
    )
    SELECT r.sid,r.mine,r.follow, f.fetchedAt,qd.state,
      CASE WHEN a.id IS NULL THEN json_object(
        'id',m.id,'sender',json_extract(m.data,'$.from'),'recipient',json_extract(m.data,'$.to'),
        'at',json_extract(m.data,'$.createdAt'),'ownerHelp',json_extract(m.data,'$.ownerHelp'),
        'acceptedBy',json_extract(m.data,'$.acceptedBy'),'excerpt',substr(json_extract(m.data,'$.body'),1,160),
        'kind',CASE r.priority WHEN 0 THEN 'decision' ELSE 'ask' END,
        'tab',CASE r.priority WHEN 2 THEN 'follow' ELSE 'todo' END)
      ELSE json_object(
        'id',m.id,'sender',json_extract(m.data,'$.from'),'recipient',json_extract(m.data,'$.to'),
        'question',substr(json_extract(m.data,'$.body'),1,160),'answerId',a.id,'author',json_extract(a.data,'$.from'),
        'answeredAt',json_extract(a.data,'$.createdAt'),'answer',substr(json_extract(a.data,'$.body'),1,180),
        'file',json_extract(a.data,'$.attachment.name'),'updated',json(CASE WHEN a.rowid!={} THEN 'true' ELSE 'false' END),
        'delivery',d.state) END
    FROM ranked r JOIN messages m ON r.seq=m.rowid
    LEFT JOIN messages a ON a.rowid=r.reply
    LEFT JOIN deliveries d ON d.project=a.project AND d.id=a.id AND d.target=json_extract(m.data,'$.from')
    LEFT JOIN deliveries qd ON r.reply IS NULL AND qd.project=m.project AND qd.id=m.id AND qd.target=json_extract(m.data,'$.to')
    LEFT JOIN session_fetches f ON f.project=m.project AND f.id=coalesce(a.id,m.id)
      AND f.target=CASE WHEN a.id IS NULL THEN json_extract(m.data,'$.to') ELSE json_extract(m.data,'$.from') END
    WHERE r.n<=CASE WHEN r.reply IS NULL THEN 6 ELSE 3 END ORDER BY r.sid,r.n",answer("DESC"),answer("ASC"))
}
pub fn run(home: &Path, project: &Value) -> Result<Value, String> {
    if project["accessBlocked"] == true {
        return Err("团队权限已撤销".into());
    }
    let pid = project["id"].as_str().ok_or(ERROR)?;
    let human = project["humanId"].as_str().ok_or(ERROR)?;
    let mut local = vec![&project["humanId"]];
    if let Some(agents) = project["agents"].as_array() {
        local.extend(
            agents
                .iter()
                .filter(|a| a["sample"] != true)
                .map(|a| &a["id"]),
        );
    }
    let ids = project["spaces"]
        .as_array()
        .ok_or(ERROR)?
        .iter()
        .filter_map(|s| s["id"].as_str())
        .collect::<Vec<_>>();
    let visible = json!(ids).to_string();
    let mut spaces = ids
        .iter()
        .map(|id| json!({"id":id,"mine":0,"follow":0,"items":[],"answers":[],"last":null}))
        .collect::<Vec<_>>();
    let index = ids
        .iter()
        .enumerate()
        .map(|(i, id)| (*id, i))
        .collect::<HashMap<_, _>>();
    let mut db = crate::store::open(home).map_err(|_| ERROR)?;
    let tx = db.transaction().map_err(|_| ERROR)?;
    let mut latest = tx.prepare(LATEST).map_err(|_| ERROR)?;
    let mut rows = latest.query(params![visible, pid]).map_err(|_| ERROR)?;
    while let Some(row) = rows.next().map_err(|_| ERROR)? {
        let space: String = row.get(0).map_err(|_| ERROR)?;
        let text: String = row.get(1).map_err(|_| ERROR)?;
        if let Some(&i) = index.get(space.as_str()) {
            spaces[i]["last"] = serde_json::from_str(&text).map_err(|_| ERROR)?;
        }
    }
    let mut query = tx.prepare(&ranked()).map_err(|_| ERROR)?;
    let mut rows = query
        .query(params![json!(local).to_string(), human, pid, visible])
        .map_err(|_| ERROR)?;
    while let Some(row) = rows.next().map_err(|_| ERROR)? {
        let space: String = row.get(0).map_err(|_| ERROR)?;
        let Some(&i) = index.get(space.as_str()) else {
            continue;
        };
        let summary = &mut spaces[i];
        summary["mine"] = json!(row.get::<_, i64>(1).map_err(|_| ERROR)?);
        summary["follow"] = json!(row.get::<_, i64>(2).map_err(|_| ERROR)?);
        let fetched: Option<i64> = row.get(3).map_err(|_| ERROR)?;
        let delivery: Option<String> = row.get(4).map_err(|_| ERROR)?;
        let text: String = row.get(5).map_err(|_| ERROR)?;
        let mut item: Value = serde_json::from_str(&text).map_err(|_| ERROR)?;
        let answered = item["answerId"].is_string();
        if let Some(t) = fetched.filter(|n| *n > 0) {
            item[if answered {
                "answerFetchedAt"
            } else {
                "questionFetchedAt"
            }] = json!(t);
        }
        if let Some(delivery) = delivery {
            item["delivery"] = json!(delivery);
        }
        summary[if answered { "answers" } else { "items" }]
            .as_array_mut()
            .ok_or(ERROR)?
            .push(item);
    }
    Ok(json!({"spaces":spaces}))
}

#[test]
fn visible_only_ranked_overview() {
    let home = std::env::temp_dir().join(format!("kude-overview-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    let db = crate::store::open(&home).unwrap();
    db.execute_batch(include_str!("../../gateway/schema.sql"))
        .unwrap();
    let project = json!({"id":"p","humanId":"me","agents":[{"id":"bot"}],"spaces":[{"id":"s"},{"id":"empty"}]});
    for (id, kind, to, space, parent) in [
        ("old", "ask", "me", "s", None),
        ("decision", "decision", "me", "s", None),
        ("private", "ask", "me", "hidden", None),
        ("answered", "ask", "bot", "s", None),
        ("reply", "reply", "author", "s", Some("answered")),
        ("latest", "post", "*", "s", None),
    ] {
        let m = json!({"id":id,"kind":kind,"from":"author","to":to,"status":"pending","spaceId":space,"createdAt":1,"body":id.repeat(100),"parentId":parent});
        db.execute(
            "INSERT INTO messages VALUES('p',?,?)",
            params![id, m.to_string()],
        )
        .unwrap();
    }
    db.execute(
        "INSERT INTO deliveries VALUES('p','reply','author','read')",
        [],
    )
    .unwrap();
    let summary = run(&home, &project).unwrap();
    let s = &summary["spaces"][0];
    assert_eq!(s["mine"], 2);
    assert_eq!(s["items"][0]["id"], "decision");
    assert_eq!(s["answers"][0]["answerId"], "reply");
    assert_eq!(s["answers"][0]["updated"], false);
    assert_eq!(s["last"]["excerpt"].as_str().unwrap().len(), 140);
    assert!(!summary.to_string().contains("private"));
    drop(db);
    std::fs::remove_dir_all(home).unwrap();
}
