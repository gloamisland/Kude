//! Local collaboration and desktop island projections. Keep raw bodies,
//! credentials, absolute paths and attachment contents out of the activity log.
use crate::{
    engine::{guid, hash, list, merge, name, now, Core},
    knowledge, messages, operations,
    service::Reply,
    tools::pick,
};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const ERROR: &str = "无法读取协作记录";
const STALE: &str = "请重新核对当前项目";
const READS:&str="SELECT r.rowid,r.actor,r.path,r.version,r.at,r.message,r.space,
    json_extract(m.data,'$.from'),json_extract(m.data,'$.parentId')
    FROM json_each(?) a CROSS JOIN tool_reads r ON r.project=? AND r.actor=json_extract(a.value,'$.id')
    LEFT JOIN messages m ON r.message=m.id AND m.project=r.project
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
    let source = knowledge::call(&c.paths.home, project, "status", &json!({}))?;
    let tx = c.db.unchecked_transaction().map_err(|_| ERROR)?;
    let mut items = Vec::new();
    if !scope.is_empty() {
        let mut stmt = tx.prepare(READS).map_err(|_| ERROR)?;
        let mut rows = stmt
            .query(params![
                json!(scope).to_string(),
                pid,
                name(&source["sourceId"])
            ])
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

// Collapse only a confirmed answer pair in the island. The full local activity
// log retains both records. Priority slots keep pending decisions visible.
fn recent(items: &[Value]) -> Vec<&Value> {
    let replies = list_replies(items);
    let preview = items
        .iter()
        .filter(|r| r["kind"] != "ask" || !replies.contains(name(&r["answerId"])))
        .collect::<Vec<_>>();
    let highlights = [
        preview.iter().find(|r| r["needsMe"] == true),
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
fn preview(c: &Core, pid: &str, d: &Value) -> Reply {
    let log = collaboration(c, pid, d)?;
    let items = list(&log["items"]);
    let roots = items
        .iter()
        .filter(|m| m["kind"] == "ask" && m["answerId"].is_string())
        .map(|m| (name(&m["answerId"]), m))
        .collect::<HashMap<_, _>>();
    let roster = c.roster(pid);
    let label = |id: &Value, title: &Value| {
        if let Some(a) = roster.iter().find(|a| {
            a["id"] == *id
                && a["local"] != true
                && a["host"] != "Human"
                && !name(&a["owner"]).is_empty()
        }) {
            json!(format!("{}的 {}", name(&a["owner"]), name(title)))
        } else {
            title.clone()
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
                "spaceName",
                "messageId",
                "status",
                "reason",
                "needsMe",
            ],
        );
        card["actorName"] = label(&m["actorId"], &m["actorName"]);
        if m["peerName"].is_string() {
            card["peerName"] = label(&m["peerId"], &m["peerName"]);
        } else if let Some(person) = list(&m["mentions"]).first() {
            card["peerName"] = label(&person["id"], &person["name"]);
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
    Ok(json!({"projectId":pid,"projectName":c.projects.get(pid).map(|p| &p["name"]),"items":cards}))
}

fn describe(project: &Value, m: &Value) -> Option<Value> {
    let source = list(&project["agents"]).iter().find(|a| {
        a["id"] == m["from"] && a["sample"] != true && list(&a["spaceIds"]).contains(&m["spaceId"])
    })?;
    let room = list(&project["spaces"])
        .iter()
        .find(|s| s["id"] == m["spaceId"])?;
    let body = m["body"].as_str()?;
    if m["kind"] != "decision"
        || m["to"] != project["humanId"]
        || m["status"] != "pending"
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
    let sender = if source["local"] == false && source["host"] != "Human" && !name(&source["owner"]).is_empty() {
        json!(format!("{}的 {}", name(&source["owner"]), name(&source["name"])))
    } else {
        source["name"].clone()
    };
    Some(
        json!({"project":project["name"],"space":room["name"],"sender":sender,"host":source["host"],"body":body,"createdAt":m["createdAt"]}),
    )
}

// Only the private desktop channel reaches this endpoint. Consume the ticket
// before re-reading the card so stale confirmations can never be replayed.
pub fn island(c: &mut Core, method: &str, d: &Value) -> Reply {
    let pid = name(&d["projectId"]);
    let p = c.projects.get(pid).ok_or(STALE)?;
    if c.current != pid || p["demo"] == true || c.revoked(pid) {
        return Err(STALE.into());
    }
    if method == "islandActivity" {
        return preview(c, pid, d);
    }
    if method != "islandDecision" {
        return Err(STALE.into());
    }
    if !d["ticket"].is_null() || !d["approved"].is_null() {
        if !c.review["ticket"].is_string()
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
    assert_eq!(describe(&project, &m).unwrap()["sender"], "Alice");
    let mut team = project.clone();
    team["agents"][0]["local"] = json!(false);
    team["agents"][0]["owner"] = json!("小林");
    assert_eq!(describe(&team, &m).unwrap()["sender"], "小林的 Alice");
    m["body"] = json!("x".repeat(601));
    assert!(describe(&project, &m).is_none());
    m["body"] = json!("unsafe\u{202e}");
    assert!(describe(&project, &m).is_none());
    let items = json!([{"key":"q","kind":"ask","answerId":"r"},{"key":"r","kind":"reply","messageId":"r","peerId":"a"},{"key":"wait","kind":"decision","needsMe":true}]);
    let cards = recent(list(&items));
    assert_eq!(cards.len(), 2);
    assert_eq!(cards[0]["key"], "wait");
    assert_eq!(cards[1]["key"], "r");
}
