//! One-shot commands for sessions already selected in the desktop picker.
//! Only the host environment supplies the native session identity.
use super::*;
#[path = "session_live.rs"]
pub(crate) mod live;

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
    if crate::catalog::manual(&pair.host).is_some() {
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
        "join" | "push" | "listen" | "help" | "leave" if !words.is_empty() => {
            return Err("本操作不接受附加参数".into())
        }
        "result" | "attach" | "detach" => return Err("无效命令".into()),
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
    let source = source(&pair)?;
    let proof = crate::agent::proof(&pair.token, &source);
    let identity =
        json!({"projectId":pair.project_id,"agentId":pair.agent_id,"code":pair.code,"proof":proof});
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(async {
            let client = client()?;
            let post =
                |op: &'static str, fields: Value| send(&client, &pair, &identity, op, fields);
            match op {
                "join" | "push" => {
                    if crate::catalog::manual(&pair.host).is_none() {
                        return Err("此插件由 Kude 绑定原会话，请勿手动配对或推送".into());
                    }
                    let target = live::Live::detect(
                        path.parent().and_then(Path::parent).ok_or("配对文件无效")?,
                        &pair.host,
                        &source,
                    )
                    .await;
                    if op == "join" {
                        return post(
                            "join",
                            json!({"source":source,"push":target.as_ref().map(live::Live::mode)}),
                        )
                        .await;
                    }
                    let target =
                        target.ok_or("暂不能确认原生提醒通道，请改用 listen 前台等候。")?;
                    let ticket = post("push", json!({"push":target.mode()})).await?;
                    if ticket["push"] != true {
                        return Ok(json!({"status":"已停止，未提交提醒"}));
                    }
                    let ok = target.send(&ticket).await;
                    post("result", json!({"ticket":ticket["ticket"],"ok":ok})).await?;
                    if !ok {
                        return Err("提醒提交结果未知，请核对原会话，不要重复提交".into());
                    }
                    Ok(json!({"status":"已尝试提交，不代表会话已查收。请勿重复提交。"}))
                }
                "listen" => {
                    let mut result = post("listen", json!({})).await?;
                    if result["stopped"] == true
                        || result["items"]
                            .as_array()
                            .is_none_or(|items| items.is_empty())
                    {
                        return Ok(json!({"status":"已结束，未取回消息。不要重试。"}));
                    }
                    result["instructions"] = json!(live::instructions(&result));
                    Ok(result)
                }
                _ => send(&client, &pair, &identity, op, json!({"args":args})).await,
            }
        })
}

async fn send(
    client: &Client,
    pair: &Pair,
    identity: &Value,
    op: &str,
    fields: Value,
) -> Result<Value, String> {
    let mut body = identity.clone();
    body["op"] = json!(op);
    body.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    let interrupted="无法确认网关结果。请核对 Kude 是否运行、宿主是否允许连接本机回环地址。如已发信，请先核对原讨论，勿重复发送。";
    let response = client
        .post(format!("http://127.0.0.1:{}/current", pair.port))
        .timeout(Duration::from_secs(if matches!(op, "push" | "listen") {
            630
        } else {
            65
        }))
        .bearer_auth(&pair.token)
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|_| interrupted)?;
    decode(response, interrupted).await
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
