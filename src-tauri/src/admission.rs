//! Desktop MCP admission checks. No credentials or lease values are logged.
use serde_json::{json, Value};

const INVALID: &str = "接入凭据无效";
const REVOKED: &str = "团队权限已撤销";
const DETACHED: &str = "此连接已断开，请重新接入";

pub fn check(p: &Value) -> Result<Value, &'static str> {
    let lease = p["lease"]
        .as_str()
        .filter(|s| s.encode_utf16().count() >= 16)
        .ok_or(INVALID)?;
    if p["key"].as_str().is_none_or(|s| s.is_empty()) || p["key"] != p["expected"] {
        return Err(INVALID);
    }
    if p["replaced"] == true {
        return Err("其他客户端正在使用本机的连接凭据，请在项目设置中切回");
    }
    let current = &p["current"];
    let same = current["lease"] == lease;
    let active = current["time"].as_u64().is_some_and(|t| {
        p["now"]
            .as_u64()
            .is_some_and(|now| now.saturating_sub(t) <= 25000)
    });
    if p["action"] == "attach" {
        if p["paired"] == true {
            return Err("此身份已用于当前会话配对，请先断开配对");
        }
        if p["nativeBinding"] == true {
            return Err("该身份已绑定原生插件会话，请从会话列表接入或重置身份");
        }
        if p["legacyBinding"] == true {
            return Err("此身份已关联 Claude Code 原会话，请从本机会话列表接入或重置身份");
        }
        if p["revoked"] == true {
            return Err(REVOKED);
        }
        if !current.is_null() && !same && active {
            return Err("此身份已由另一会话占用。请为新会话新增身份。");
        }
        let bound = p["codexHost"] == true && p["codexClient"] == true;
        if same && active && current["codexClient"] != bound {
            return Err("宿主发生变化，请重新接入");
        }
        return Ok(json!({"same":same && active,"native":bound}));
    }
    if !same {
        return Err(DETACHED);
    }
    match p["action"].as_str() {
        Some("detach" | "noticeDisable") => {}
        Some("call" | "noticeWatch" | "noticeDispatch" | "noticeResult") => {
            if p["revoked"] == true {
                return Err(REVOKED);
            }
            if !active {
                return Err("本机连接已过期，请重新接入");
            }
        }
        _ => return Err("无效的宿主请求"),
    }
    Ok(Value::Null)
}

#[test]
fn lease_ownership_expiration_and_revoke() {
    let mut p = json!({"key":"local","expected":"local","lease":"original-session","action":"attach",
        "current":{"lease":"original-session","time":100,"codexClient":true},
        "now":25100,"codexHost":true,"codexClient":true});
    assert_eq!(check(&p).unwrap()["same"], true);
    p["codexClient"] = json!(false);
    assert!(check(&p).is_err());
    p["lease"] = json!("another-session-1");
    assert!(check(&p).is_err());
    p["now"] = json!(25101);
    assert_eq!(check(&p).unwrap()["same"], false);
    p["paired"] = json!(true);
    assert!(check(&p).is_err());
    p["lease"] = json!("original-session");
    p["action"] = json!("call");
    assert!(check(&p).is_err());
    p["now"] = json!(200);
    p["revoked"] = json!(true);
    assert_eq!(check(&p), Err(REVOKED));
    p["action"] = json!("detach");
    assert!(check(&p).is_ok());
    p["key"] = json!("incorrect");
    assert_eq!(check(&p), Err(INVALID));
}
