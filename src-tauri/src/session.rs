//! One-shot commands for sessions already selected in the desktop picker.
//! Only the host environment supplies the native session identity.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pair {
    port: u16,
    instance: String,
    project_id: String,
    agent_id: String,
    code: String,
    token: String,
    host: String,
    session_env: String,
}

fn arguments(words: &[String]) -> Result<Value, String> {
    let mut args = json!({});
    for pair in words.chunks(2) {
        let [flag, raw] = pair else {
            return Err("参数格式为 --字段名 值".into());
        };
        let k = flag
            .strip_prefix("--")
            .filter(|s| {
                s.starts_with(|c: char| c.is_ascii_alphabetic())
                    && s.bytes().all(|c| c.is_ascii_alphanumeric())
            })
            .ok_or("参数格式为 --字段名 值")?;
        if args.get(k).is_some() {
            return Err("同一参数不能重复".into());
        }
        args[k] = match k {
            "needsOwner" | "includeRead" | "allMembers" | "triggeredOnly" => {
                json!(raw.parse::<bool>().map_err(|_| "请使用 true 或 false")?)
            }
            "waitSeconds" | "offset" | "refOffset" if raw.bytes().all(|c| c.is_ascii_digit()) => {
                json!(raw.parse::<u64>().map_err(|_| "请填写整数")?)
            }
            "waitSeconds" | "offset" | "refOffset" => return Err("请填写整数".into()),
            "mentions" => json!(raw.split(',').collect::<Vec<_>>()),
            _ => json!(raw),
        };
    }
    Ok(args)
}

fn source(pair: &Pair) -> Result<String, String> {
    let name = &pair.session_env;
    if !(4..=63).contains(&name.len())
        || !name.ends_with("_ID")
        || !name.as_bytes()[0].is_ascii_uppercase()
        || !name
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
    {
        return Err("无法核对宿主的会话标识，请重新接入原会话".into());
    }
    let id = std::env::var(name).unwrap_or_default();
    if matches!(pair.host.as_str(), "Codex" | "Claude Code") {
        if let Ok(uuid) = uuid::Uuid::parse_str(&id) {
            let s = uuid.to_string();
            if s.eq_ignore_ascii_case(&id) {
                return Ok(s);
            }
        }
    } else if (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
    {
        return Ok(id);
    }
    Err("请在所选的工作会话自己的本机终端工具中运行，不能手动提供身份。".into())
}

pub fn run(path: &Path, words: &[String]) -> Result<Value, String> {
    let (op, words) = words.split_first().ok_or("缺少命令")?;
    let mut args = arguments(words)?;
    let op = match op.as_str() {
        "result" | "attach" | "detach" | "join" | "push" | "listen" => {
            return Err("无效命令".into())
        }
        "receive" => {
            if args.as_object().unwrap().keys().any(|k| k != "noticeId") {
                return Err("仅可指定本批编号".into());
            }
            args["triggeredOnly"] = json!(true);
            "check_inbox"
        }
        op => op,
    };
    let pair: Pair = read(path)?;
    let ep: Endpoint = read(
        &path
            .parent()
            .and_then(Path::parent)
            .ok_or("配对文件无效")?
            .join("endpoint.json"),
    )?;
    if pair.instance.is_empty()
        || ep.instance.as_ref() != Some(&pair.instance)
        || ep.port != pair.port
        || pair.token.len() != 43
        || !pair
            .token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("网关实例已变更，请重新配对".into());
    }
    let proof = crate::agent::proof(&pair.token, &source(&pair)?);
    let body = json!({"projectId":pair.project_id,"agentId":pair.agent_id,"code":pair.code,"proof":proof,"op":op,"args":args});
    tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e|e.to_string())?.block_on(async{
 let interrupted="无法确认网关结果。请核对 Kude 是否运行、宿主是否允许连接本机回环地址。如已发信，请先核对原讨论，勿重复发送。";
 let response=client()?.post(format!("http://127.0.0.1:{}/current",ep.port))
 .timeout(Duration::from_secs(65)).bearer_auth(pair.token).header("Content-Type","application/json")
 .body(body.to_string()).send().await.map_err(|_|interrupted)?;
 decode(response,interrupted).await
 })
}

#[test]
fn typed_session_arguments() {
    let parse = |s: &str| arguments(&s.split_whitespace().map(str::to_owned).collect::<Vec<_>>());
    assert_eq!(
        parse("--needsOwner true --mentions a,b --offset 3").unwrap(),
        json!({"needsOwner":true,"mentions":["a","b"],"offset":3})
    );
    for bad in [
        "--id a --id b",
        "--id",
        "--includeRead 1",
        "--offset -3",
        "--__proto__ x",
    ] {
        assert!(parse(bad).is_err())
    }
}
