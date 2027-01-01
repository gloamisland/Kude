fn key_files(dir: &Path, pid: u32) -> Vec<PathBuf> {
    let prefix = format!("{pid}.");
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|f| {
            let file = f.file_name();
            let part = file.to_str()?.strip_prefix(&prefix)?.strip_suffix(".key")?;
            ((8..=128).contains(&part.len())
                && part.bytes().all(|b| b.is_ascii_hexdigit())
                && f.file_type().ok()?.is_file())
            .then(|| f.path())
        })
        .take(17)
        .collect()
}
fn instance(data: &Value) -> Value {
    json!([
        data["pid"],
        data["sessionId"],
        data["procStart"],
        data["pidDomain"],
        data["messagingSocketPath"],
        data["peerProtocol"]
    ])
}
fn claude(profile: &Path, ids: &Value) -> Vec<Value> {
    let Some(dir) = home(profile, "CLAUDE_CONFIG_DIR", ".claude") else {
        return vec![];
    };
    let root = dir.join("sessions");
    if !folder(&dir) || !folder(&root) {
        return vec![];
    }
    let mut found = HashMap::<String, Value>::new();
    for file in fs::read_dir(&root).into_iter().flatten().flatten() {
        let Some(pid) = file.file_name().to_str().and_then(filename_pid) else {
            continue;
        };
        let Some((r, mtime)) = read(&file.path(), 65536) else {
            continue;
        };
        let id = name(&r["sessionId"]).to_ascii_lowercase();
        if r["pid"] != pid
            || !uuid(&id)
            || ids.as_array().is_some_and(|s| !s.iter().any(|v| v == &id))
        {
            continue;
        }
        let cwd = clean(&r["cwd"], 1024);
        let mut title = clean(&r["name"], 128);
        if title.is_empty() {
            title = Path::new(&cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Claude Code · {}", &id[28..]));
        }
        let count = key_files(&root, pid).len();
        let detail = if !r["messagingSocketPath"].is_string() {
            "当前会话未启用本机收信"
        } else if r["peerProtocol"] != 1 {
            "当前版本的收信协议不受支持"
        } else if count == 0 {
            "未找到本机收信授权"
        } else if count > 16 {
            "本机收信记录过多。请重新打开 Claude Code 会话后再试。"
        } else if io_task("pipe", &json!({"path":r["messagingSocketPath"]})).is_err() {
            "本机收信通道已断开"
        } else {
            ""
        };
        let mut row = json!({"id":id,"title":title,"cwd":cwd,"updatedAt":r["updatedAt"].as_u64().filter(|n|*n>0).unwrap_or(mtime),
            "busy":match r["status"].as_str(){Some("busy"|"running"|"waiting")=>Some(true),Some("idle")=>Some(false),_=>None::<bool>},"awaitingPermission":r["status"]=="waiting" && r["waitingFor"]=="permission prompt",
            "available":detail.is_empty(),"detail":detail,"pid":pid,"instance":instance(&r)});
        if let Some(prior) = found.get(&id) {
            if prior["duplicate"] == true || !detail.is_empty() {
                continue;
            }
            if prior["available"] == true {
                row["available"] = json!(false);
                row["duplicate"] = json!(true);
                row["detail"] = json!("同一会话已在多个进程打开，请保留一个");
            }
        }
        found.insert(id, row);
    }
    found.into_values().collect()
}
fn claude_target(profile: &Path, row: &Value) -> Option<(Value, String)> {
    let pid = u32::try_from(row["pid"].as_u64()?).ok()?;
    let dir = home(profile, "CLAUDE_CONFIG_DIR", ".claude")?;
    let root = dir.join("sessions");
    if !folder(&dir) || !folder(&root) {
        return None;
    }
    let current = || {
        let (record, _) = read(&root.join(format!("{pid}.json")), 65536)?;
        (record["peerProtocol"] == 1 && instance(&record) == row["instance"] && alive(pid))
            .then_some(record)
    };
    let data = current()?;
    io_task("pipe", &json!({"path":data["messagingSocketPath"]})).ok()?;
    let keys = key_files(&root, pid);
    if keys.len() > 16 {
        return None;
    }
    let mut token = None;
    for file in &keys {
        let (key, _) = read(file, 4096)?;
        if !key["pidDomain"].is_null() && key["pidDomain"] != data["pidDomain"] {
            continue;
        }
        let start = if key["procStartFt"].is_null() {
            &key["procStart"]
        } else {
            &key["procStartFt"]
        };
        let scalar = |v: &Value| {
            v.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| v.to_string())
        };
        if !start.is_null() && !data["procStart"].is_null() {
            if scalar(start) != scalar(&data["procStart"]) {
                continue;
            }
        } else if keys.len() != 1 {
            continue;
        }
        if let Some(s) = key["peerToken"].as_str().filter(|s| !s.is_empty()) {
            if token.is_some()
                || s.len() > 1024
                || s.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return None;
            }
            token = Some(s.to_owned())
        }
    }
    Some((current()?["messagingSocketPath"].clone(), token?))
}
