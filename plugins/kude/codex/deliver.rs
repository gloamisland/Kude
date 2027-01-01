{
    let ids = json!([row["id"]]);
    let route = &row["route"];
    let verify = || {
        active()
            && codex(profile, &ids).is_ok_and(|rs| {
                rs.len() == 1
                    && rs[0]["id"] == row["id"]
                    && rs[0]["route"] == *route
                    && rs[0]["available"] == true
            })
    };
    if notice["registrationOnly"] == true {
        // Complete the existing first receive() without queuing a second turn.
        return if action == "receive" && notice["handshake"] == true && !ext.is_null() && verify() && send(ext) {
            Sent
        } else {
            Unknown
        };
    }
    let mut content = text.to_owned();
    if !notice.is_null() {
        if !ext.is_null() {
            if !verify() {
                return Offline;
            }
            if !send(ext) {
                return Unknown;
            }
        } else if action != "receive" || !wants_inbox(profile, Path::new(name(&route["home"]))) {
            return Offline;
        }
        content = if action == "receive" {
            "Kude 有新通知，请用 inbox 的 receive 查收一次。找不到工具时请告诉我，不要改用命令。".into()
        } else {
            format!("请用 Kude 插件的 {action} 工具处理这次已确认的请求。")
        };
    }
    if !verify() {
        return Offline;
    }
    let mut args = vec![
        json!("queue"),
        json!("--thread"),
        row["id"].clone(),
        json!("--message"),
        json!(content),
    ];
    if !name(&route["address"]).is_empty() {
        args.extend([json!("--remote"), route["address"].clone()])
    }
    let mut vars = json!({});
    for k in [
        "PATH",
        "PATHEXT",
        "COMSPEC",
        "SYSTEMROOT",
        "WINDIR",
        "SYSTEMDRIVE",
        "OS",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
    ] {
        if let Ok(v) = env::var(k) {
            vars[k] = json!(v)
        }
    }
    vars["CODEX_HOME"] = route["home"].clone();
    let Ok(result) = io_task(
        "command",
        &json!({"bin":route["program"],"args":args,"opts":{"env":vars,"cwd":route["home"],"timeout":8500,"maxBuffer":65536}}),
    ) else {
        return Unknown;
    };
    if result["code"] != 0 {
        return Unknown;
    }
    if !notice.is_null() {
        let output = STANDARD.decode(name(&result["stdout"])).unwrap_or_default();
        let text = String::from_utf8_lossy(&output);
        let Some((prefix, id)) = text
            .trim()
            .trim_end_matches('.')
            .rsplit_once(" for thread ")
        else {
            return Unknown;
        };
        if !prefix.starts_with("Queued message ") || id != name(&row["id"]) {
            return Unknown;
        }
        if ext.is_null() {
            // No actual message or grant has been delivered yet. Never enqueue a
            // shell fallback or a second reminder on an ambiguous result.
            let deadline = now() + 30000;
            while active() && now() < deadline {
                let Ok(list) = registered(profile, key, &ids) else {
                    break;
                };
                if let [target] = array(&list) {
                    return if verify() && send(target) {
                        Sent
                    } else {
                        Unknown
                    };
                }
                thread::sleep(Duration::from_millis(500));
            }
            return if notice["handshake"] == true && active() {
                WaitingForPlugin
            } else {
                Unknown
            };
        }
    }
    Sent
}
