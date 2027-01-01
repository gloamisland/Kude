//! Agent discovery exposes public paths and matching criteria, never repository
//! URLs, credentials, raw Git diagnostics or file snippets.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub(super) fn space<'a>(project: &'a Value, d: &Value) -> Result<(&'a Value, &'a Value)> {
    let actor = agent(project, &d["actor"])?;
    let id = field(&d["spaceId"], 100, false)?;
    let space = array(&project["spaces"])
        .iter()
        .find(|s| s["id"] == id && array(&actor["spaceIds"]).contains(&s["id"]))
        .ok_or("不在当前空间")?;
    Ok((actor, space))
}

pub(super) fn handoff(
    project: &Value,
    d: &Value,
    status: &Value,
    kb: Option<&mut Knowledge<'_>>,
) -> Result<Value> {
    let desktop = d.get("actor").is_none();
    let (a, s) = if desktop {
        let a = agent(project, &d["id"]).map_err(|_| "当前会话无法接手这个空间")?;
        let s = array(&project["spaces"])
            .iter()
            .find(|s| s["id"] == d["spaceId"])
            .ok_or("空间不存在")?;
        if !array(&a["spaceIds"]).contains(&s["id"]) {
            return Err("当前会话无法接手这个空间".into());
        }
        (a, s)
    } else {
        space(project, d)?
    };
    let configured = status["configured"] == true;
    if !desktop
        && d.get("expectedSnapshot")
            .is_some_and(|v| !configured || *v != status["snapshotId"])
    {
        return Err("资料快照已变化，请重新获取简报".into());
    }
    let start = if desktop {
        0
    } else {
        offset(d.get("refOffset"), "请检查关联资料起始位置")?
    };
    if start > 200 {
        return Err("请检查关联资料起始位置".into());
    }
    let safe = array(&s["refs"])
        .iter()
        .filter(|r| file_path(string(r)).is_ok())
        .collect::<Vec<_>>();
    let paths = safe
        .iter()
        .skip(start)
        .take(if desktop { 200 } else { 16 })
        .map(|v| (*v).clone())
        .collect::<Vec<_>>();
    let next = start + paths.len();
    let busy = status["busy"] == true && status["onlyLocalScans"] != true;
    let report = if configured && !busy {
        if paths.is_empty() {
            Some(json!({"changes":[],"references":[]}))
        } else {
            kb.and_then(|k| {
                k.handoff(&paths, reads(a, string(&status["sourceId"])))
                    .ok()
            })
        }
    } else {
        None
    };
    let report=report.unwrap_or_else(||json!({"changes":null,"references":paths.iter().map(|path|json!({"path":path,"state":"unchecked"})).collect::<Vec<_>>()}));
    let align = source_alignment(project, status);
    Ok(
        json!({"configured":configured,"teamSource":align["teamSource"],"matchesTeamSource":align["matchesTeamSource"],
    "head":status["head"],"branch":status["branch"],"lastSync":status["lastSync"],"busy":busy,"stale":status["error"]!="",
    "snapshotId":status["snapshotId"],"refs":paths,"refsTruncated":next<safe.len(),"nextRefOffset":(next<safe.len()).then_some(next),
    "changes":report["changes"],"references":report["references"]}),
    )
}

fn terms(v: &Value) -> Result<Vec<String>> {
    let query = field(v, 256, false)?;
    if invisible(query) {
        return Err("关键词含无效字符".into());
    }
    let mut keywords = vec![];
    for part in query
        .to_lowercase()
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、' | ';' | '；'))
    {
        if !part.is_empty() && !keywords.iter().any(|s| s == part) {
            keywords.push(part.to_owned());
        }
    }
    if !(1..=6).contains(&keywords.len()) {
        return Err("请提供 1 到 6 个关键词".into());
    }
    Ok(keywords)
}
pub(super) fn matching<'a>(s: &str, words: &'a [String]) -> Vec<&'a str> {
    let lower = s.to_lowercase();
    words
        .iter()
        .filter(|word| lower.contains(word.as_str()))
        .map(String::as_str)
        .collect()
}
fn participants(d: &Value, space: &Value, words: &[String]) -> Vec<Value> {
    let mut values = vec![];
    for b in array(&d["roster"]) {
        if b["id"] == d["actor"]
            || b["sample"] == true
            || b["paused"] == true
            || b["removed"] == true
            || !array(&b["spaceIds"]).contains(&space["id"])
        {
            continue;
        }
        let role = string(&b["role"]);
        let by_name = matching(string(&b["name"]), words);
        let by_role = matching(role, words);
        let mut matched = by_name.clone();
        for &word in &by_role {
            if !matched.contains(&word) {
                matched.push(word);
            }
        }
        let short = String::from_utf16_lossy(&role.encode_utf16().take(240).collect::<Vec<_>>());
        let mut row = json!({"id":b["id"],"name":b["name"],"host":b["host"],"owner":b["owner"],"role":short,"online":b["online"]==true,
        "gatewayOnline":b["gatewayOnline"]==true,"matched":matched,"matchedBy":{"name":by_name,"role":by_role}});
        if role.encode_utf16().count() > 240 {
            row["roleTruncated"] = json!(true);
        }
        values.push(row);
    }
    values.sort_by(|a, b| {
        array(&b["matched"])
            .len()
            .cmp(&array(&a["matched"]).len())
            .then_with(|| {
                string(&a["name"])
                    .encode_utf16()
                    .cmp(string(&b["name"]).encode_utf16())
            })
            .then_with(|| string(&a["id"]).cmp(string(&b["id"])))
    });
    values
}
fn selection(members: &[Value], count: usize) -> Value {
    let full = members
        .iter()
        .take_while(|r| array(&r["matched"]).len() == count)
        .count();
    let status = match full {
        0 if members.iter().any(|r| !array(&r["matched"]).is_empty()) => "partial",
        0 => "none",
        1 if members[0]["host"] == "Human" || members[0]["roleTruncated"] == true => "review",
        1 => return json!({"status":"unique","count":1,"id":members[0]["id"]}),
        _ => "ambiguous",
    };
    json!({"status":status,"count":full})
}
pub(super) fn check_recipient(project: &Value, d: &Value) -> Result<Value> {
    let (_, space) = space(project, d)?;
    let words = terms(&d["matchQuery"])?;
    let selected = selection(&participants(d, space, &words), words.len());
    if selected["status"] != "unique" || selected["id"] != d["to"] {
        return Err(
            "收件人不再唯一匹配或需人工核对。未发送，请重新查找或询问本人，不要自动改投。".into(),
        );
    }
    Ok(json!(true))
}
fn hits(kb: &mut Knowledge<'_>, words: &[String], space: &Value) -> Result<Vec<Value>> {
    let refs = array(&space["refs"])
        .iter()
        .filter_map(Value::as_str)
        .collect::<HashSet<_>>();
    let mut hits = HashMap::new();
    for word in words {
        let results = kb.list(&json!({"query":word,"excerpts":false}), false)?;
        for file in array(&results) {
            let path = string(&file["path"]);
            let row=hits.entry(path.to_owned()).or_insert_with(||json!({"path":path,"size":file["size"],"linked":refs.contains(path),"matched":[],"matchedBy":{"path":[],"content":[]}}));
            row["matched"].as_array_mut().unwrap().push(json!(word));
            let basis = if path.to_lowercase().contains(word) {
                "path"
            } else {
                "content"
            };
            row["matchedBy"][basis]
                .as_array_mut()
                .unwrap()
                .push(json!(word));
        }
    }
    let mut files = hits.into_values().collect::<Vec<_>>();
    files.sort_by(|a, b| {
        b["linked"]
            .as_bool()
            .cmp(&a["linked"].as_bool())
            .then_with(|| array(&b["matched"]).len().cmp(&array(&a["matched"]).len()))
            .then_with(|| {
                string(&a["path"])
                    .encode_utf16()
                    .cmp(string(&b["path"]).encode_utf16())
            })
    });
    Ok(files)
}
pub(crate) fn library_context(home: &Path, project: &Value, d: &Value) -> Result<Value> {
    find(
        home,
        project,
        d,
        &json!({"source":"library","configured":true,"error":""}),
        None,
    )
}
pub(super) fn find(
    home: &Path,
    project: &Value,
    d: &Value,
    snapshot: &Value,
    kb: Option<&mut Knowledge<'_>>,
) -> Result<Value> {
    const PAGE: usize = 10;
    let (a, space) = space(project, d)?;
    let words = terms(&d["query"])?;
    let start = offset(d.get("offset"), "请检查翻页位置和成员范围")?;
    let all = match d.get("allMembers") {
        None => false,
        Some(v) => v.as_bool().ok_or("请检查翻页位置和成员范围")?,
    };
    let configured = snapshot["configured"] == true;
    if d.get("expectedHead")
        .is_some_and(|v| !configured || *v != snapshot["head"])
        || d.get("expectedSnapshot")
            .is_some_and(|v| !configured || *v != snapshot["snapshotId"])
    {
        return Err("空间权限、关联或资料版本已变化，请从第一页重新查询".into());
    }
    let library = snapshot["source"] == "library";
    let (status, files) = if library {
        let refs = if space["localRefs"] == true {
            &space["teamRefs"]
        } else {
            &space["refs"]
        };
        let mut hits:Vec<_>=array(refs).iter().filter_map(|path|{
            let text=string(path);
            let found=matching(text,&words);
            if file_path(text).is_err() || found.is_empty(){return None}
            Some(json!({"path":path,"linked":true,"matched":found,"matchedBy":{"path":found,"content":[]}}))
        }).collect();
        hits.sort_by(|a, b| {
            array(&b["matched"])
                .len()
                .cmp(&array(&a["matched"]).len())
                .then_with(|| {
                    string(&a["path"])
                        .encode_utf16()
                        .cmp(string(&b["path"]).encode_utf16())
                })
        });
        ("ready", hits)
    } else if !configured {
        ("unconfigured", vec![])
    } else if let Some(kb) = kb {
        match hits(kb, &words, space) {
            Ok(files) => ("ready", files),
            Err(_) => ("unavailable", vec![]),
        }
    } else {
        ("busy", vec![])
    };
    let members = participants(d, space, &words);
    let selected = selection(&members, words.len());
    let matched = members
        .iter()
        .filter(|r| !array(&r["matched"]).is_empty())
        .count();
    let candidates = &members[..if all { members.len() } else { matched }];
    let end = start + PAGE;
    let (history, updates, more, attachments) =
        discussions::search(home, project, d, space, &words, start, PAGE)?;
    let alignment = if library {
        Value::Null
    } else {
        source_alignment(project, snapshot)
    };
    let mut hints = vec![];
    if library {
        hints.push("只匹配空间关联文档标题。用 search_files 查项目全文或核对最新版本。");
    }
    if !updates.is_empty() {
        hints.push("spaceUpdates 按本机最新活动排序，earlierMatch 是较早命中的补充。用 read_update 传 spaceId 和原帖 id 核对全文。讨论可能已过期，不代表批准。");
    }
    if !history.is_empty() {
        hints.push("先核对本会话的旧问题。同一问题待答或已接手时不要重发。用 read_question 传 spaceId 和问题 id 核对本人追问及历次答复。答复仅供参考。");
    }
    if attachments {
        hints.push("fileName 仅表示附件名。需要查阅收到的附件时，使用 read_attachment 传入 spaceId 和附件所在消息的 id。");
    }
    if status != "ready" {
        hints.push("本次未完成资料检索，不能据此判断资料缺失。");
    }
    if alignment["teamSource"] == "different" {
        hints.push("本机仓库地址或分支与团队推荐不同，请核对来源。");
    }
    if alignment["teamSource"] == "not_connected" {
        hints.push("团队已推荐仓库，请本人在项目知识核对并连接。未连接不代表资料缺失。");
    }
    if snapshot["error"] != "" {
        hints.push("上次同步失败，当前资料可能过期。");
    }
    if !all && matched == 0 {
        hints.push(
            "没有匹配名称或职责，可从 offset 0 传 allMembers=true 列出本空间其他成员和会话。",
        );
    }
    if !files.is_empty() {
        hints.push("先用 read_file 核实适用资料。");
    }
    match string(&selected["status"]){
        "unique"=>hints.push("仅一个会话命中全部关键词。核对身份与授权后，按职责提问请将原 query 传给 ask.matchQuery，并原样传入 recipientVersion。"),
        "ambiguous"=>hints.push("多人命中全部关键词。请补充职责关键词或询问本人，勿按在线状态选择。"),
        "partial"=>hints.push("只有部分匹配。请调整职责关键词，勿直接选第一项。"),
        "review"=>hints.push("命中的是项目成员或职责未完整展示，需人工核对。"),
        _=>{}
    }
    hints.push("路径和职责声明仅供参考，排序不代表负责人，也不授权发信或执行。");
    let mut result = json!({"spaceId":space["id"],"keywords":words,"offset":start,
        "nextOffset":(more||end<files.len().max(candidates.len())).then_some(end),"spaceUpdates":updates,"priorQuestions":history,
        "knowledge":{"configured":configured,"status":status,"branch":configured.then_some(&snapshot["branch"]),"head":configured.then_some(&snapshot["head"]),
            "snapshotId":snapshot["snapshotId"],"lastSync":configured.then_some(&snapshot["lastSync"]),"stale":snapshot["error"]!="",
            "teamSource":alignment["teamSource"],"matchesTeamSource":alignment["matchesTeamSource"],
            "files":files.iter().skip(start).take(PAGE).collect::<Vec<_>>(),"total":(status=="ready").then_some(files.len()),"truncated":end<files.len()},
        "collaborators":candidates.iter().skip(start).take(PAGE).collect::<Vec<_>>(),"selection":selected,
        "collaboratorCount":members.len(),"matchedCount":matched,"notice":hints.concat()});
    if library {
        result["knowledge"] = json!({"configured":true,"source":"library","scope":"linkedTitles","files":files.iter().skip(start).take(PAGE).collect::<Vec<_>>(),"total":files.len(),"truncated":end<files.len(),"search":"search_files","read":"read_file"});
    }
    if selected["status"] == "unique" {
        let target = &members[0];
        let payload = json!([
            project["id"],
            a["id"],
            space["id"],
            "ask",
            [[
                target["id"],
                target["name"],
                target["owner"],
                target["host"],
                target["role"],
                false
            ]]
        ]);
        result["recipientVersion"] = json!(format!("{:x}", Sha256::digest(payload.to_string())));
    }
    Ok(result)
}
