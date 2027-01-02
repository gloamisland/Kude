//! Local collaboration and desktop notch projections. Keep raw bodies,
//! credentials, absolute paths and attachment contents out of the activity log.
use crate::{
    engine::{guid, hash, list, merge, name, now, Core},
    messages, operations,
    service::Reply,
    tools::pick,
};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const ERROR: &str = "无法读取协作记录";
const STALE: &str = "请重新核对当前项目";
const READS:&str="SELECT r.rowid,r.actor,r.path,r.version,r.at,r.message,r.space,
    json_extract(m.data,'$.from'),json_extract(m.data,'$.parentId'),q.question
    FROM json_each(?) a CROSS JOIN tool_reads r ON r.project=? AND r.actor=json_extract(a.value,'$.id')
    LEFT JOIN messages m ON r.message=m.id AND m.project=r.project
    LEFT JOIN read_questions q ON q.read_id=r.rowid AND q.project=r.project AND q.actor=r.actor AND q.at=r.at
    WHERE (r.message IS NULL AND r.source=?) OR
      (r.message IS NOT NULL AND r.space=json_extract(m.data,'$.spaceId')
       AND r.space IN (SELECT value FROM json_each(a.value,'$.spaces')))
    ORDER BY r.at DESC,r.rowid DESC LIMIT 100";

struct Directory<'a> {
    human: &'a str,
    rooms: HashMap<&'a str, &'a Value>,
    people: HashMap<&'a str, &'a Value>,
}
impl<'a> Directory<'a> {
    fn new(project: &'a Value, roster: &'a [Value]) -> Self {
        Self {
            human: name(&project["humanId"]),
            rooms: list(&project["spaces"])
                .iter()
                .map(|s| (name(&s["id"]), &s["name"]))
                .collect(),
            people: roster
                .iter()
                .filter(|r| r["sample"] != true)
                .map(|r| (name(&r["id"]), r))
                .collect(),
        }
    }
    fn label(&self, id: &str) -> &str {
        if id == self.human {
            "你"
        } else {
            self.people
                .get(id)
                .and_then(|p| p["name"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("项目成员")
        }
    }
    fn member(&self, id: &str, room: &str) -> bool {
        self.people
            .get(id)
            .is_some_and(|p| list(&p["spaceIds"]).iter().any(|s| s == room))
    }
    fn describe(&self, item: &mut Value, actor: &str, room: &str, peer: &str) {
        item["actorId"] = json!(actor);
        item["actorName"] = json!(self.label(actor));
        if let Some(title) = self.rooms.get(room) {
            item["spaceId"] = json!(room);
            item["spaceName"] = json!(title);
        }
        if !peer.is_empty() && peer != "*" {
            item["peerId"] = json!(peer);
            item["peerName"] = json!(self.label(peer));
        }
    }
    fn progress(&self, m: &Value) -> Value {
        let status = name(&m["status"]);
        let kind = name(&m["kind"]);
        let to = name(&m["to"]);
        let from = self.label(name(&m["from"]));
        let peer = self.label(to);
        let stage = |status: &str, reason: &str, wait: &str| {
            let mut data = json!({"status":status,"reason":reason,"needsMe":!wait.is_empty()&&wait==self.human});
            if !wait.is_empty() {
                data["waitingForId"] = json!(wait);
                data["waitingForName"] = json!(self.label(wait));
            }
            data
        };
        if status == "cancelled" {
            return stage("cancelled", "已停止投递", "");
        }
        if kind == "decision" {
            if status == "pending" {
                return stage(status, &format!("{from} 请你作出决定"), to);
            }
            return stage(
                status,
                if status == "approved" {
                    "你已批准"
                } else {
                    "你已驳回"
                },
                "",
            );
        }
        if kind == "ask" {
            if m["answerId"].is_string() {
                let author = m["latestAnsweredBy"]
                    .as_str()
                    .unwrap_or(name(&m["answeredBy"]));
                return stage("answered", &format!("{} 已答复", self.label(author)), "");
            }
            if m["ownerHelp"].is_string() && m["ownerHelp"] != m["acceptedBy"] {
                return stage(
                    "referred",
                    &format!("{peer} 将问题转交给你判断"),
                    name(&m["ownerHelp"]),
                );
            }
            if let Some(owner) = m["acceptedBy"].as_str() {
                return stage(
                    "accepted",
                    &format!("{} 已接手，待答复", self.label(owner)),
                    owner,
                );
            }
            if status == "queued" {
                return stage(status, &format!("等待投递给 {peer}"), to);
            }
            if to == self.human {
                return stage(status, &format!("{from} 直接向你提问"), to);
            }
            if m["sessionFetchedAt"].is_number() {
                return stage("fetched", &format!("{peer} 已取回问题，待答复"), to);
            }
            if status == "read" {
                return stage(status, &format!("{peer} 已标记已读，待答复"), to);
            }
            return stage("delivered", &format!("已送达，等待 {peer} 答复"), to);
        }
        if status == "queued" {
            if to == "*" {
                return stage(status, "仍有消息待投递", "");
            }
            return stage(status, &format!("等待投递给 {peer}"), to);
        }
        if to == "*" {
            return stage(
                status,
                if kind == "reply" {
                    "已回复空间讨论"
                } else {
                    "已发布空间消息"
                },
                "",
            );
        }
        if m["sessionFetchedAt"].is_number() {
            return stage("fetched", &format!("{peer} 已取回答复"), "");
        }
        stage(
            status,
            if status == "read" {
                "对方已标记已读"
            } else {
                "答复已送达"
            },
            "",
        )
    }

    fn message(&self, m: &Value) -> Option<Value> {
        let (from, to, room) = (name(&m["from"]), name(&m["to"]), name(&m["spaceId"]));
        if !self.rooms.contains_key(room)
            || !self.member(from, room)
            || to != "*" && !self.member(to, room)
        {
            return None;
        }
        if self.people[from]["host"] == "Human"
            && self.people.get(to).is_some_and(|p| p["host"] == "Human")
        {
            return None;
        }
        let mentions = list(&m["mentions"])
            .iter()
            .filter(|v| self.member(name(v), room))
            .map(|id| json!({"id":id,"name":self.label(name(id))}))
            .collect::<Vec<_>>();
        let mut item = json!({"key":format!("message:{}",name(&m["id"])),"kind":m["kind"],"at":m["createdAt"],"messageId":m["id"]});
        self.describe(&mut item, from, room, to);
        if m["parentId"].is_string() {
            item["parentId"] = m["parentId"].clone();
        }
        if m["answerId"].is_string() {
            item["answerId"] = m["latestAnswerId"]
                .as_str()
                .map_or_else(|| m["answerId"].clone(), |id| json!(id));
        }
        if m["sessionFetchedAt"].is_number() {
            item["fetchedAt"] = m["sessionFetchedAt"].clone();
        }
        if !mentions.is_empty() {
            item["mentions"] = Value::Array(mentions);
        }
        merge(&mut item, self.progress(m));
        Some(item)
    }
}

pub fn collaboration(c: &Core, pid: &str, _d: &Value) -> Reply {
    activity_log(c, pid, false)
}
fn activity_log(c: &Core, pid: &str, notch: bool) -> Reply {
    let project = c.projects.get(pid).ok_or(STALE)?;
    if c.revoked(pid) {
        return Err(STALE.into());
    }
    let roster = c.roster(pid);
    let dir = Directory::new(project, &roster);
    let scope = list(&project["agents"])
        .iter()
        .filter(|a| a["sample"] != true)
        .filter_map(|a| {
            let spaces = list(&a["spaceIds"])
                .iter()
                .filter(|s| dir.rooms.contains_key(name(s)))
                .collect::<Vec<_>>();
            (!spaces.is_empty()).then(|| json!({"id":a["id"],"spaces":spaces}))
        })
        .collect::<Vec<_>>();
    // Match read_file's namespace. Never carry local reads into a shared project.
    let source = if project["credentials"].is_null() {
        "library-local"
    } else {
        "library-team"
    };
    let tx = c.db.unchecked_transaction().map_err(|_| ERROR)?;
    let mut items = Vec::new();
    // Direct plugin reads have no paired actor. Keep the most recent local
    // reference actionable without inventing a session or storing a transcript.
    if let Some(r) = c.library_reads.get(pid).filter(|r| r.direct && r.team == (source == "library-team")) {
        items.push(json!({"key":format!("material:{}",r.at),"kind":"file","at":r.at,
            "path":r.path,"version":r.version.to_string(),"actorName":"本机 Agent",
            "status":"read","reason":"已查阅项目资料","needsMe":false}));
    }
    if !scope.is_empty() {
        let mut stmt = tx.prepare(READS).map_err(|_| ERROR)?;
        let mut rows = stmt
            .query(params![json!(scope).to_string(), pid, source])
            .map_err(|_| ERROR)?;
        while let Some(row) = rows.next().map_err(|_| ERROR)? {
            let get = |i: usize| {
                row.get::<_, Option<String>>(i)
                    .map_err(|_| ERROR)
                    .map(Option::unwrap_or_default)
            };
            let (actor, message, room, sender, parent) =
                (get(1)?, get(5)?, get(6)?, get(7)?, get(8)?);
            let attachment = !message.is_empty();
            if attachment && !dir.member(&sender, &room) {
                continue;
            }
            let mut item = json!({"key":format!("read:{}",row.get::<_,i64>(0).map_err(|_|ERROR)?),
                "kind":if attachment{"attachment"}else{"file"},"at":row.get::<_,i64>(4).map_err(|_|ERROR)?,
                "path":get(2)?,"version":get(3)?,"status":"read",
                "reason":if attachment{"已查阅消息附件"}else{"已查阅项目资料"},"needsMe":false});
            if attachment {
                item["messageId"] = json!(message);
                if !parent.is_empty() {
                    item["parentId"] = json!(parent);
                }
                dir.describe(&mut item, &actor, &room, &sender);
            } else {
                dir.describe(&mut item, &actor, "", "");
                if notch {
                    item["relatedAsk"] = json!(get(9)?);
                }
            }
            items.push(item);
        }
    }
    for m in messages::rows(&tx, "ORDER BY rowid DESC LIMIT 100", [pid])? {
        if let Some(item) = dir.message(&m) {
            items.push(item);
        }
    }
    items.sort_by_key(|item| std::cmp::Reverse(item["at"].as_i64().unwrap_or_default()));
    items.truncate(100);
    Ok(json!({"projectId":pid,"revision":c.revision,"items":items}))
}

fn snippet(c: &Core, pid: &str, id: &Value) -> Option<String> {
    let m = c.message(pid, id.as_str()?).ok()?;
    if m["status"] == "cancelled" || !matches!(m["kind"].as_str(), Some("ask" | "reply")) {
        return None;
    }
    let text = name(&m["body"])
        .split(|ch: char| {
            ch.is_whitespace() || matches!(ch,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut short = text.chars().take(76).collect::<String>();
    if text.chars().nth(76).is_some() {
        short.push('…');
    }
    Some(short)
}

// Collapse only a confirmed answer pair in the notch. The full local activity
// log retains both records. Priority slots keep pending decisions visible.
fn recent(items: &[Value]) -> Vec<&Value> {
    let replies = list_replies(items);
    let preview = items
        .iter()
        .filter(|r| r["kind"] != "ask" || !replies.contains(name(&r["answerId"])))
        .collect::<Vec<_>>();
    let highlights = [
        preview.iter().find(|r| r["needsMe"] == true),
        // The current result belongs above older waits and unrelated reads.
        preview.first(),
        preview
            .iter()
            .find(|r| r["waitingForId"].is_string() && r["needsMe"] != true),
        preview.iter().find(|r| r["path"].is_string()),
        preview.iter().find(|r| {
            r["peerId"].is_string() && !r["path"].is_string() && !r["waitingForId"].is_string()
        }),
    ];
    let mut seen = HashSet::new();
    highlights
        .into_iter()
        .flatten()
        .chain(&preview)
        .copied()
        .filter(|r| seen.insert(name(&r["key"])))
        .take(12)
        .collect()
}
fn list_replies(items: &[Value]) -> HashSet<&str> {
    items
        .iter()
        .filter(|r| r["kind"] == "reply")
        .filter_map(|r| r["messageId"].as_str())
        .collect()
}
fn notch_owner(actor: &Value) -> &str {
    if actor["host"] == "Human" {
        ""
    } else if actor["local"] == true {
        "我"
    } else {
        name(&actor["owner"])
    }
}
fn notch_name(actor: &Value, title: &Value) -> Value {
    let owner = notch_owner(actor);
    if owner.is_empty() {
        title.clone()
    } else {
        json!(format!("{owner}的{}", name(title)))
    }
}
// A decision writes its result and a separate reply to the requesting
// session. Show one event at the time of the decision. Do not fold any
// replies from different participants, rooms, or unrelated questions.
fn fold_decisions(items: &mut Vec<Value>) {
    let resolved: HashMap<_, _> = items
        .iter()
        .enumerate()
        .filter(|(_, m)| {
            m["kind"] == "decision" && matches!(name(&m["status"]), "approved" | "rejected")
        })
        .filter_map(|(i, m)| Some((m["messageId"].as_str()?, i)))
        .collect();
    // Input is newest first. Keep the first chronological receipt per decision.
    // Their timestamps can be identical, so match by identity, never by time.
    let mut pairs = HashMap::new();
    for (i, m) in items.iter().enumerate() {
        if m["kind"] != "reply" {
            continue;
        }
        let Some(&index) = resolved.get(name(&m["parentId"])) else {
            continue;
        };
        let request = &items[index];
        if m["actorId"] == request["peerId"]
            && m["peerId"] == request["actorId"]
            && m["spaceId"] == request["spaceId"]
        {
            pairs.insert(index, i);
        }
    }
    for (original, receipt) in pairs {
        let mut event = items[original].take();
        event["at"] = items[receipt]["at"].take();
        items[receipt] = event;
    }
    items.retain(|m| !m.is_null());
}

#[test]
fn notch_groups_only_the_matching_decision_receipt() {
    let request = json!({"kind":"decision","status":"approved","messageId":"d","actorId":"agent","peerId":"me","spaceId":"s","at":42});
    let receipt = json!({"kind":"reply","parentId":"d","actorId":"me","peerId":"agent","spaceId":"s","at":42});
    let other = json!({"kind":"reply","parentId":"d","actorId":"me","peerId":"agent","spaceId":"other","at":43});
    let mut rows = vec![other.clone(), request.clone(), receipt];
    fold_decisions(&mut rows);
    assert_eq!(rows, vec![other, request]);
}

// Keep just one recent visit per document revision and question. The
// operator's full log remains intact. A neighbouring read or matching
// basename never establishes a connection between two events.
fn group_reads(items: &mut Vec<Value>) {
    let questions: HashMap<_, _> = items
        .iter()
        .filter(|m| m["kind"] == "ask" && m["status"] != "cancelled")
        .map(|m| {
            (
                name(&m["messageId"]).to_owned(),
                (m["peerId"].clone(), m["key"].clone()),
            )
        })
        .collect();
    let mut latest = HashMap::<_, (usize, i64)>::new();
    for i in 0..items.len() {
        let m = &mut items[i];
        let id = match name(&m["kind"]) {
            "file" => name(&m["relatedAsk"]),
            "attachment" => name(&m["messageId"]),
            _ => continue,
        };
        if let Some((peer, key)) = questions.get(id) {
            if peer == &m["actorId"] {
                m["trailFor"] = key.clone();
            }
        }
        let signature = ["actorId", "path", "version", "messageId", "trailFor"]
            .map(|field| name(&m[field]).to_owned());
        let time = m["at"].as_i64().unwrap_or_default();
        if let Some(&(j, start)) = latest.get(&signature) {
            if (0..120_000).contains(&start.saturating_sub(time)) {
                *m = Value::Null;
                items[j]["visits"] = json!(items[j]["visits"].as_u64().unwrap_or(1) + 1);
                continue;
            }
        }
        latest.insert(signature, (i, time));
    }
    items.retain(|m| !m.is_null());
}

fn preview(c: &Core, pid: &str, d: &Value) -> Reply {
    let mut log = activity_log(c, pid, true)?;
    let items = log["items"].as_array_mut().ok_or(ERROR)?;
    fold_decisions(items);
    group_reads(items);
    let roots = items
        .iter()
        .filter(|m| m["kind"] == "ask" && m["answerId"].is_string())
        .map(|m| (name(&m["answerId"]), m))
        .collect::<HashMap<_, _>>();
    let roster = c.roster(pid);
    let label = |card: &mut Value, role: &str, id: &Value, title: &Value| {
        let field = format!("{role}Name");
        if let Some(actor) = roster.iter().find(|a| a["id"] == *id) {
            card[&field] = notch_name(actor, title);
            let owner = notch_owner(actor);
            if !owner.is_empty() {
                card[format!("{role}Owner")] = json!(owner);
            }
        } else {
            card[&field] = title.clone();
        }
    };
    let mut cards = vec![];
    for m in recent(items) {
        let mut card = pick(
            m,
            &[
                "key",
                "kind",
                "at",
                "actorId",
                "trailFor",
                "visits",
                "spaceName",
                "messageId",
                "status",
                "reason",
                "needsMe",
            ],
        );
        if m["path"].is_string() && m["kind"] == "file" {
            if let Some(version) = m["version"]
                .as_str()
                .filter(|s| s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit()))
            {
                card["version"] = json!(version);
            }
        }
        label(&mut card, "actor", &m["actorId"], &m["actorName"]);
        if m["kind"] == "ask" && m["needsMe"] == true {
            card["quickReply"] = json!(
                m["status"] != "referred"
                    && m["parentId"].is_null()
                    && c.message(pid, name(&m["messageId"]))
                        .ok()
                        .is_some_and(|question| question["ownerHelp"].is_null()
                            && describe_message(&c.projects[pid], &question).is_some())
            );
        }
        if m["peerName"].is_string() {
            label(&mut card, "peer", &m["peerId"], &m["peerName"]);
        } else if let Some(person) = list(&m["mentions"]).first() {
            label(&mut card, "peer", &person["id"], &person["name"]);
        }
        if let Some(path) = m["path"].as_str() {
            card["file"] = json!(path.rsplit('/').next());
        }
        card["waiting"] = json!(m["waitingForId"].is_string());
        let root = if m["kind"] == "reply" {
            roots.get(name(&m["messageId"])).copied()
        } else {
            None
        };
        if let Some(ask) = root {
            card["questionKey"] = ask["key"].clone();
            card["askedAt"] = ask["at"].clone();
        }
        if d["previewText"] == true && (root.is_some() || m["kind"] == "ask") {
            if let Some(s) = snippet(c, pid, &root.unwrap_or(m)["messageId"]) {
                card["questionPreview"] = json!(s);
            }
            if root.is_some() {
                if let Some(s) = snippet(c, pid, &m["messageId"]) {
                    card["answerPreview"] = json!(s);
                }
            }
        }
        cards.push(card);
    }
    let mut result = json!({"projectId":pid,"projectName":c.projects.get(pid).map(|p| &p["name"]),"items":cards});
    // Passive refreshes get only the reference. An explicit preview can
    // request a bounded explanation, never the draft body or full path.
    if d["draftHint"] == true {
        let team = !c.projects[pid]["credentials"].is_null();
        if let Ok((id, actor, path)) = c.db.query_row(
            "SELECT id,actor,path FROM library_drafts
             WHERE project=? AND team=? AND status='pending' ORDER BY at DESC,rowid DESC LIMIT 1",
            params![pid, team],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        ) {
            let mut draft = json!({"id":id, "file":path.rsplit('/').next()});
            if let Some(author) = roster
                .iter()
                .find(|a| a["id"] == actor && a["local"] == true)
            {
                label(&mut draft, "actor", &author["id"], &author["name"]);
            }
            result["draft"] = draft;
        }
    }
    Ok(result)
}

fn describe(project: &Value, m: &Value) -> Option<Value> {
    if m["kind"] != "decision" || m["status"] != "pending" {
        return None;
    }
    describe_message(project, m)
}

fn describe_message(project: &Value, m: &Value) -> Option<Value> {
    let source = list(&project["agents"]).iter().find(|a| {
        a["id"] == m["from"] && a["sample"] != true && list(&a["spaceIds"]).contains(&m["spaceId"])
    })?;
    let room = list(&project["spaces"])
        .iter()
        .find(|s| s["id"] == m["spaceId"])?;
    let body = m["body"].as_str()?;
    if m["to"] != project["humanId"]
        || !m["attachment"].is_null()
        || !m["fileName"].is_null()
        || body.is_empty()
        || body.encode_utf16().count() > 600
        || body
            .chars()
            .any(|ch| matches!(ch,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        return None;
    }
    // A locally registered agent can lack the roster's derived local flag.
    let sender = if source["local"].is_null() && name(&source["owner"]).is_empty() {
        json!(format!("我的{}", name(&source["name"])))
    } else {
        notch_name(source, &source["name"])
    };
    Some(
        json!({"project":project["name"],"space":room["name"],"sender":sender,"host":source["host"],"body":body,"createdAt":m["createdAt"]}),
    )
}

// Only plain questions addressed to the human. Never answer on behalf
// of a session or infer a recipient from a room mention or a referral.
fn quick_reply(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let mid = name(&d["messageId"]);
    let m = c.message(pid, mid)?;
    if m["kind"] != "ask"
        || m["status"] == "cancelled"
        || !m["answerId"].is_null()
        || !m["answeredAt"].is_null()
        || !m["parentId"].is_null()
        || !m["ownerHelp"].is_null()
        || c.db.query_row("SELECT EXISTS(SELECT 1 FROM messages WHERE project=? AND json_extract(data,'$.parentId')=? AND json_extract(data,'$.kind')='reply')",params![pid,mid], |r|r.get::<_,bool>(0)).map_err(|_|ERROR)?
    {
        return Err(STALE.into());
    }
    let p = &c.projects[pid];
    let mut card = describe_message(p, &m).ok_or(STALE)?;
    let snapshot = hash(
        json!([card, m["from"], m["spaceId"]])
            .to_string()
            .as_bytes(),
    );
    if d["ticket"].is_null() && d["text"].is_null() {
        let ticket = guid();
        c.review = json!({"mode":"reply","id":mid,"projectId":pid,"ticket":ticket,"until":now()+300000,"snapshot":snapshot});
        card["ticket"] = json!(ticket);
        return Ok(card);
    }
    let text = name(&d["text"]).trim();
    if text.is_empty()
        || text.encode_utf16().count() > 600
        || !d["ticket"].is_string()
        || d["ticket"] != c.review["ticket"]
        || c.review["mode"] != "reply"
    {
        return Err(STALE.into());
    }
    let seen = c.review.take();
    if seen["projectId"] != pid
        || seen["id"] != mid
        || seen["until"].as_u64().unwrap_or_default() <= now()
        || seen["snapshot"] != snapshot
    {
        return Err(STALE.into());
    }
    operations::action(
        c,
        "send",
        &json!({"projectId":pid,"parentId":mid,"spaceId":m["spaceId"],"kind":"reply","to":m["from"],"expectedReplyTip":mid,"body":text}),
    )?;
    Ok(json!({"recorded":true}))
}

// Resolve the displayed record again on every poll, including after a remote read.
// The panel supplies no path. A different revision must never replace the one seen.
fn read_material(c: &mut Core, pid: &str, request: &Value) -> Reply {
    let p = c.projects.get(pid).ok_or(STALE)?;
    if c.current != pid || c.revoked(pid) || p["demo"] == true || request["scope"] != pid {
        return Err(STALE.into());
    }
    let mut log = activity_log(c, pid, true)?;
    let items = log["items"].as_array_mut().ok_or(ERROR)?;
    fold_decisions(items);
    group_reads(items);
    let row = recent(items)
        .into_iter()
        .find(|r| r["kind"] == "file" && r["key"] == request["key"] && r["version"] == request["version"])
        .ok_or(STALE)?;
    let version = name(&row["version"]).parse::<u64>().ok().filter(|v| *v > 0).ok_or(STALE)?;
    let query = json!({"projectId":pid,"op":"read","path":row["path"],"version":version,
        "metadataOnly":true,"_request":c.request_id,"expectedTeam":!p["credentials"].is_null()});
    let doc = crate::team::action(c, "library", &query).ok_or(ERROR)??;
    if doc["version"] != version || doc["path"] != row["path"] || !doc["content"].is_string() {
        return Err(STALE.into());
    }
    let mut chars = name(&doc["content"]).chars();
    let text = chars.by_ref().take(1400).collect::<String>();
    Ok(json!({"project":c.projects[pid]["name"],"path":row["path"],"version":version,
        "excerpt":text,"truncated":chars.next().is_some()}))
}

// Only the private desktop channel reaches this endpoint. Consume the ticket
// before re-reading the card so stale confirmations can never be replayed.
pub fn notch(c: &mut Core, method: &str, d: &Value) -> Reply {
    let pid = name(&d["projectId"]);
    if method == "notchActivity" && !d["reading"].is_null() {
        let result = read_material(c, pid, &d["reading"]);
        if result.as_ref().is_err_and(|e| e != "@wait") {
            crate::team::cancel_notch_read(c);
        }
        return result;
    }
    let p = c.projects.get(pid).ok_or(STALE)?;
    if c.current != pid || p["demo"] == true || c.revoked(pid) {
        return Err(STALE.into());
    }
    if method == "notchActivity" {
        if !d["draft"].is_null() {
            let request = &d["draft"];
            if d["draftHint"] != true || request["scope"] != pid || !request["id"].is_string() {
                return Err(STALE.into());
            }
            let team = !p["credentials"].is_null();
            return c.db.query_row(
                "SELECT id,base,substr(note,1,420),length(note)>420
                 FROM library_drafts WHERE project=? AND team=? AND id=? AND status='pending'",
                params![pid, team, name(&request["id"])],
                |row| Ok(json!({
                    "id":row.get::<_,String>(0)?, "base":row.get::<_,u64>(1)?,
                    "note":row.get::<_,String>(2)?, "truncated":row.get::<_,bool>(3)?,
                    "team":team
                })),
            ).map_err(|_| "草稿已变动，请重新查看".into());
        }
        return preview(c, pid, d);
    }
    if method == "notchReply" {
        return quick_reply(c, pid, d);
    }
    if method != "notchDecision" {
        return Err(STALE.into());
    }
    if !d["ticket"].is_null() || !d["approved"].is_null() {
        if c.review["mode"] == "reply"
            || !c.review["ticket"].is_string()
            || c.review["ticket"] != d["ticket"]
            || !d["approved"].is_boolean()
        {
            return Err("请重新查看决策".into());
        }
        let seen = c.review.take();
        let latest = c
            .message(pid, name(&seen["id"]))
            .ok()
            .and_then(|m| describe(p, &m));
        if seen["projectId"] != pid
            || seen["until"].as_u64().unwrap_or_default() <= now()
            || !latest.is_some_and(|card| seen["snapshot"] == hash(card.to_string().as_bytes()))
        {
            return Err("决策已变化，请重新查看".into());
        }
        operations::action(
            c,
            "decide",
            &json!({"projectId":pid,"id":seen["id"],"approved":d["approved"],"body":""}),
        )?;
        return Ok(json!({"recorded":true}));
    }
    c.review = Value::Null;
    let mut rows = messages::rows(
        &c.db,
        "AND json_extract(data,'$.kind')='decision' AND json_extract(data,'$.to')=?
        AND json_extract(data,'$.status')='pending' ORDER BY rowid DESC LIMIT 1000",
        params![pid, name(&p["humanId"])],
    )?;
    rows.reverse();
    let index = if !d["messageId"].is_null() {
        rows.iter().position(|m| m["id"] == d["messageId"])
    } else if d.get("index").is_none() {
        Some(0)
    } else {
        d["index"].as_u64().and_then(|n| n.try_into().ok())
    };
    let index = index
        .filter(|i| *i < rows.len())
        .ok_or("没有对应的待决策请求")?;
    let m = &rows[index];
    let mut response = json!({"index":index,"total":rows.len(),"target":m["id"]});
    let Some(card) = describe(p, m) else {
        response["full"] = json!(true);
        return Ok(response);
    };
    let ticket = guid();
    c.review = json!({"ticket":ticket,"projectId":pid,"id":m["id"],"until":now()+90000,"snapshot":hash(card.to_string().as_bytes())});
    response["ticket"] = json!(ticket);
    merge(&mut response, card);
    Ok(response)
}

#[test]
fn desktop_filters_pairs_and_decisions() {
    let project = json!({"humanId":"owner","name":"P","spaces":[{"id":"s","name":"Room"}],"agents":[{"id":"a","host":"Codex","name":"Alice","spaceIds":["s"]}]});
    let mut m = json!({"id":"q","kind":"decision","from":"a","to":"owner","spaceId":"s","status":"pending","body":"Approve?"});
    assert_eq!(describe(&project, &m).unwrap()["sender"], "我的Alice");
    let mut team = project.clone();
    team["agents"][0]["local"] = json!(false);
    team["agents"][0]["owner"] = json!("小林");
    assert_eq!(describe(&team, &m).unwrap()["sender"], "小林的Alice");
    m["body"] = json!("x".repeat(601));
    assert!(describe(&project, &m).is_none());
    m["body"] = json!("unsafe\u{202e}");
    assert!(describe(&project, &m).is_none());
    let items = json!([{"key":"q","kind":"ask","answerId":"r"},{"key":"r","kind":"reply","messageId":"r","peerId":"a"},{"key":"wait","kind":"decision","needsMe":true}]);
    let cards = recent(list(&items));
    assert_eq!(cards.len(), 2);
    assert_eq!(cards[0]["key"], "wait");
    assert_eq!(cards[1]["key"], "r");
    let timeline = json!([{"key":"new","kind":"reply","messageId":"r"},{"key":"old","kind":"ask","waitingForId":"a"},{"key":"file","path":"notes.md"}]);
    assert_eq!(recent(list(&timeline))[0]["key"], "new");
    assert_eq!(
        notch_name(&json!({"local":true,"host":"Other"}), &json!("排版")),
        "我的排版"
    );
}
