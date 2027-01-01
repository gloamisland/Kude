//! The directory is a public protocol. Keep local grants, session fields and
//! unpublished repository choices out of both registration and team creation.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn field(v: &Value, limit: usize) -> Result<&str, String> {
    let text = v
        .as_str()
        .map(str::trim)
        .filter(|s| !s.contains('\0') && s.encode_utf16().count() <= limit)
        .ok_or_else(|| format!("内容格式不正确或超过 {limit} 个字符"))?;
    if text.is_empty() {
        return Err("请填写必要信息".into());
    }
    Ok(text)
}

pub(super) fn label(v: &Value, multiline: bool) -> Result<&str, String> {
    let text = if multiline && (v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty())) {
        ""
    } else {
        field(v, if multiline { 2048 } else { 128 })?
    };
    if text
        .bytes()
        .any(|b| matches!(b,0..=8|11|12|14..=31|127) || (!multiline && matches!(b, 9 | 10 | 13)))
    {
        return Err(if multiline {
            "说明中含有不可显示的控制字符，请删除后重试"
        } else {
            "名称不能换行或包含制表符、控制字符"
        }
        .into());
    }
    Ok(text)
}

fn repository(remote: &str) -> bool {
    static SCP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^git@([A-Za-z0-9.-]+):(.+)$").unwrap());
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^(https|ssh)://((?:git@)?[A-Za-z0-9.-]+|\[[:0-9a-fA-F]+\])(?::([0-9]+))?/(.+)$",
        )
        .unwrap()
    });
    static SEGMENT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_~.][\p{L}\p{N}_.~-]*$").unwrap());
    if remote.encode_utf16().count() > 2048 {
        return false;
    }
    let (host, path) = if let Some(m) = SCP.captures(remote) {
        (m.get(1).unwrap().as_str(), m.get(2).unwrap().as_str())
    } else if let Some(m) = URL.captures(remote) {
        if (&m[1] == "https" && m[2].contains('@'))
            || url::Url::parse(remote).is_err()
            || m.get(3)
                .is_some_and(|port| port.as_str().parse::<u16>().unwrap_or(0) == 0)
        {
            return false;
        }
        (
            m.get(2).unwrap().as_str().trim_start_matches("git@"),
            m.get(4).unwrap().as_str(),
        )
    } else {
        return false;
    };
    (host.starts_with('[')
        || host
            .split('.')
            .all(|s| !s.is_empty() && !s.starts_with('-') && !s.ends_with('-')))
        && path
            .split('/')
            .all(|s| SEGMENT.is_match(s) && !s.ends_with('.') && s != "~")
}

pub(super) fn git(value: &Value) -> Reply {
    if value.is_null() {
        return Ok(Value::Null);
    }
    static BRANCH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$").unwrap());
    let remote = name(&value["remote"]);
    let branch = name(&value["branch"]);
    if !repository(remote)
        || branch.encode_utf16().count() > 240
        || !BRANCH.is_match(branch)
        || branch.contains("..")
        || branch.ends_with('.')
        || branch.starts_with("team/proposal/")
        || !branch
            .split('/')
            .all(|s| !s.is_empty() && !s.starts_with('.') && !s.ends_with(".lock"))
    {
        return Err("仅可分享无凭据的 HTTPS 或 Git SSH 仓库地址及有效分支名".into());
    }
    Ok(json!({"remote":remote,"branch":branch}))
}

pub(super) fn refs(value: &Value) -> Reply {
    const INVALID: &str = "仅可分享仓库内的相对文件路径，单个空间最多 200 项、64 KiB";
    static RESERVED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:\.git|git~[0-9]+|aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)").unwrap()
    });
    let rows = value.as_array().filter(|v| v.len() <= 200).ok_or(INVALID)?;
    let mut paths = vec![];
    for row in rows {
        let path = row.as_str().ok_or(INVALID)?;
        if path.encode_utf16().count()>1024
           || path.chars().any(|c| matches!(c,'\u{0000}'..='\u{001f}'|'\u{007f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\\'|':'|'*'|'?'|'"'|'<'|'>'|'|'))
           || path.split('/').any(|s| s.is_empty() || s.ends_with(['.', ' ']) || RESERVED.is_match(s)) {
            return Err(INVALID.into());
        }
        if !paths.contains(&row) {
            paths.push(row);
        }
    }
    let paths = json!(paths);
    if paths.to_string().len() > 65536 {
        return Err(INVALID.into());
    }
    Ok(paths)
}

pub(super) fn public_agents(local: Vec<Value>) -> Value {
    Value::Array(local.iter()
        .filter(|a| a["sample"]!=true && (a["host"]=="Human" || !rows(&a["spaceIds"]).is_empty()))
        .map(|a|{
            let mut row=json!({"id":a["id"],"name":a["name"],"host":if a["host"]=="Human" {"Human"} else {"Other"},"role":name(&a["role"]),
                "spaceIds":a["spaceIds"],"online":a["online"]==true && a["paused"]!=true});
            if a["paused"]==true && a["host"]!="Human" {
                row["paused"]=json!(true);
            }
            row
        }).collect())
}

pub(super) fn spaces(frame: &Value) -> Reply {
    let mut spaces = vec![];
    for s in frame["spaces"].as_array().ok_or(RESPONSE)? {
        if !crate::inbound::id(&s["id"])
            || spaces.iter().any(|space: &Value| space["id"] == s["id"])
        {
            return Err(RESPONSE.into());
        }
        let mut space = json!({"id":s["id"],"name":label(&s["name"],false)?,
            "description":label(&s["description"],true)?,
            "refs":if s["refs"].is_null(){json!([])}else{refs(&s["refs"])?},
            "canEditRefs":s["canEditRefs"]==true,"supportsExpectedRefs":s["supportsExpectedRefs"]==true});
        if !s["memberIds"].is_null() {
            if !crate::inbound::group(&s["memberIds"], 64) {
                return Err(RESPONSE.into());
            }
            space["memberIds"] = s["memberIds"].clone();
        }
        spaces.push(space);
    }
    Ok(Value::Array(spaces))
}

pub(super) fn host_version(p: &Value) -> String {
    let spaces: Vec<_> = rows(&p["spaces"])
        .iter()
        .map(|s| json!([s["id"], s["name"], name(&s["description"])]))
        .collect();
    let agents: Vec<_> = rows(&p["agents"])
        .iter()
        .filter(|a| a["sample"] != true && !rows(&a["spaceIds"]).is_empty())
        .map(|a| {
            json!([
                a["id"],
                a["name"],
                a["host"],
                name(&a["role"]),
                a["spaceIds"]
            ])
        })
        .collect();
    digest(&json!([p["id"], p["name"], p["owner"], spaces, agents]).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_metadata_is_never_registered() {
        let agent = json!({"id":"a","name":"Review","host":"Codex","role":"Review","key":"secret","spaceIds":["s"],
            "paused":true,"online":true,"focusSpaceId":"s","boundThread":{"hint":"private"}});
        let mut project = json!({"id":"p","owner":"A","name":"P","agents":[agent],"spaces":[{"id":"s","name":"Space"}]});
        let before = host_version(&project);
        let registered = public_agents(vec![agent, json!({"host":"Other","spaceIds":[]})]);
        assert_eq!(
            registered,
            json!([{"id":"a","name":"Review","host":"Other","role":"Review","spaceIds":["s"],"paused":true,"online":false}])
        );
        project["agents"][0]["online"] = json!(false);
        project["spaces"][0]["refs"] = json!(["private.md"]);
        assert_eq!(before, host_version(&project));
        project["agents"][0]["role"] = json!("Another role");
        assert_ne!(before, host_version(&project));
    }
    #[test]
    fn shared_paths_and_repository_are_public_only() {
        assert_eq!(
            refs(&json!(["手册/登录.md", "手册/登录.md"])).unwrap(),
            json!(["手册/登录.md"])
        );
        for bad in [
            "../private",
            "dir/.git/config",
            "dir/CON.txt",
            "nul",
            "d:/local",
            "x\\file",
            "a\u{202e}exe",
            "a/",
        ] {
            assert!(refs(&json!([bad])).is_err(), "{bad}");
        }
        for good in [
            "git@host:team/repo.git",
            "ssh://git@example.com:22/repo",
            "https://host/团队/仓库.git",
        ] {
            assert!(
                git(&json!({"remote":good,"branch":"main"})).is_ok(),
                "{good}"
            );
        }
        for bad in [
            "git@host:../secret",
            "ssh://alice@host/repo",
            "https://user@host/repo",
            "https://host/repo?token=secret",
        ] {
            assert!(
                git(&json!({"remote":bad,"branch":"main"})).is_err(),
                "{bad}"
            );
        }
        assert!(
            git(&json!({"remote":"https://host/repo","branch":"team/proposal/hidden"})).is_err()
        );
    }
}
