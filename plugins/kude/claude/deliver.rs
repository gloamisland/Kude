    {
        let Some((path, token)) = claude_target(profile, row) else {
            return Offline;
        };
        let mut content = text.to_owned();
        if !notice.is_null() {
            if !send(ext) {
                return Unknown;
            }
            if ext["notificationMode"] == "channel"
                || (ext["notificationMode"] == "silentHandshake" && notice["handshake"] == true)
            {
                return Sent;
            }
            content = format!("Kude 本机收信提醒。{action}");
        }
        if !active() {
            return Offline;
        }
        let auth = json!({"type":"auth","token":token});
        let msg = json!({"type":"user","message":{"role":"user","content":content}});
        return if io_task(
            "pipe",
            &json!({"path":path,"body":format!("{auth}\n{msg}\n")}),
        )
        .is_ok()
        {
            Sent
        } else {
            Unknown
        };
    }
