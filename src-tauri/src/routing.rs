//! Local commands run on the workspace connection under one immediate transaction.
//! No network I/O takes place until SQLite commits and the caller flushes.
use crate::inbound::{attachment, group, id};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    time::{SystemTime, UNIX_EPOCH},
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn check(ok: bool, msg: &'static str) -> Result<()> {
    if !ok {
        return Err(msg.into());
    }
    Ok(())
}
fn name(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn body(v: &Value, limit: usize) -> Result<&str> {
    let s = v
        .as_str()
        .ok_or("消息必须是文本")?
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    check(
        !s.contains('\0') && s.encode_utf16().count() <= limit,
        "内容格式不正确或超过长度限制",
    )?;
    Ok(s)
}
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn guid() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn present(a: &Value, space: &Value) -> bool {
    a["spaceIds"].as_array().is_some_and(|v| v.contains(space))
}
fn eligible(a: &Value, space: &Value) -> bool {
    a["sample"] != true && present(a, space)
}
fn snapshot(a: &Value, keys: &[&str]) -> Value {
    let mut obj = json!({});
    for k in keys {
        if let Some(v) = a.get(k) {
            obj[*k] = v.clone()
        }
    }
    obj
}
fn matches_address(a: &Value, b: &Value, keys: &[&str]) -> bool {
    keys.iter().all(|k| b[*k] == name(&a[*k]))
}
struct Router<'a> {
    db: &'a Connection,
    project: &'a str,
    human: &'a str,
    peers: &'a [Value],
    input: &'a Value,
    now: u64,
}
pub fn dispatch(db: &mut Connection, p: &Value) -> Result<Value> {
    let op = p["op"].as_str().ok_or("未知操作")?;
    let tx =
        db.transaction_with_behavior(if matches!(op, "open" | "preview" | "replyAudience") {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        })?;
    let result = dispatch_in(&tx, p)?;
    tx.commit()?;
    Ok(result)
}
// A private handoff must persist its question and its exclusive assignment together.
pub(crate) fn dispatch_in(tx: &rusqlite::Transaction<'_>, p: &Value) -> Result<Value> {
    let op = p["op"].as_str().ok_or("未知操作")?;
    let r = Router {
        db: tx,
        project: p["project"].as_str().ok_or("缺少项目")?,
        human: p["humanId"].as_str().ok_or("缺少负责人")?,
        peers: p["roster"].as_array().ok_or("缺少成员")?,
        input: p,
        now: SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64,
    };
    let actor = name(&p["actor"]);
    let mid = name(&p["id"]);
    let result = match op {
        "preview" => r.preview(actor)?,
        "replyAudience" => r.reply_audience(actor, mid)?,
        "send" => r.send(actor, &p["message"])?,
        "open" => r.open(actor, mid)?,
        "reply" => r.reply(actor, mid)?,
        "refer" => r.refer(actor, mid)?,
        "accept" => r.accept(actor, mid)?,
        "decide" => r.decide(mid)?,
        "read" => {
            let m = r.message(mid)?;
            check(
                !m.is_null()
                    && present(p, &m["spaceId"])
                    && r.member(actor, &m["spaceId"])["local"] == true,
                "未找到指定的收件",
            )?;
            r.read(&m, actor)?;
            json!({"ok":true})
        }
        _ => return Err("不支持的消息操作".into()),
    };
    Ok(result)
}
impl Router<'_> {
    fn member(&self, who: &str, space: &Value) -> &Value {
        self.peers
            .iter()
            .find(|a| a["id"] == who && present(a, space))
            .unwrap_or(&Value::Null)
    }
    fn exists(&self, space: &Value) -> bool {
        space.is_string()
            && self.input["spaces"]
                .as_array()
                .is_some_and(|s| s.contains(space))
    }
    fn message(&self, mid: &str) -> Result<Value> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT data FROM messages WHERE project=? AND id=?",
                params![self.project, mid],
                |r| r.get(0),
            )
            .optional()?;
        Ok(match raw {
            Some(s) => serde_json::from_str(&s)?,
            None => Value::Null,
        })
    }
    fn delivery(&self, mid: &str, who: &str) -> Result<(String, Value)> {
        let row:Option<(String,Option<String>)>=self.db.query_row("SELECT d.state,m.binding FROM deliveries d LEFT JOIN delivery_meta m USING(project,id,target) WHERE d.project=? AND d.id=? AND d.target=?",params![self.project,mid,who],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let (state, raw) = row.unwrap_or_default();
        Ok((state, serde_json::from_str(raw.as_deref().unwrap_or("{}"))?))
    }
    fn participants(&self, root: &Value) -> Result<HashSet<String>> {
        let mid = name(&root["id"]);
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT addresses FROM audiences WHERE project=? AND id=?",
                params![self.project, mid],
                |r| r.get(0),
            )
            .optional()?;
        let mut ids: HashSet<String> = if let Some(s) = &raw {
            serde_json::from_str(s)?
        } else {
            HashSet::from([name(&root["from"]).to_owned()])
        };
        let mut stmt = self
            .db
            .prepare_cached("SELECT target,state FROM deliveries WHERE project=? AND id=?")?;
        let mut rows = stmt.query(params![self.project, mid])?;
        while let Some(row) = rows.next()? {
            let who: String = row.get(0)?;
            if row.get::<_, String>(1)? == "cancelled" {
                ids.remove(&who);
            } else if raw.is_none() {
                ids.insert(who);
            }
        }
        Ok(ids)
    }
    fn version(&self, actor: &str, space: &Value, kind: &str, targets: &[&Value]) -> String {
        let mut rows: Vec<Value> = targets
            .iter()
            .map(|a| {
                json!([
                    a["id"],
                    a["name"],
                    a["owner"],
                    a["host"],
                    name(&a["role"]),
                    a["paused"] == true
                ])
            })
            .collect();
        rows.sort_by(|a, b| name(&a[0]).cmp(name(&b[0])));
        hash(&json!([self.project, actor, space, kind, rows]).to_string())
    }
    fn targets(
        &self,
        actor: &str,
        space: &Value,
        participants: Option<&HashSet<String>>,
    ) -> Vec<&Value> {
        self.peers
            .iter()
            .filter(|a| {
                eligible(a, space)
                    && a["id"] != actor
                    && participants.is_none_or(|set| set.contains(name(&a["id"])))
            })
            .collect()
    }
    fn reply_audience(&self, actor: &str, mid: &str) -> Result<Value> {
        let space = &self.input["spaceId"];
        let root = self.message(mid)?;
        check(
            id(&self.input["id"])
                && root["kind"] == "post"
                && root["to"] == "*"
                && root["spaceId"] == *space
                && root["parentId"].is_null()
                && self.exists(space)
                && self.member(actor, space)["local"] == true,
            "无法核对原讨论的收件范围",
        )?;
        let participants = self.participants(&root)?;
        check(participants.contains(actor), "当前身份未参与原讨论")?;
        let mut targets: Vec<_> = self
            .targets(actor, space, Some(&participants))
            .into_iter()
            .map(|a| name(&a["id"]))
            .collect();
        targets.sort_unstable();
        Ok(json!(targets))
    }
    fn preview(&self, actor: &str) -> Result<Value> {
        let p = self.input;
        let space = &p["spaceId"];
        let sender = self.member(actor, space);
        check(
            sender["local"] == true && sender["paused"] != true && self.exists(space),
            "不在当前空间",
        )?;
        let mut targets = self.targets(actor, space, None);
        targets.sort_by_key(|a| name(&a["id"]));
        let version = self.version(actor, space, "post", &targets);
        let offset = p["offset"].as_u64().ok_or("收件人起始位置无效")? as usize;
        check(offset == 0 || offset < targets.len(), "收件人起始位置无效")?;
        check(
            offset == 0 && p.get("audienceVersion").is_none() || p["audienceVersion"] == version,
            "收件范围已变化或缺少版本，请从第一页重新核对",
        )?;
        let recipients: Vec<Value> = targets
            .iter()
            .skip(offset)
            .take(24)
            .map(|a| {
                let mut row = snapshot(a, &["id", "name", "host", "owner"]);
                let role: Vec<u16> = name(&a["role"]).encode_utf16().take(241).collect();
                if role.len() > 240 {
                    row["roleTruncated"] = json!(true)
                }
                row["role"] = json!(String::from_utf16_lossy(&role[..role.len().min(240)]));
                row["paused"] = json!(a["paused"] == true);
                row
            })
            .collect();
        Ok(
            json!({"spaceId":space,"audienceVersion":version,"count":targets.len(),"nextOffset":(offset+24<targets.len()).then_some(offset+24),"recipients":recipients,"notice":"包括离线、暂停的身份和成员。仅预览本机已同步的名单，不代表授权。核对全部页面后，已授权的 post_update 必须带上 audienceVersion，变化后停止并重新核对。"}),
        )
    }
    fn tip(&self, parent: &str, space: &Value, expected: &Value) -> Result<bool> {
        let tip:Option<String>=self.db.query_row("SELECT id FROM messages INDEXED BY message_thread WHERE project=? AND json_extract(data,'$.parentId')=? AND json_extract(data,'$.kind')='reply' AND json_extract(data,'$.spaceId')=? ORDER BY rowid DESC LIMIT 1",params![self.project,parent,name(space)],|r|r.get(0)).optional()?;
        Ok(expected.as_str() == Some(tip.as_deref().unwrap_or(parent)))
    }
    fn send(&self, actor: &str, p: &Value) -> Result<Value> {
        let space = &p["spaceId"];
        let sender = self.member(actor, space);
        check(
            sender["local"] == true && sender["paused"] != true,
            "当前身份未加入此空间或已暂停",
        )?;
        check(self.exists(space), "空间不存在")?;
        let kind = name(&p["kind"]);
        let to = name(&p["to"]);
        let parent = &p["parentId"];
        let body = body(&p["body"], 8000)?;
        check(!body.is_empty(), "请填写必要信息")?;
        let mid = guid();
        let mut m = json!({"id":mid,"from":actor,"to":to,"spaceId":space,"kind":kind,"parentId":parent,"body":body,"createdAt":self.now});
        if p.get("fileText").is_some() || p.get("fileName").is_some() {
            check(matches!(kind, "ask" | "post" | "reply"), "此消息不能带附件")?;
            let text = name(&p["fileText"]);
            let file = json!({"attachment":{"name":p["fileName"],"bytes":text.len(),"sha256":hash(text)},"fileText":text});
            m["attachment"] = attachment(&file)
                .ok_or("请使用 8 KiB 以内的非空 UTF-8 文本和普通的 .txt、.md 或 .json 文件名")?;
        }
        if let Some(ids) = p.get("mentions") {
            check(
                matches!(kind, "post" | "reply")
                    && to == "*"
                    && group(ids, 8)
                    && (p.get("expectedAudience").is_some() || p.get("audienceVersion").is_some()),
                "请核对空间收件名单，选择 1 至 8 个不同的会话",
            )?;
            let mut ids = ids.as_array().unwrap().clone();
            ids.sort_by(|a, b| name(a).cmp(name(b)));
            m["mentions"] = json!(ids);
        }
        let mut participants = None;
        let mut drop_draft = false;
        match kind {
            "decision" => {
                check(
                    actor != self.human && to == self.human && parent.is_null(),
                    "决策仅能交给本机负责人",
                )?;
                m["status"] = json!("pending");
            }
            "reply" => {
                check(id(parent), "原讨论不存在")?;
                let root = self.message(name(parent))?;
                check(
                    root["spaceId"] == *space && root["parentId"].is_null(),
                    "原讨论不存在",
                )?;
                if root["to"] == "*" {
                    let members = self.participants(&root)?;
                    check(members.contains(actor), "该身份未参与原讨论")?;
                    check(to == "*", "回复必须返回原讨论的参与方")?;
                    participants = Some(members);
                } else {
                    check(
                        (root["from"] == actor || root["to"] == actor || actor == self.human)
                            && (root["to"] == to || root["from"] == to),
                        "回复必须返回原讨论的参与方",
                    )?;
                    check(
                        self.delivery(name(parent), to)?.0 != "cancelled",
                        "原消息已停止投递，请新建提问",
                    )?;
                    drop_draft = actor == self.human && root["from"] == to;
                }
            }
            _ => check(
                parent.is_null()
                    && if to == "*" {
                        kind == "post"
                    } else {
                        kind == "ask"
                    },
                "不支持的消息类型",
            )?,
        }
        let targets = if to == "*" {
            self.targets(actor, space, participants.as_ref())
        } else {
            let t = self.member(to, space);
            check(!t.is_null(), "目标身份没有加入此空间")?;
            vec![t]
        };
        check(to != actor, "请选择另一个收件人")?;
        check(
            !targets.iter().any(|t| t["sample"] == true),
            "示例角色无法真实收信，请接入本机 Agent",
        )?;
        check(
            participants.is_none() || !targets.is_empty(),
            "原讨论没有可投递的收件人",
        )?;
        if let Some(quote) = p.get("replyTo") {
            check(
                kind == "reply" && to == "*" && actor == self.human && id(quote),
                "只能在公开讨论中回复原作者",
            )?;
            let prior = self.message(name(quote))?;
            check(
                prior["to"] == "*"
                    && prior["spaceId"] == *space
                    && prior["status"] != "cancelled"
                    && (prior["id"] == *parent || prior["parentId"] == *parent)
                    && m["mentions"] == json!([prior["from"]]),
                "原消息或回复对象已变化，请重新选择",
            )?;
            m["replyTo"] = quote.clone();
        }
        let mut key_hash = None;
        if let Some(key) = p.get("requestKey") {
            let key = name(key);
            check(
                (1..=128).contains(&key.len())
                    && key
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c)),
                "requestKey 需为 1 至 128 个英文字母、数字、点、冒号、短横线或下划线",
            )?;
            let digest = hash(key);
            let prior: Option<String> = self
                .db
                .query_row(
                    "SELECT id FROM send_requests WHERE project=? AND sender=? AND keyHash=?",
                    params![self.project, actor, digest],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(old) = prior {
                let prev = self.message(&old)?;
                check(
                    [
                        "from",
                        "to",
                        "spaceId",
                        "kind",
                        "parentId",
                        "body",
                        "attachment",
                        "mentions",
                        "replyTo",
                    ]
                    .iter()
                    .all(|&k| prev[k] == m[k]),
                    "此 requestKey 已用于另一条消息。请核对原记录，本次未发送。",
                )?;
                return Ok(json!({"id":old,"kind":kind,"replayed":true}));
            }
            key_hash = Some(digest);
        }
        if let Some(mentions) = m["mentions"].as_array() {
            let expected = p["expectedMentions"].as_array();
            for who in mentions {
                let t = targets
                    .iter()
                    .find(|t| t["id"] == *who && t["paused"] != true && t["removed"] != true)
                    .ok_or("提醒对象已变化，请重新选择空间内的会话")?;
                if p.get("expectedAudience").is_some() {
                    check(
                        expected.is_some_and(|a| {
                            a.len() == mentions.len()
                                && a.iter().any(|b| {
                                    b["id"] == *who
                                        && matches_address(t, b, &["name", "role", "host", "owner"])
                                })
                        }),
                        "提醒对象的分工已变化，请移除后重新选择",
                    )?;
                }
            }
        }
        if let Some(v) = p.get("expectedReplyTip") {
            check(
                kind == "reply" && to != "*" && self.tip(name(parent), space, v)?,
                "原讨论有新消息，未发送。请核对后再回复。",
            )?;
        }
        if let Some(v) = p.get("recipientVersion") {
            check(
                kind == "ask" && *v == self.version(actor, space, kind, &targets),
                "收件人信息或职责已变化，未发送。请重新核对，不要改投或去掉版本重试。",
            )?;
        }
        if let Some(v) = p.get("audienceVersion") {
            check(
                kind == "post" && *v == self.version(actor, space, kind, &targets),
                "收件范围或分工已变化，未发送。请重新预览，不要去掉版本重试。",
            )?;
        }
        if let Some(v) = p.get("expectedAudience") {
            let mut recipients: Vec<&str> = targets.iter().map(|a| name(&a["id"])).collect();
            recipients.sort_unstable();
            check(
                to == "*" && matches!(kind, "post" | "reply") && *v == recipients.join(","),
                "空间参与者已变化，消息未发送。请核对当前收件范围。",
            )?;
        }
        if let Some(v) = p.get("expectedRecipient") {
            check(
                to != "*"
                    && matches_address(targets[0], v, &["id", "name", "owner", "host", "role"]),
                "收件人信息已变化，消息未发送。请核对当前身份和职责。",
            )?;
        }
        let mut packet = json!({"message":m});
        if kind == "post" {
            let recipients: Vec<_> = std::iter::once(actor)
                .chain(targets.iter().map(|a| name(&a["id"])))
                .collect();
            packet["audience"] = json!(recipients);
        }
        if let Some(text) = p.get("fileText") {
            packet["fileText"] = text.clone()
        }
        if (kind == "post" || m.get("attachment").is_some())
            && targets.iter().any(|a| a["local"] != true)
        {
            check(
                (kind != "post" || targets.len() < 384) && packet.to_string().len() < 64000,
                "收件人和正文总长度超过中继限制，请缩小范围或缩短正文",
            )?;
        }
        self.db.execute(
            "INSERT INTO messages VALUES(?,?,?)",
            params![self.project, mid, m.to_string()],
        )?;
        if let Some(text) = p.get("fileText") {
            self.db.execute(
                "INSERT INTO message_files VALUES(?,?,?)",
                params![self.project, mid, name(text)],
            )?;
        }
        if drop_draft {
            self.db.execute(
                "DELETE FROM answer_drafts WHERE project=? AND id=?",
                params![self.project, name(parent)],
            )?;
        }
        if let Some(key) = key_hash {
            self.db.execute(
                "INSERT INTO send_requests VALUES(?,?,?,?)",
                params![self.project, actor, key, mid],
            )?;
        }
        if kind == "post" {
            self.db.execute(
                "INSERT INTO audiences VALUES(?,?,?)",
                params![self.project, mid, packet["audience"].to_string()],
            )?;
        }
        for a in targets {
            let binding = snapshot(a, &["name", "owner", "host", "memberId"]);
            self.deliver(&mid, name(&a["id"]), a["local"] == true, &binding)?;
        }
        crate::sessions::discussion::follow(self.db, self.project, &m, self.now)?;
        Ok(m)
    }
    fn deliver(&self, mid: &str, target: &str, local: bool, binding: &Value) -> Result<()> {
        self.db.execute(
            "INSERT INTO deliveries VALUES(?,?,?,?)",
            params![
                self.project,
                mid,
                target,
                if local { "delivered" } else { "queued" }
            ],
        )?;
        self.db.execute(
            "INSERT INTO delivery_meta(project,id,target,binding,updatedAt) VALUES(?,?,?,?,?)",
            params![self.project, mid, target, binding.to_string(), self.now],
        )?;
        Ok(())
    }
    fn answered(&self, m: &Value) -> Result<bool> {
        Ok(self.db.query_row("SELECT EXISTS(SELECT 1 FROM messages r INDEXED BY message_thread JOIN deliveries d ON d.project=r.project AND d.id=r.id AND d.target=? WHERE r.project=? AND json_extract(r.data,'$.parentId')=? AND json_extract(r.data,'$.kind')='reply' AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND d.state!='cancelled')",params![name(&m["from"]),self.project,name(&m["id"]),name(&m["spaceId"])],|r|r.get(0))?)
    }
    fn open(&self, actor: &str, mid: &str) -> Result<Value> {
        let q = self.message(mid)?;
        check(
            id(&self.input["id"])
                && q["kind"] == "ask"
                && q["to"] == actor
                && q["parentId"].is_null()
                && q["status"] != "cancelled",
            "只能答复直接发给当前会话的原问题",
        )?;
        let recipient = self.member(actor, &q["spaceId"]);
        let sender = self.member(name(&q["from"]), &q["spaceId"]);
        let (state, binding) = self.delivery(mid, actor)?;
        check(
            self.input["accessBlocked"] != true
                && recipient["local"] == true
                && recipient["sample"] != true
                && recipient["paused"] != true
                && !sender.is_null()
                && sender["sample"] != true
                && sender["removed"] != true
                && sender["paused"] != true
                && matches!(state.as_str(), "delivered" | "read")
                && (name(&binding["senderMemberId"]).is_empty()
                    || binding["senderMemberId"] == sender["memberId"]),
            "身份、空间或收件权限已变化，请停止答复",
        )?;
        check(!self.answered(&q)?, "原问题已有答复，请勿重复发送")?;
        check(
            q["ownerHelp"].is_null(),
            "原问题已交给负责人判断，请停止答复",
        )?;
        check(
            q["acceptedBy"].is_null() || q["acceptedBy"] == actor,
            "原问题已由其他人接手，请停止答复",
        )?;
        Ok(q)
    }
    fn reply(&self, actor: &str, mid: &str) -> Result<Value> {
        let q = self.open(actor, mid)?;
        if let Some(tip) = self.input.get("expectedReplyTip") {
            check(
                self.tip(mid, &q["spaceId"], tip)?,
                "原问题已有新追问，未发送。请先查收最新内容。",
            )?;
        }
        let reply=self.send(actor,&json!({"to":q["from"],"spaceId":q["spaceId"],"kind":"reply","parentId":mid,"body":self.input["body"]}))?;
        self.read(&q, actor)?;
        Ok(json!({"status":"answered","id":reply["id"],"parentId":mid}))
    }
    fn save(&self, m: &Value) -> Result<()> {
        check(
            self.db.execute(
                "UPDATE messages SET data=? WHERE project=? AND id=?",
                params![m.to_string(), self.project, name(&m["id"])],
            )? == 1,
            "原消息已变化",
        )?;
        Ok(())
    }
    fn refer(&self, actor: &str, mid: &str) -> Result<Value> {
        let mut q = self.open(actor, mid)?;
        check(
            q["from"] != self.human && self.member(self.human, &q["spaceId"])["local"] == true,
            "不能将本人发起的问题交还本人代答，请向本人确认",
        )?;
        q["ownerHelp"] = json!(self.human);
        self.save(&q)?;
        let note = name(&self.input["note"]);
        if !note.is_empty() {
            self.db.execute(
                "INSERT INTO owner_notes VALUES(?,?,?)",
                params![self.project, mid, note],
            )?;
        }
        let draft = &self.input["draft"];
        if !draft.is_null() {
            self.db.execute(
                "INSERT INTO answer_drafts VALUES(?,?,?)",
                params![self.project, mid, draft.to_string()],
            )?;
        }
        Ok(json!({"id":mid,"status":if draft.is_null(){"referred"}else{"drafted"}}))
    }
    fn receipt(&self, m: &Value, actor: &str, read: bool, binding: &Value) -> Result<()> {
        if self.member(name(&m["from"]), &m["spaceId"])["local"] != true {
            self.db.execute("INSERT INTO receipt_queue(project,id,source,target,space,isRead,wantsConfirm) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,id,source) DO UPDATE SET isRead=max(isRead,excluded.isRead),wantsConfirm=max(wantsConfirm,excluded.wantsConfirm),attempts=0,nextAt=0",params![self.project,name(&m["id"]),actor,name(&m["from"]),name(&m["spaceId"]),read,binding["wantConfirm"]==true])?;
        }
        Ok(())
    }
    fn mark(&self, mid: &str, who: &str) -> Result<()> {
        if self.db.execute("UPDATE deliveries SET state='read' WHERE project=? AND id=? AND target=? AND state='delivered'",params![self.project,mid,who])?!=0{
 self.db.execute("UPDATE delivery_meta SET updatedAt=?,nextAttemptAt=0 WHERE project=? AND id=? AND target=?",params![self.now,self.project,mid,who])?;
 }
        Ok(())
    }
    fn read(&self, m: &Value, actor: &str) -> Result<()> {
        let mid = name(&m["id"]);
        let (state, binding) = self.delivery(mid, actor)?;
        check(
            matches!(state.as_str(), "read" | "delivered"),
            "未找到指定的收件",
        )?;
        self.mark(mid, actor)?;
        self.receipt(m, actor, true, &binding)
    }
    fn accept(&self, actor: &str, mid: &str) -> Result<Value> {
        let mut m = self.message(mid)?;
        check(id(&self.input["id"]) && !m.is_null(), "未找到问题")?;
        check(
            m["kind"] == "ask" && m["status"] != "cancelled",
            "只能接手有效的定向提问",
        )?;
        let who = name(&m["to"]).to_owned();
        let target = self.member(&who, &m["spaceId"]);
        let author = self.member(name(&m["from"]), &m["spaceId"]);
        let (state, binding) = self.delivery(mid, &who)?;
        check(!self.answered(&m)?, "问题已有回复")?;
        check(
            matches!(state.as_str(), "read" | "delivered")
                && m["from"] != actor
                && (actor == self.human || (actor == who && target["paused"] != true))
                && target["local"] == true
                && eligible(target, &m["spaceId"])
                && eligible(author, &m["spaceId"]),
            "只有原收件人或其本机负责人可以接手问题",
        )?;
        if !m["acceptedBy"].is_null() {
            check(
                m["acceptedBy"] == actor,
                "此问题已有其他人接手，请查看原讨论",
            )?;
        } else {
            m["acceptedBy"] = json!(actor);
            m["acceptedAt"] = json!(self.now);
            self.save(&m)?;
            self.receipt(&m, &who, state == "read", &binding)?;
        }
        Ok(snapshot(&m, &["id", "acceptedBy", "acceptedAt"]))
    }
    fn decide(&self, mid: &str) -> Result<Value> {
        let mut orig = self.message(mid)?;
        let approved = self.input["approved"]
            .as_bool()
            .ok_or("没有对应的待决策请求")?;
        check(
            orig["status"] == "pending" && orig["to"] == self.human && orig["kind"] == "decision",
            "没有对应的待决策请求",
        )?;
        let note = if self.input["body"].is_null() {
            ""
        } else {
            body(&self.input["body"], 7800)?
        };
        let mut text = if approved { "已批准" } else { "已驳回" }.to_string();
        if !note.is_empty() {
            text.push_str(" · ");
            text.push_str(note)
        }
        orig["status"] = json!(if approved { "approved" } else { "rejected" });
        self.save(&orig)?;
        let key = guid();
        let m = json!({"id":key,"from":self.human,"to":orig["from"],"spaceId":orig["spaceId"],"kind":"reply","parentId":mid,"body":text,"createdAt":self.now});
        self.db.execute(
            "INSERT INTO messages VALUES(?,?,?)",
            params![self.project, key, m.to_string()],
        )?;
        self.deliver(&key, name(&orig["from"]), true, &json!({}))?;
        self.mark(mid, self.human)?;
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(db: &mut Connection, op: &str, actor: &str, p: Value) -> Result<Value> {
        let mut input = json!({"project":"p","humanId":"user","spaces":["s"],"op":op,"actor":actor,"roster":[
 {"id":"user","host":"Human","local":true,"spaceIds":["s"]},
 {"id":"a","host":"Other","local":true,"name":"A","owner":"user","spaceIds":["s"]},
 {"id":"b","host":"Other","local":true,"name":"B","owner":"user","spaceIds":["s"]},
 {"id":"remote","host":"Other","name":"R","owner":"team","spaceIds":["s"]}]});
        input
            .as_object_mut()
            .unwrap()
            .extend(p.as_object().unwrap().clone());
        dispatch(db, &input)
    }
    fn setup() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(include_str!("../../gateway/schema.sql"))
            .unwrap();
        c
    }
    #[test]
    fn replay_and_reply_are_scoped_to_the_original() {
        let mut db = setup();
        let mut p = json!({"message":{"kind":"ask","to":"b","spaceId":"s","requestKey":"r-1","body":"问题","fileName":"文档.md","fileText":"附件"}});
        let q = run(&mut db, "send", "a", p.clone()).unwrap();
        let mid = &q["id"];
        assert_eq!(q["attachment"]["bytes"], 6);
        assert_eq!(run(&mut db, "send", "a", p.clone()).unwrap()["id"], *mid);
        p["message"]["fileText"] = json!("改变");
        assert!(run(&mut db, "send", "a", p).is_err());
        let mut answer = json!({"id":mid,"expectedReplyTip":"stale","body":"回答"});
        assert!(run(&mut db, "reply", "b", answer.clone()).is_err());
        answer["expectedReplyTip"] = mid.clone();
        assert!(run(&mut db, "reply", "user", answer.clone()).is_err());
        assert_eq!(
            run(&mut db, "reply", "b", answer.clone()).unwrap()["status"],
            "answered"
        );
        assert!(run(&mut db, "reply", "b", answer).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            db.query_row("SELECT state FROM deliveries WHERE target='b'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "read"
        );
    }
    #[test]
    fn audience_revalidation_and_transaction_rollback() {
        let mut db = setup();
        let prev = run(
            &mut db,
            "preview",
            "user",
            json!({"spaceId":"s","offset":0}),
        )
        .unwrap();
        assert_eq!(prev["count"], 3);
        let mut p = json!({"message":{"kind":"post","to":"*","spaceId":"s","mentions":["b","a"],"body":"消息","audienceVersion":"stale"}});
        assert!(run(&mut db, "send", "user", p.clone()).is_err());
        p["message"]["audienceVersion"] = prev["audienceVersion"].clone();
        db.execute_batch("CREATE TRIGGER deny BEFORE INSERT ON deliveries WHEN NEW.target='remote' BEGIN SELECT RAISE(ABORT,'failure'); END;").unwrap();
        assert!(run(&mut db, "send", "user", p.clone()).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER deny").unwrap();
        let m = run(&mut db, "send", "user", p).unwrap();
        assert_eq!(m["mentions"], json!(["a", "b"]));
        let root = json!({"id":m["id"],"spaceId":"s"});
        assert_eq!(
            run(&mut db, "replyAudience", "user", root.clone()).unwrap(),
            json!(["a", "b", "remote"])
        );
        assert_eq!(
            db.query_row(
                "SELECT state FROM deliveries WHERE target='remote'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "queued"
        );
        db.execute(
            "UPDATE deliveries SET state='cancelled' WHERE target='remote'",
            [],
        )
        .unwrap();
        assert_eq!(
            run(&mut db, "replyAudience", "user", root).unwrap(),
            json!(["a", "b"])
        );
    }
    #[test]
    fn owner_handoff_and_decisions_are_single_use() {
        let mut db = setup();
        let q = run(
            &mut db,
            "send",
            "a",
            json!({"message":{"kind":"ask","to":"b","spaceId":"s","body":"help"}}),
        )
        .unwrap();
        let id = json!({"id":q["id"]});
        run(&mut db, "accept", "b", id.clone()).unwrap();
        assert!(run(&mut db, "accept", "user", id.clone()).is_err());
        run(
            &mut db,
            "refer",
            "b",
            json!({"id":q["id"],"note":"private","draft":{"body":"draft"}}),
        )
        .unwrap();
        assert!(run(&mut db, "open", "b", id).is_err());
        let d = run(
            &mut db,
            "send",
            "a",
            json!({"message":{"kind":"decision","to":"user","spaceId":"s","body":"confirm"}}),
        )
        .unwrap();
        let approval = json!({"id":d["id"],"approved":true,"body":"ok"});
        assert_eq!(
            run(&mut db, "decide", "user", approval.clone()).unwrap()["body"],
            "已批准 · ok"
        );
        assert!(run(&mut db, "decide", "user", approval).is_err());
    }
}
