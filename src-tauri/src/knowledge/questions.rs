//! Discussion provenance is local. Only a stamp and a message ID belong to a
//! proposal, neither of which is put in Git or the proposal listing.
use super::*;
use sha2::{Digest, Sha256};

fn message(db: &Connection, project: &str, id: &str) -> Result<Value> {
    let text: Option<String> = db
        .query_row(
            "SELECT data FROM messages WHERE project=? AND id=?",
            params![project, id],
            |r| r.get(0),
        )
        .optional()
        .stored()?;
    match text {
        Some(text) => serde_json::from_str(&text).map_err(|_| DB_ERROR.into()),
        None => Ok(Value::Null),
    }
}
fn space<'a>(p: &'a Value, id: &Value) -> Option<&'a Value> {
    array(&p["spaces"]).iter().find(|s| s["id"] == *id)
}

impl Knowledge<'_> {
    pub(super) fn live_project(&self) -> Result<Value> {
        let db = crate::store::open(self.home).stored()?;
        let data: String = db
            .query_row(
                "SELECT data FROM projects WHERE id=?",
                [string(&self.project["id"])],
                |r| r.get(0),
            )
            .stored()?;
        serde_json::from_str(&data).map_err(|_| DB_ERROR.into())
    }
    pub(super) fn question_source(&self, id: &Value, page: Option<&Value>) -> Result<Value> {
        let project = self.live_project()?;
        if project["accessBlocked"] == true {
            return Err("无法查阅原讨论".into());
        }
        let id = field(id, 100, false)?;
        let pid = string(&project["id"]);
        let mut db = crate::store::open(self.home).stored()?;
        let tx = db.transaction().stored()?;
        let root = message(&tx, pid, id)?;
        let sid = string(&root["spaceId"]);
        let from = string(&root["from"]);
        let valid_space = space(&project, &root["spaceId"]).is_some();
        let post = root["kind"] == "post";
        let (ids, page) = if post {
            if root["to"] != "*"
                || !root["parentId"].is_null()
                || root["status"] == "cancelled"
                || !valid_space
            {
                return Err("原讨论已不可用".into());
            }
            let page = offset(page, "请检查回复页码")?;
            let ids=rows(&tx,"SELECT r.id FROM messages r WHERE r.project=? AND json_extract(r.data,'$.parentId')=?
            AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.kind')='reply'
            AND json_extract(r.data,'$.to')='*' AND json_extract(r.data,'$.status') IS NOT 'cancelled'
            ORDER BY r.rowid DESC",params![pid,id,sid])?;
            (ids, page)
        } else {
            if root["kind"] != "ask" || !valid_space {
                return Err("原问题已不可用".into());
            }
            let page = if page.is_some_and(|v| v == "oldest") {
                usize::MAX
            } else {
                offset(page, "请检查答复页码")?
            };
            let ids = rows(
                &tx,
                "SELECT r.id,d.state FROM messages r INDEXED BY message_thread
            JOIN deliveries d ON d.project=r.project AND d.id=r.id AND d.target=?
            WHERE r.project=? AND json_extract(r.data,'$.parentId')=?
            AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.kind')='reply'
            AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND d.state!='cancelled'
            ORDER BY r.rowid DESC",
                params![from, pid, id, sid],
            )?;
            if ids.is_empty() {
                return Err("原问题暂无有效答复".into());
            }
            (ids, page)
        };
        let page = page.min(ids.len().saturating_sub(1) / 4);
        let mut answers = Vec::new();
        for row in ids.iter().skip(4 * page).take(4) {
            let reply = message(&tx, pid, string(&row["id"]))?;
            let mut ans = json!({"id":row["id"],"from":reply["from"],"body":reply["body"],"createdAt":reply["createdAt"]});
            if !post {
                ans["status"] = row["state"].clone();
                if !reply["attachment"].is_null() {
                    ans["attachment"] = reply["attachment"].clone();
                }
            }
            answers.push(ans);
        }
        let ids: Vec<&str> = ids.iter().map(|r| string(&r["id"])).collect();
        let stamp = if !post && ids.len() <= 2 {
            json!(ids.iter().rev().collect::<Vec<_>>()).to_string()
        } else {
            let mut all = vec![id];
            all.extend(&ids);
            format!(
                "{}:{:x}",
                string(&root["kind"]),
                Sha256::digest(json!(all).to_string())
            )
        };
        let mut result = json!({"kind":root["kind"],"id":id,"body":root["body"],"spaceId":sid,"answers":answers,"stamp":stamp,"page":page,"replyCount":ids.len()});
        if post {
            result["from"] = json!(from)
        } else {
            result["firstId"] = json!(ids.last());
            result["latestId"] = json!(ids.first());
        }
        Ok(result)
    }

    pub(super) fn check_question(&self, q: &Value, d: &Value, approve: bool) -> Result<()> {
        let live = self.question_source(&q["id"], None)?;
        let post = live["kind"] == "post";
        if approve {
            if live["stamp"] != d["reviewedAnswers"]
                || (live["stamp"] != q["stamp"] && d["confirmUpdate"] != true)
            {
                return Err(if post {
                    "空间讨论已变化，请重新核对后再推送"
                } else {
                    "原答复已变化，请重新核对后再推送"
                }
                .into());
            }
        } else {
            if live["stamp"] != q["stamp"] {
                return Err(if post {
                    "空间讨论已变化，请重新核对后再生成提议"
                } else {
                    "原答复已变化，请重新核对后再生成提议"
                }
                .into());
            }
            if d["createOnly"] != true
                && !space(&self.live_project()?, &live["spaceId"])
                    .is_some_and(|s| array(&s["refs"]).contains(&d["path"]))
            {
                return Err("空间已取消关联该文件，请重新选择".into());
            }
        }
        Ok(())
    }

    // The caller gives the verified payload to the ordinary setRefs action,
    // which enforces the same shared-project permissions and version checks.
    pub(super) fn published_links(&mut self, d: &Value, save: bool) -> Result<Value> {
        const CHANGED: &str = "项目文件已更新，请同步后重新核对关联。";
        if save && (d["confirm"] != true || d["snapshotId"] != self.cache.snapshot) {
            return Err(CHANGED.into());
        }
        let records = self.published_sources(if save {
            Some(field(&d["id"], 100, false)?)
        } else {
            None
        })?;
        let project = self.live_project()?;
        if project["accessBlocked"] == true {
            return Err("项目不可用".into());
        }
        if !self.cache.error.is_empty() {
            return Err(CHANGED.into());
        }
        let db = crate::store::open(self.home).stored()?;
        let mut items = Vec::new();
        for row in array(&records) {
            let root = message(&db, string(&project["id"]), string(&row["question"]))?;
            let Some(s) = space(&project, &root["spaceId"]) else {
                continue;
            };
            if !matches!(root["kind"].as_str(), Some("ask" | "post"))
                || root["status"] == "cancelled"
            {
                continue;
            }
            let refs = array(&s["refs"]);
            if !save {
                if s["localRefs"] != true && !refs.contains(&row["path"]) {
                    items.push(json!({"id":row["id"],"path":row["path"],"spaceId":s["id"]}));
                }
                continue;
            }
            if s["id"] != d["spaceId"] || row["path"] != d["path"] || s["localRefs"] == true {
                return Err("请重新核对空间与文件".into());
            }
            if d["expectedRefs"] != json!(refs) || refs.contains(&row["path"]) {
                return Err("空间关联资料已变化。已保留本次选择，请核对最新列表后再保存。".into());
            }
            if d["shared"] == project["credentials"].is_null() || !d["shared"].is_boolean() {
                return Err("项目共享范围已变化，请重新核对".into());
            }
            if self.question_source(&row["question"], None)?["stamp"] != d["stamp"] {
                return Err("原讨论已变化，请重新核对关联".into());
            }
            let mut next = vec![row["path"].clone()];
            next.extend_from_slice(refs);
            return Ok(
                json!({"spaceId":s["id"],"refs":next,"expectedRefs":refs,"sourceId":self.cache.source.id,"head":self.cache.source.head,"shared":d["shared"]}),
            );
        }
        if save {
            return Err(CHANGED.into());
        }
        Ok(json!({"items":items,"snapshotId":self.cache.snapshot}))
    }
}
