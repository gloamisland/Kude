//! Local handling of public messages. Never widen the delivery audience.
//! A route affects new replies only. Freeze the effective recipient in the
//! message transaction so a retry, restart or later opt-out can't reroute it.
use super::*;
use rusqlite::Connection;
const CHANGED: &str = "讨论有新回复或参与者发生变化，请重新核对。";
const DONE: &str = "这条消息已经有人回复或接手。";

// A private handoff creates a separate question. Its delivery, not the
// public post, decides whether the original handler can be restored.
fn can_recall(db: &Connection, pid: &str, id: &str, question: &str, target: &str) -> bool {
    db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM discussion_briefs b
         JOIN discussion_handoffs h USING(project,id)
         JOIN deliveries d ON d.project=b.project AND d.id=b.question AND d.target=h.target
         WHERE b.project=?1 AND b.id=?2 AND b.question=?3 AND h.target=?4 AND d.state='delivered'
         AND NOT EXISTS(SELECT 1 FROM native_fetches WHERE project=?1 AND id=?3 AND target=?4)
         AND NOT EXISTS(SELECT 1 FROM session_fetches WHERE project=?1 AND id=?3 AND target=?4)
         AND NOT EXISTS(SELECT 1 FROM messages WHERE project=?1 AND json_extract(data,'$.parentId')=?3))"
    ).and_then(|mut q| q.query_row(params![pid,id,question,target], |row| row.get(0))).unwrap_or(false)
}

pub(super) fn decorate(c: &Core, pid: &str, items: &mut [Value]) {
    if !c
        .db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM discussion_handoffs WHERE project=?)",
            [pid],
            |r| r.get::<_, bool>(0),
        )
        .unwrap_or(false)
    {
        return;
    }
    let Ok(mut stmt)=c.db.prepare_cached("SELECT h.target,
        EXISTS(SELECT 1 FROM discussion_routes WHERE project=h.project AND seed=h.id),
        NOT EXISTS(SELECT 1 FROM native_fetches WHERE project=h.project AND id=h.id AND target=h.target)
        AND NOT EXISTS(SELECT 1 FROM session_fetches WHERE project=h.project AND id=h.id AND target=h.target)
        AND EXISTS(SELECT 1 FROM deliveries WHERE project=h.project AND id=h.id AND target=h.target AND state='delivered')
        AND NOT EXISTS(SELECT 1 FROM messages WHERE project=h.project AND json_extract(data,'$.parentId')=?3
            AND json_extract(data,'$.from')=h.target AND rowid>(SELECT rowid FROM messages WHERE project=h.project AND id=h.id))
        FROM discussion_handoffs h WHERE h.project=?1 AND h.id=?2") else{return};
    let Ok(mut routes)=c.db.prepare_cached("SELECT previous,target,seed FROM discussion_routes WHERE project=? AND root=? ORDER BY seed") else{return};
    let Ok(mut briefs) = c.db.prepare_cached(
        "SELECT b.question, EXISTS(SELECT 1 FROM messages m
        WHERE m.project=b.project AND json_extract(m.data,'$.parentId')=b.question
        AND json_extract(m.data,'$.from')=?3 AND json_extract(m.data,'$.to')=?4
        AND json_extract(m.data,'$.kind')='reply'
        AND json_extract(m.data,'$.status') IS NOT 'cancelled')
        FROM discussion_briefs b WHERE b.project=?1 AND b.id=?2",
    ) else {
        return;
    };
    for m in items.iter_mut().filter(|m| m["to"] == "*") {
        if array(&m["mentions"]).len() == 1 {
            if let Ok((id, follow, undo)) =
                stmt.query_row(params![pid, name(&m["id"]), root(m)], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, bool>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                })
            {
                m["handledBy"] = json!(id);
                m["following"] = json!(follow);
                m["canUndo"] = json!(undo);
                if let Ok((question, ready)) = briefs.query_row(
                    params![pid, name(&m["id"]), id, name(&c.projects[pid]["humanId"])],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
                ) {
                    m["privateBrief"] = json!({"id":question,"answered":ready});
                    m["canUndo"] =
                        json!(!ready && can_recall(&c.db, pid, name(&m["id"]), &question, &id));
                }
            }
        }
        if !m["parentId"].is_string() {
            let Ok(list)=routes.query_map(params![pid,name(&m["id"])],|r|Ok(json!({"previous":r.get::<_,String>(0)?,"target":r.get::<_,String>(1)?,"seed":r.get::<_,String>(2)?}))) else{continue};
            let entries = list.flatten().collect::<Vec<_>>();
            if !entries.is_empty() {
                m["activeHandoffs"] = json!(entries)
            }
        }
    }
}

// A manual inbox fetch can win the race against a host notification. Show
// the same assignment and context to the recipient on both paths. The
// original participant can still read the public message as background.
pub(super) fn manual(
    c: &Core,
    pid: &str,
    a: &Value,
    auto: Option<&automatic::Automatic>,
    items: &mut [Value],
) -> Result<(), String> {
    let id = name(&a["id"]);
    let mut stmt =
        c.db.prepare_cached(
            "SELECT target=?3 FROM discussion_handoffs
        WHERE project=?1 AND id=?2 AND (previous=?3 OR target=?3)",
        )
        .map_err(|_| DB)?;
    for m in items
        .iter_mut()
        .filter(|m| m["to"] == "*" && array(&m["mentions"]).len() == 1)
    {
        let Some(receiving) = stmt
            .query_row(params![pid, name(&m["id"]), id], |r| r.get::<_, bool>(0))
            .optional()
            .map_err(|_| DB)?
        else {
            continue;
        };
        if !receiving {
            m["delegated"] = json!(true);
            m["localGuide"] = json!("这条消息已交由其他会话跟进。仅作背景，无需答复。");
        } else {
            m["handoff"] = json!(true);
            m["discussionContext"] = json!(context(c, pid, m, id));
            if let Some(s) = auto {
                grants::guide(c, pid, a, s, m)
            }
        }
    }
    Ok(())
}

pub(crate) fn follow(db: &Connection, pid: &str, m: &Value, at: u64) -> rusqlite::Result<()> {
    let Some(quote) = m["replyTo"].as_str() else {
        return Ok(());
    };
    if m["to"] != "*" || m["kind"] != "reply" || array(&m["mentions"]).len() != 1 {
        return Ok(());
    }
    // replyTo from another device is untrusted. Resolve the quoted public
    // author locally. Even a valid reference is not a grant to read anything:
    // the target still needs its own delivered copy to receive this reminder.
    db.execute("INSERT OR IGNORE INTO discussion_handoffs(project,id,previous,target,created)
        SELECT r.project,?2,r.previous,r.target,?3 FROM discussion_routes r
        JOIN messages q ON q.project=r.project AND q.id=?4
        WHERE r.project=?1 AND r.root=?5 AND r.previous=?6 AND r.space=?7 AND r.target!=?8
        AND coalesce(json_extract(q.data,'$.parentId'),q.id)=r.root
        AND json_extract(q.data,'$.spaceId')=r.space AND json_extract(q.data,'$.to')='*'
        AND json_extract(q.data,'$.status') IS NOT 'cancelled'
        AND json_extract(q.data,'$.from')=r.previous
        AND EXISTS(SELECT 1 FROM deliveries d WHERE d.project=r.project AND d.id=r.root AND d.target=r.target AND d.state IN ('delivered','read'))",
        params![pid,name(&m["id"]),at,quote,name(&m["parentId"]),name(&m["mentions"][0]),name(&m["spaceId"]),name(&m["from"])])?;
    Ok(())
}

// Re-read the root and the referenced message. No quoted body comes from
// the renderer or the wire. Never include private replies or file contents.
pub(super) fn context(c: &Core, pid: &str, m: &Value, target: &str) -> Vec<Value> {
    let mut rows = Vec::new();
    for k in ["parentId", "replyTo"] {
        let Some(id) = m[k].as_str() else { continue };
        if id == m["id"] || rows.iter().any(|v: &Value| v["id"] == id) {
            continue;
        }
        let Ok(parent) = c.message(pid, id) else {
            continue;
        };
        if parent["to"] != "*"
            || parent["spaceId"] != m["spaceId"]
            || parent["status"] == "cancelled"
            || (parent["id"] != m["parentId"] && parent["parentId"] != m["parentId"])
        {
            continue;
        }
        if parent["from"]!=target && !c.db.query_row("SELECT EXISTS(SELECT 1 FROM deliveries WHERE project=? AND id=? AND target=? AND state IN ('delivered','read'))",params![pid,id,target],|r|r.get::<_,bool>(0)).unwrap_or(false){continue}
        rows.push(select(&parent, &["id", "from", "body"]));
    }
    rows
}

fn open(c: &Core, pid: &str, previous: &Value, d: &Value) -> Reply {
    let m = c.message(pid, name(&d["messageId"]))?;
    let space = &m["spaceId"];
    check_space(c, pid, space)?;
    // The relay binds each endpoint to one device, even when another device
    // shares the member identity. A cached roster alone cannot assign work.
    require(
        c.projects[pid]["credentials"].is_null()
            || crate::team::status(c, pid)["status"] == "online",
        "请等团队服务重新连接后再交接，避免多台设备重复处理。",
    )?;
    require(
        c.local(pid)
            .iter()
            .any(|a| a["id"] == previous["id"] && a["sample"] != true),
        STALE,
    )?;
    require(
        m["to"] == "*"
            && m["status"] != "cancelled"
            && matches!(name(&m["kind"]), "post" | "reply")
            && m["mentions"] == json!([previous["id"]])
            && d["spaceId"] == *space
            && array(&previous["spaceIds"]).contains(space),
        STALE,
    )?;
    Ok(m)
}
fn tip(db: &Connection, pid: &str, root: &str) -> Result<String, String> {
    db.query_row(
        "SELECT id FROM messages WHERE project=? AND json_extract(data,'$.parentId')=?
      AND json_extract(data,'$.to')='*' ORDER BY rowid DESC LIMIT 1",
        params![pid, root],
        |r| r.get(0),
    )
    .optional()
    .map(|v: Option<String>| v.unwrap_or_else(|| root.into()))
    .map_err(|_| DB.into())
}
fn eligible(c: &Core, pid: &str, m: &Value, a: &Value) -> bool {
    let target = name(&a["id"]);
    m["from"] != a["id"]
        && m["mentions"][0] != a["id"]
        && active(a, &m["spaceId"])
        && c.sessions
            .rows
            .get(&key(pid, target))
            .is_some_and(|r| r.valid(c, pid, target) && r.auto.as_ref().is_some_and(|s| s.ready()))
}
fn root(m: &Value) -> &str {
    m["parentId"].as_str().unwrap_or_else(|| name(&m["id"]))
}
pub(super) fn preview(c: &Core, pid: &str, previous: &Value, d: &Value) -> Reply {
    let m = open(c, pid, previous, d)?;
    let mut choices = vec![];
    let root = root(&m);
    let mut stmt=c.db.prepare_cached("SELECT 1 FROM deliveries d WHERE d.project=?1 AND d.id=?2 AND d.target=?3 AND d.state='delivered'
        AND EXISTS(SELECT 1 FROM deliveries WHERE project=?1 AND id=?4 AND target=?3 AND state IN ('delivered','read'))
        AND NOT EXISTS(SELECT 1 FROM native_fetches WHERE project=?1 AND target=?3 AND id=?2)
        AND NOT EXISTS(SELECT 1 FROM session_fetches WHERE project=?1 AND target=?3 AND id=?2)").map_err(|_|DB)?;
    for a in array(&c.projects[pid]["agents"])
        .iter()
        .filter(|a| eligible(c, pid, &m, a))
    {
        let target = name(&a["id"]);
        let direct = stmt
            .exists(params![pid, name(&m["id"]), target, root])
            .map_err(|_| DB)?;
        if direct || !c.db.query_row("SELECT EXISTS(SELECT 1 FROM deliveries WHERE project=? AND id IN (?,?) AND target=?)",
            params![pid,name(&m["id"]),root,target],|r|r.get::<_,bool>(0)).map_err(|_|DB)? {
            let session = &c.sessions.rows[&key(pid, target)]
                .auto
                .as_ref()
                .ok_or(STALE)?
                .session;
            choices.push(if direct {json!({"id":target,"session":session,"context":context(c,pid,&m,target)})}
                else {json!({"id":target,"session":session,"context":[],"brief":true})});
        }
    }
    let existing:bool=c.db.query_row("SELECT EXISTS(SELECT 1 FROM discussion_routes WHERE project=? AND root=? AND previous=?)",
        params![pid,root,name(&previous["id"])],|r|r.get(0)).map_err(|_|DB)?;
    Ok(
        json!({"candidates":choices,"tip":tip(&c.db,pid,root)?,"canFollow":!existing && previous["id"]!=c.projects[pid]["humanId"]}),
    )
}
pub(crate) fn assign(c: &mut Core, pid: &str, previous: &Value, d: &Value) -> Reply {
    let m = open(c, pid, previous, d)?;
    let id = name(&m["id"]);
    let target = name(&d["target"]);
    let a = actor(c, pid, target).ok_or(STALE)?;
    require(
        eligible(c, pid, &m, a)
            && c.sessions.rows[&key(pid, target)]
                .auto
                .as_ref()
                .is_some_and(|s| s.session == d["session"]),
        STALE,
    )?;
    let human = name(&c.projects[pid]["humanId"]);
    let old = name(&previous["id"]);
    let follow = d["follow"] == true;
    let root = root(&m);
    require(!follow || (old != human && d["tip"].is_string()), STALE)?;
    let brief = d.get("brief");
    let private = if let Some(text) = brief {
        require(
            !follow
                && d["tip"].is_string()
                && text
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 8000),
            STALE,
        )?;
        let roster = c.local(pid);
        let recipient = roster.iter().find(|v| v["id"] == target).ok_or(STALE)?;
        Some(
            json!({"project":pid,"humanId":human,"actor":human,"roster":roster,"spaces":[m["spaceId"]],"op":"send",
            "message":{"to":target,"spaceId":m["spaceId"],"kind":"ask","body":text,"expectedRecipient":recipient}}),
        )
    } else {
        None
    };
    let tx =
        c.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|_| DB)?;
    if let Some(expected) = d.get("tip") {
        require(*expected == tip(&tx, pid, root)?, CHANGED)?
    }
    let key = crate::engine::hash(format!("mention:{id}").as_bytes());
    let n=tx.execute("INSERT OR IGNORE INTO discussion_handoffs(project,id,previous,target,created)
        SELECT ?1,?2,?3,?4,?5 WHERE (
          (?9=0 AND EXISTS(SELECT 1 FROM deliveries WHERE project=?1 AND id=?2 AND target=?4 AND state='delivered')
            AND EXISTS(SELECT 1 FROM deliveries WHERE project=?1 AND id=?7 AND target=?4 AND state IN ('delivered','read')))
          OR (?9=1 AND NOT EXISTS(SELECT 1 FROM deliveries WHERE project=?1 AND id IN (?2,?7) AND target=?4)))
        AND EXISTS(SELECT 1 FROM deliveries WHERE project=?1 AND id=?2 AND target=?3 AND state IN ('delivered','read'))
        AND NOT EXISTS(SELECT 1 FROM native_fetches WHERE project=?1 AND target=?4 AND id=?2)
        AND NOT EXISTS(SELECT 1 FROM session_fetches WHERE project=?1 AND target=?4 AND id=?2)
        AND NOT EXISTS(SELECT 1 FROM send_requests WHERE project=?1 AND sender=?3 AND keyHash=?6)
        AND NOT EXISTS(SELECT 1 FROM messages WHERE project=?1 AND json_extract(data,'$.parentId')=?7
          AND json_extract(data,'$.from') IN (?3,?4,?8) AND rowid>(SELECT rowid FROM messages WHERE project=?1 AND id=?2))",
        params![pid,id,old,target,now(),key,root,human,brief.is_some()]).map_err(|_|DB)?;
    require(n == 1, DONE)?;
    if let Some(p) = private {
        let question = crate::routing::dispatch_in(&tx, &p).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO discussion_briefs(project,id,question) VALUES(?,?,?)",
            params![pid, id, name(&question["id"])],
        )
        .map_err(|_| DB)?;
    }
    if follow {
        let n = tx
            .execute(
                "INSERT OR IGNORE INTO discussion_routes(project,root,previous,target,seed,space)
          SELECT ?1,?2,?3,?4,?5,?6 WHERE NOT EXISTS(SELECT 1 FROM discussion_routes
            WHERE project=?1 AND root=?2 AND (previous=?4 OR target=?3))",
                params![pid, root, old, target, id, name(&m["spaceId"])],
            )
            .map_err(|_| DB)?;
        require(n == 1, "此讨论已有接手安排，请先停止跟进或仅交接这一条。")?;
    }
    tx.commit().map_err(|_| DB)?;
    c.notify();
    Ok(json!({"ok":true}))
}
// Only the workspace can open the answer. Never embed private text in a public
// message, export, tool result or the automatic context of another session.
pub(super) fn answer(c: &Core, pid: &str, d: &Value) -> Reply {
    let m = c.message(pid, name(&d["messageId"]))?;
    check_space(c, pid, &m["spaceId"])?;
    require(
        m["to"] == "*" && m["status"] != "cancelled" && m["spaceId"] == d["spaceId"],
        STALE,
    )?;
    let human = name(&c.projects[pid]["humanId"]);
    let result=c.db.query_row("SELECT m.data FROM discussion_briefs b JOIN discussion_handoffs h USING(project,id)
        JOIN messages m ON m.project=b.project AND json_extract(m.data,'$.parentId')=b.question
        WHERE b.project=?1 AND b.id=?2 AND b.question=?3 AND json_extract(m.data,'$.from')=h.target
        AND json_extract(m.data,'$.to')=?4 AND json_extract(m.data,'$.spaceId')=?5
        AND json_extract(m.data,'$.kind')='reply' AND json_extract(m.data,'$.status') IS NOT 'cancelled'
        ORDER BY m.rowid LIMIT 1",
        params![pid,name(&m["id"]),name(&d["id"]),human,name(&m["spaceId"])],|r|r.get::<_,String>(0)).map_err(|_|STALE)?;
    let msg: Value = serde_json::from_str(&result).map_err(|_| DB)?;
    Ok(select(&msg, &["from", "body", "createdAt"]))
}
pub(super) fn end(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let id = name(&d["messageId"]);
    let m = c.message(pid, id)?;
    check_space(c, pid, &m["spaceId"])?;
    require(m["to"] == "*" && m["spaceId"] == d["spaceId"], STALE)?;
    let target = name(&d["target"]);
    let tx =
        c.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|_| DB)?;
    let removed = tx
        .execute(
            "DELETE FROM discussion_routes WHERE project=? AND root=? AND target=? AND seed=?",
            params![pid, root(&m), target, id],
        )
        .map_err(|_| DB)?;
    if d["undo"] == true && d["question"].is_string() {
        let question = name(&d["question"]);
        require(
            can_recall(&tx, pid, id, question, target),
            "私聊已有进展，无法撤回。请查看私聊。",
        )?;
        let changed = tx.execute("UPDATE messages SET data=json_set(data,'$.status','cancelled')
            WHERE project=? AND id=? AND json_extract(data,'$.kind')='ask' AND json_extract(data,'$.to')=?",
            params![pid,question,target]).map_err(|_|DB)?;
        require(changed == 1, STALE)?;
        tx.execute(
            "UPDATE deliveries SET state='cancelled' WHERE project=? AND id=? AND target=?",
            params![pid, question, target],
        )
        .map_err(|_| DB)?;
        tx.execute(
            "DELETE FROM discussion_briefs WHERE project=? AND id=? AND question=?",
            params![pid, id, question],
        )
        .map_err(|_| DB)?;
        tx.execute(
            "DELETE FROM discussion_handoffs WHERE project=? AND id=? AND target=?",
            params![pid, id, target],
        )
        .map_err(|_| DB)?;
    } else if d["undo"] == true {
        let undone=tx.execute("DELETE FROM discussion_handoffs WHERE project=?1 AND id=?2 AND target=?3
          AND NOT EXISTS(SELECT 1 FROM discussion_briefs WHERE project=?1 AND id=?2)
          AND NOT EXISTS(SELECT 1 FROM native_fetches WHERE project=?1 AND id=?2 AND target=?3)
          AND NOT EXISTS(SELECT 1 FROM session_fetches WHERE project=?1 AND id=?2 AND target=?3)
          AND EXISTS(SELECT 1 FROM deliveries WHERE project=?1 AND id=?2 AND target=?3 AND state='delivered')
          AND NOT EXISTS(SELECT 1 FROM messages WHERE project=?1 AND json_extract(data,'$.parentId')=?4 AND json_extract(data,'$.from')=?3
             AND rowid>(SELECT rowid FROM messages WHERE project=?1 AND id=?2))",
          params![pid,id,target,root(&m)]).map_err(|_|DB)?;
        require(undone == 1, "接手会话已查阅或处理，请在原讨论继续。")?;
    } else {
        require(removed == 1, STALE)?
    }
    tx.commit().map_err(|_| DB)?;
    c.notify();
    Ok(json!({"ok":true}))
}
