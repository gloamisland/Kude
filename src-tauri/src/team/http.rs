//! Enrollment and authenticated relay calls. A recovery receipt is sealed on
//! disk before the irreversible call, then deleted in the same transaction as
//! the final project save. A lost response is resolved by proving membership.
use super::*;
use crate::inbound::id;
use rusqlite::params;
use std::{future::Future, path::PathBuf};

pub(super) fn address(input: &str) -> Result<String, String> {
    let mut url = url::Url::parse(input.trim()).map_err(|_| "请输入完整的协作服务地址")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("协作地址不能包含凭据、参数和片段".into());
    }
    let scheme = match url.scheme() {
        "https" | "wss" => "https",
        "http" | "ws" if matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) => {
            "http"
        }
        _ => return Err("远程协作服务请使用 HTTPS 或 WSS 地址".into()),
    };
    url.set_scheme(scheme)
        .map_err(|_| "请输入完整的协作服务地址")?;
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

pub(super) fn reason(code: &str) -> &'static str {
    match code {
        "handoff_owner" => "只能在原会话所在的设备交接。",
        "handoff_taken" => "另一台设备已接手，未重复发送。",
        "handoff_stale" => "团队连接已切换，请在当前在线的设备重新核对。",
        "document_readonly" => "这是外部只读资料，请在来源目录修改。",
        "document_conflict" => "资料已有新版本，请对照最新内容后再保存。",
        "invalid_document" => "请检查标题和正文。正文上限为 48 KB。",
        "library_unavailable" => "资料文件不可用，请联系服务管理员。",
        "document_missing" => "没有找到这份资料。",
        "library_full" => "资料库已达容量上限。",
        "invite_inactive" => "邀请已失效或已使用，请刷新记录。如果对方已加入，请在成员列表中管理。",
        "not_found" => "当前团队服务不支持这项操作，请联系部署者更新 Kude Relay。",
        "transfer_inactive" => "移交请求已失效，请在项目设置中重新核对。",
        "transfer_pending" => "已有待确认的移交，请先撤回或等待对方处理。",
        "invalid_pairing" => "配对码无效或已过期，请核对两台设备的编号后重试",
        "already_linked" => "该设备已有归属，请先在那台设备上解除关联",
        "last_admin" => "项目至少需要一位管理员。请先将另一名成员设为管理员。",
        "last_device" => "这是该成员的最后一台设备，请先添加新设备。",
        "identity_changed" => "成员权限已变化，请重新打开成员列表核对。",
        "invalid_device_code" => "配对码或恢复密钥已失效，请核对项目地址和凭据。",
        "confirm_admin" => "当前身份具有管理员权限，请重新确认。",
        "invalid_invite" => "邀请码无效、已使用或已过期",
        "forbidden" => "当前设备没有执行此操作的权限",
        "invalid_admin_key" => "服务端创建项目密钥错误",
        "unauthorized" => "设备凭据无效或已撤销",
        "bad_request" => "请检查项目、成员、空间与 Agent 配置",
        "project_exists" => "该项目已经注册到此服务",
        "invalid_space" => "未获得该协作空间的访问权限",
        "not_routable" => "双方未接入同一空间",
        "identity_conflict" => "该 Agent 地址已被另一位成员使用",
        "space_exists" => "协作空间标识冲突",
        "space_name_exists" => "同名空间已存在，请查看空间列表或更换名称",
        "too_large" => "消息超出大小限制",
        "project_full" => "项目已达到容量上限",
        "offline" => "对方设备离线",
        "space_interrupted" => INTERRUPTED,
        "rate_limit" => "请求过于频繁，请稍后重试",
        "too_many_invites" => "待使用的邀请已达上限，请在邀请记录中撤销不再需要的邀请",
        "unknown_member" => "找不到该成员",
        "invalid_git" => "请检查共享仓库地址与分支",
        "invalid_refs" => "请检查共享文件路径",
        "refs_forbidden" => "需要空间创建者或项目管理员来共享关联资料",
        "refs_changed" => CHANGED,
        _ => "协作服务请求失败",
    }
}

// Neither an arbitrary relay error nor an HTTP stack error may reach the UI.
struct Failure {
    code: String,
    message: &'static str,
}
impl Failure {
    fn unsupported(&self) -> bool {
        matches!(self.code.as_str(), "unauthorized" | "not_found")
    }
}
impl From<Failure> for String {
    fn from(e: Failure) -> String {
        e.message.to_owned()
    }
}
async fn post(
    url: &str,
    endpoint: &str,
    input: &Value,
    token: Option<&str>,
) -> Result<(Value, bool), Failure> {
    let mut r = crate::relay_http::post(
        &json!({"url":url,"endpoint":endpoint,"input":input,"token":token}),
    )
    .await;
    if let Some(transport) = r["transport"].as_str() {
        let message = match transport {
            "RESPONSE" => RESPONSE,
            "ECONNREFUSED" => "无法连接协作服务，连接被拒绝，请检查服务是否启动及端口是否正确",
            "ECONNRESET" => "无法连接协作服务，连接意外中断，请检查网络和反向代理",
            "ETIMEDOUT" => "无法连接协作服务，连接超时，请检查网络和服务状态",
            _ => "无法连接协作服务，请检查地址、证书和网络",
        };
        return Err(Failure {
            code: String::new(),
            message,
        });
    }
    if r["ok"] != true {
        let code = name(&r["value"]["error"]);
        return Err(Failure {
            code: code.to_owned(),
            message: reason(code),
        });
    }
    Ok((r["value"].take(), r["recovery"] == true))
}

fn start(
    c: &mut Core,
    ticket: u64,
    pid: &str,
    job: Job,
    f: impl Future<Output = Reply> + Send + 'static,
) -> Reply {
    // Internal calls without an HTTP request id run on the dispatcher thread.
    if ticket == 0 {
        let result = tauri::async_runtime::block_on(f);
        return finish(c, ticket, pid, job, result);
    }
    let (tx, rx) = mpsc::channel();
    c.team.requests.insert(
        ticket,
        Request {
            pid: pid.to_string(),
            job,
            rx,
        },
    );
    tauri::async_runtime::spawn(async move {
        let _ = tx.send(f.await);
    });
    Err(WAIT.into())
}

pub(super) fn authorized(
    c: &mut Core,
    ticket: u64,
    pid: &str,
    job: Job,
    endpoint: &'static str,
    input: Value,
) -> Reply {
    let creds = &c.projects[pid]["credentials"];
    let url = address(name(&creds["url"]))?;
    let token = creds["token"]
        .as_str()
        .ok_or("设备凭据无效或已撤销")?
        .to_owned();
    start(c, ticket, pid, job, async move {
        Ok(post(&url, endpoint, &input, Some(&token)).await?.0)
    })
}
pub(super) fn invite(c: &mut Core, ticket: u64, pid: &str, initial: bool) -> Reply {
    authorized(
        c,
        ticket,
        pid,
        Job::Invite { initial },
        "invites",
        json!({}),
    )
}

enum Pending<'a> {
    Host(&'a str),
    Join(&'a str),
}
fn persist(c: &mut Core, pid: &str, p: Value, pending: Pending<'_>) -> Result<(), String> {
    const SAVE: &str = "无法保存项目连接凭据，请检查本机数据目录";
    let previous = c.projects.insert(pid.to_owned(), p);
    let result = (|| -> Result<(), String> {
        let data = c.sealed(pid)?.to_string();
        let tx = c.db.transaction().map_err(|_| SAVE)?;
        tx.execute("INSERT INTO projects(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            params![pid,data]).map_err(|_|SAVE)?;
        match pending {
            Pending::Host(url) => tx.execute(
                "DELETE FROM pending_hosts WHERE project=? AND url=?",
                params![pid, url],
            ),
            Pending::Join(key) => {
                tx.execute("DELETE FROM pending_enrollments WHERE fingerprint=?", [key])
            }
        }
        .map_err(|_| SAVE)?;
        tx.commit().map_err(|_| SAVE)?;
        Ok(())
    })();
    if result.is_err() {
        if let Some(old) = previous {
            c.projects.insert(pid.to_owned(), old);
        } else {
            c.projects.remove(pid);
        }
    }
    result
}

fn credentials(v: &Value, url: &str, token: &Value, admin: bool) -> Reply {
    if !id(&v["projectId"])
        || !id(&v["memberId"])
        || v["isAdmin"] != admin
        || !token
            .as_str()
            .is_some_and(|s| !s.is_empty() && !s.chars().any(char::is_control))
    {
        return Err(RESPONSE.into());
    }
    Ok(
        json!({"projectId":v["projectId"],"memberId":v["memberId"],"isAdmin":admin,
        "name":resources::label(&v["name"],false)?,"owner":resources::label(&v["owner"],false)?,
        "spaces":resources::spaces(v)?,"git":resources::git(&v["git"])?,"url":url,"token":token}),
    )
}

pub(super) fn host(c: &mut Core, ticket: u64, pid: &str, d: &Value) -> Reply {
    let p = &c.projects[pid];
    if p["demo"] == true || !p["credentials"].is_null() || hosting(c, pid) {
        return Err("当前项目已接入或不可托管".into());
    }
    if rows(&p["agents"]).len() > 47 {
        return Err("团队服务当前每个成员支持 47 个工作身份".into());
    }
    let url = address(name(&d["url"]))?;
    let version = resources::host_version(p);
    if d.get("hostVersion").is_some_and(|v| *v != version) {
        return Err("共享内容已变化，请核对最新空间和会话后再连接".into());
    }
    let receipt = crate::enrollment::prepare(
        &c.paths.home,
        &c.paths.legacy,
        &json!({"kind":"host","project":pid,"url":url}),
    )?;
    let spaces: Vec<_> = rows(&p["spaces"])
        .iter()
        .map(|s| json!({"id":s["id"],"name":s["name"],"description":name(&s["description"])}))
        .collect();
    let request = json!({"projectId":pid,"owner":p["owner"],"name":p["name"],"spaces":spaces});
    let key = d["adminKey"].clone();
    let home = c.paths.home.clone();
    let job = Job::Host {
        version,
        url: url.clone(),
    };
    start(c, ticket, pid, job, async move {
        let token = receipt["token"].as_str().ok_or("无法准备管理员凭据")?;
        let resume = || post(&url, "projects/resume", &request, Some(token));
        if receipt["resuming"] == true {
            match resume().await {
                Ok((v, _)) => return admin(&request, &v, &url, &receipt["token"]),
                Err(e) if e.unsupported() => {}
                Err(e) => return Err(e.into()),
            }
        }
        let mut input = request.clone();
        if key.is_string() {
            input["adminKey"] = key;
        }
        input["adminTokenHash"] = json!(digest(token));
        match post(&url, "projects", &input, None).await {
            Ok((v, _)) => {
                let token = if v["clientCredential"] == true {
                    &receipt["token"]
                } else {
                    &v["token"]
                };
                admin(&request, &v, &url, token)
            }
            Err(e)
                if matches!(
                    e.code.as_str(),
                    "invalid_admin_key"
                        | "project_exists"
                        | "bad_request"
                        | "project_full"
                        | "invalid_space"
                        | "space_exists"
                        | "space_name_exists"
                        | "too_large"
                ) =>
            {
                if receipt["resuming"] != true {
                    crate::store::open(&home)
                        .and_then(|db| {
                            db.execute(
                        "DELETE FROM pending_hosts WHERE project=? AND url=? AND credential=?",
                        params![request["projectId"].as_str(),url,receipt["protected"].to_string()])
                        })
                        .map_err(|_| "无法更新项目连接凭据")?;
                }
                Err(e.into())
            }
            Err(e) => {
                // Do not repeat the create when the relay may have committed.
                let (v, _) = resume().await.map_err(|_| {
                    format!(
                        "{}。未能确认建项结果，请使用原服务地址重新连接，Kude 会先核对管理员身份。",
                        e.message
                    )
                })?;
                admin(&request, &v, &url, &receipt["token"])
            }
        }
    })
}
fn admin(request: &Value, v: &Value, url: &str, token: &Value) -> Reply {
    if v["projectId"] != request["projectId"]
        || v["name"] != request["name"]
        || v["owner"] != request["owner"]
        || v["isAdmin"] != true
        || !id(&v["memberId"])
        || rows(&request["spaces"])
            .iter()
            .any(|s| !rows(&v["spaces"]).iter().any(|r| r["id"] == s["id"]))
    {
        return Err("返回的项目或管理员身份不一致，请核对服务地址。".into());
    }
    Ok(json!({"credentials":credentials(v,url,token,true)?,"invite":v["invite"]}))
}
pub(super) fn attach(
    c: &mut Core,
    ticket: u64,
    pid: &str,
    mut result: Value,
    version: &str,
    url: &str,
) -> Reply {
    let mut p = c.projects[pid].clone();
    if !p["credentials"].is_null() || resources::host_version(&p) != version {
        return Err(
            "团队项目已创建，名册尚未同步。共享内容已变化，请核对最新空间和会话后再连接".into(),
        );
    }
    for s in p["spaces"].as_array_mut().ok_or(RESPONSE)? {
        s["localRefs"] = json!(!rows(&s["refs"]).is_empty());
    }
    p["credentials"] = result["credentials"].take();
    persist(c, pid, p, Pending::Host(url))?;
    socket::tick(c, pid);
    c.notify();
    if result["invite"].is_string() {
        return finish(c, ticket, pid, Job::Invite { initial: true }, Ok(result));
    }
    // A failed first invite must not undo the already installed administrator.
    invite(c, ticket, pid, true)
}

async fn recover(
    url: &str,
    owner: &str,
    project: &Value,
    token: &Value,
    device: bool,
) -> Result<Value, Failure> {
    let (v, _) = post(url, "membership", &json!({}), token.as_str()).await?;
    if v["projectId"] != *project
        || (!device && (v["owner"] != owner || v["isAdmin"] != false))
        || (device && !id(&v["identityId"]))
        || !id(&v["memberId"])
    {
        return Err(Failure {
            code: "unauthorized".into(),
            message: reason("unauthorized"),
        });
    }
    credentials(&v, url, token, device && v["isAdmin"] == true).map_err(|_| Failure {
        code: String::new(),
        message: RESPONSE,
    })
}

const EXISTING: &str = "本机已有此项目，请从项目列表打开。邀请码未使用。";
const REPLACED: &str = "此项目已在本机暂停，请从项目设置切回此设备。邀请码未使用。";
const BLOCKED:&str="本机已有该项目的失效记录。请在独立的本机资料目录中重新加入，原身份和历史不会恢复。邀请码未使用。";

pub(super) fn join(c: &mut Core, ticket: u64, d: &Value) -> Reply {
    let registration = crate::engine::registration("joinProject", d)?;
    if let Some(r) = &registration {
        if let Some(p) = c
            .projects
            .values()
            .find(|p| p["registration"]["key"] == r["key"])
        {
            if p["registration"]["input"] != r["input"] {
                return Err("项目请求内容已变化，请重新核对".into());
            }
            return Ok(json!({"id":p["id"],"replayed":true}));
        }
    }
    for task in c.team.requests.values() {
        if let Job::Join {
            registration: prior,
            ..
        } = &task.job
        {
            if let (Some(prior), Some(r)) = (prior, &registration) {
                if prior["key"] == r["key"] {
                    return Err(if prior["input"] == r["input"] {
                        WAIT
                    } else {
                        "项目请求内容已变化，请重新核对"
                    }
                    .into());
                }
            }
            return Err("另一项入组请求正在处理，请稍后再试".into());
        }
    }
    let raw = resources::field(&d["url"], 1024)?;
    let url = address(raw)?;
    let invite = resources::field(&d["invite"], 256)?.to_owned();
    let owner = resources::label(&d["owner"], false)?.to_owned();
    let intent = name(&d["intent"]).to_owned();
    let device = matches!(intent.as_str(), "pair" | "recover");
    let device_label = d["deviceLabel"].clone();
    let key = digest(&json!([raw, invite, owner]).to_string());
    let prior = crate::enrollment::prepare(
        &c.paths.home,
        &c.paths.legacy,
        &json!({"kind":"lookup","fingerprint":key}),
    )?;
    let existing = c
        .projects
        .iter()
        .map(|(id, p)| {
            let message = if p["connectionReplaced"] == true {
                REPLACED
            } else if p["accessBlocked"] == true {
                BLOCKED
            } else {
                EXISTING
            };
            (id.clone(), message)
        })
        .collect::<HashMap<_, _>>();
    let has_team = c
        .projects
        .values()
        .any(|p| !p["credentials"].is_null() || hosting(c, name(&p["id"])));
    let home = c.paths.home.clone();
    let legacy = c.paths.legacy.clone();
    let job = Job::Join {
        key: key.clone(),
        registration,
    };
    start(c, ticket, "", job, async move {
        if !prior.is_null() && !existing.contains_key(name(&prior["projectId"])) {
            match recover(
                &url,
                &owner,
                &prior["projectId"],
                &prior["memberToken"],
                device,
            )
            .await
            {
                Ok(creds) => return Ok(creds),
                Err(e) if e.unsupported() => {}
                Err(e) => return Err(e.into()),
            }
        }
        let mut input = json!({"invite":invite,"owner":owner});
        if device {
            input["intent"] = json!(intent);
            input["deviceLabel"] = device_label;
        }
        let mut token = Value::Null;
        match post(&url, "invites/check", &json!({"invite":invite}), None).await {
            Ok((v, recovery)) => {
                if (device && (!recovery || v["kind"] != intent))
                    || (!device && v["kind"].is_string())
                {
                    return Err(reason("invalid_device_code").into());
                }
                if !id(&v["projectId"]) {
                    return Err(RESPONSE.into());
                }
                if let Some(error) = existing.get(name(&v["projectId"])) {
                    return Err((*error).into());
                }
                input["projectId"] = v["projectId"].clone();
                if recovery {
                    token = prepare_member(home, legacy, &key, &v["projectId"])?;
                    input["memberTokenHash"] = json!(digest(name(&token)));
                }
            }
            Err(e) if e.unsupported() => {
                if device {
                    return Err("请先更新团队中继再关联设备".into());
                }
                if has_team {
                    return Err("中继暂不支持预先核对项目。此设备已有团队记录，请升级中继后再加入。邀请码未使用。".into());
                }
            }
            Err(e) => return Err(e.into()),
        }
        match post(&url,"join",&input,None).await {
            Ok((v,_))=>{
                if !input["projectId"].is_null() && input["projectId"]!=v["projectId"] {
                    return Err(reason("invalid_invite").into());
                }
                if (!device && v["owner"]!=owner) || (device && !id(&v["identityId"])) {return Err(RESPONSE.into());}
                // Older relays issue their own token, even on successful join.
                if v["token"].is_string() {token=v["token"].clone();}
                credentials(&v,&url,&token,device && v["isAdmin"]==true)
            }
            Err(e) if e.code.is_empty() && !token.is_null()=>{
                recover(&url,&owner,&input["projectId"],&token,device).await.map_err(|_|
                    "没有收到加入结果。请保留原服务地址、邀请码和名字，恢复连接后再次点击加入，先核对原身份。".into())
            }
            Err(e)=>Err(e.into()),
        }
    })
}

fn prepare_member(home: PathBuf, legacy: PathBuf, key: &str, project: &Value) -> Reply {
    let receipt = crate::enrollment::prepare(
        &home,
        &legacy,
        &json!({"kind":"join","fingerprint":key,"project":project}),
    )?;
    if !receipt["memberToken"].is_string() {
        return Err("无法准备成员凭据".into());
    }
    Ok(receipt["memberToken"].clone())
}

pub(super) fn install(c: &mut Core, creds: Value, key: &str, registration: Option<Value>) -> Reply {
    let pid = name(&creds["projectId"]);
    if c.projects.contains_key(pid) {
        return Err("已经加入此项目".into());
    }
    let mut p = json!({"id":pid,"name":creds["name"],"owner":creds["owner"],"humanId":guid(),"demo":false,
        "spaces":creds["spaces"],"agents":[],"peers":[],"credentials":creds});
    if let Some(r) = registration {
        p["registration"] = r;
    }
    persist(c, pid, p, Pending::Join(key))?;
    c.activate(pid);
    socket::tick(c, pid);
    c.notify();
    Ok(json!({"id":pid}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relay_addresses_reject_credentials_and_insecure_remote_connections() {
        assert_eq!(
            address("wss://example.org/team/").unwrap(),
            "https://example.org/team"
        );
        assert_eq!(
            address("ws://localhost:1234").unwrap(),
            "http://localhost:1234"
        );
        for bad in [
            "http://host",
            "ws://host",
            "https://user@host",
            "https://host?t=secret",
            "https://host#key",
            "file:///tmp",
        ] {
            assert!(address(bad).is_err(), "{bad}");
        }
    }
    #[test]
    fn resume_requires_matching_owner_and_spaces() {
        let mut r = json!({"projectId":"id","owner":"o","name":"n","memberId":"m","isAdmin":true,
            "spaces":[{"id":"one","name":"Space"}],"other":"private"});
        let request = r.clone();
        let token = json!("candidate");
        let response = admin(&request, &r, "https://host", &token).unwrap();
        assert_eq!(response["credentials"]["token"], token);
        assert!(response["credentials"].get("other").is_none());
        r["owner"] = json!("other");
        assert!(admin(&request, &r, "https://host", &token).is_err());
        r["owner"] = json!("o");
        r["spaces"] = json!([]);
        assert!(admin(&request, &r, "https://host", &token).is_err());
    }
}
