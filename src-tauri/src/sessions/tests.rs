use super::*;
use crate::engine::list;
use crate::Paths;

struct Fixture {
    home: PathBuf,
    core: Option<Core>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        drop(self.core.take());
        let _ = fs::remove_dir_all(&self.home);
    }
}
fn fixture() -> Fixture {
    let home = std::env::temp_dir().join(format!("kude-session-{}", guid()));
    fs::create_dir(&home).unwrap();
    crate::store::initialize(&home).unwrap();
    let db = crate::store::open(&home).unwrap();
    let paths = Paths {
        home: home.clone(),
        legacy: home.clone(),
        root: home.clone(),
        app: home.clone(),
    };
    let project = json!({"id":"p","name":"Project","humanId":"me","owner":"Owner","spaces":[{"id":"s","name":"Space"}],
        "agents":[{"id":"reader","name":"Reader","host":"Claude Code","pluginId":"claude","key":secret().unwrap(),"role":"","spaceIds":["s"]},
        {"id":"writer","name":"Writer","host":"Codex","pluginId":"codex","key":secret().unwrap(),"role":"","spaceIds":["s"]}]});
    db.execute(
        "INSERT INTO projects(id,data) VALUES('p',?)",
        [project.to_string()],
    )
    .unwrap();
    let mut core = Core {
        handoffs: Default::default(),
        library_reads: Default::default(),
        paths,
        port: 15432,
        instance: guid(),
        tx: std::sync::mpsc::channel().0,
        db,
        projects: HashMap::from([("p".into(), project)]),
        current: "p".into(),
        sessions: Default::default(),
        team: Default::default(),
        app: None,
        revision: 1,
        review: Value::Null,
        request_id: 7,
        elapsed: 0,
        waiting: Default::default(),
        drivers: Default::default(),
        jobs: Default::default(),
    };
    core.drivers.provision(&core.db, &core.paths).unwrap();
    Fixture {
        home,
        core: Some(core),
    }
}
fn ask(c: &mut Core, from: &str, body: &str) -> Value {
    c.route(
        "p",
        "send",
        json!({"actor":from,"message":{"kind":"ask","spaceId":"s","to":"reader","body":body}}),
    )
    .unwrap()
}
#[test]
fn notch_reply_is_addressed_once_to_the_question_sender_and_respects_other_surfaces() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let send = |c: &mut Core| {
        c.route("p","send",json!({"actor":"reader","message":{"kind":"ask","spaceId":"s","to":"me","body":"Ready?"}})).unwrap()["id"].clone()
    };
    let call = |c: &mut Core, id: &Value, ticket: &Value| {
        crate::activity::notch(
            c,
            "notchReply",
            &json!({"projectId":"p","messageId":id,"ticket":ticket,"text":if ticket.is_string(){json!("Confirmed")}else{Value::Null}}),
        )
    };
    let other = ask(c, "writer", "Private");
    assert!(call(c, &other["id"], &Value::Null).is_err());
    let id = send(c);
    let q = call(c, &id, &Value::Null).unwrap();
    assert_eq!(q["body"], "Ready?");
    assert!(crate::activity::notch(
        c,
        "notchDecision",
        &json!({"projectId":"p","ticket":q["ticket"],"approved":true})
    )
    .is_err());
    call(c, &id, &q["ticket"]).unwrap();
    assert!(call(c, &id, &q["ticket"]).is_err());
    assert!(call(c, &id, &Value::Null).is_err());
    let reply_id: String =
        c.db.query_row(
            "SELECT id FROM messages WHERE project='p' AND json_extract(data,'$.parentId')=?",
            [name(&id)],
            |r| r.get(0),
        )
        .unwrap();
    let actual = c.message("p", &reply_id).unwrap();
    assert_eq!(actual["to"], "reader");
    assert_eq!(actual["from"], "me");
    let id = send(c);
    let q = call(c, &id, &Value::Null).unwrap();
    c.route("p","send",json!({"actor":"me","message":{"kind":"reply","spaceId":"s","parentId":id,"to":"reader","body":"Answered elsewhere"}})).unwrap();
    assert!(call(c, &id, &q["ticket"]).is_err());
}

// Isolated visual journey. Only the window bridge and pointer are emulated.
// The local library, activity, replies and decisions all use the desktop core.
#[test]
#[ignore = "requires headless Edge"]
fn notch_renderer() {
    let website = std::env::var("KUDE_SITE_NOTCH").as_deref() == Ok("1");
    use std::io::{BufRead, BufReader, Write};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let mut fixture = fixture();
    let c = fixture.core.as_mut().unwrap();
    let p = c.projects.get_mut("p").unwrap();
    p["name"] = json!("影像工作室");
    p["owner"] = json!("Alex");
    p["spaces"][0]["name"] = json!("相册分享");
    p["agents"][0]["name"] = json!("图像处理");
    p["agents"][1]["name"] = json!("分享页");
    if website {
        p["name"] = json!("电商平台项目");
        p["spaces"][0]["name"] = json!("优惠叠加需求");
        p["agents"][0]["name"] = json!("订单结算");
        p["agents"][1]["name"] = json!("规则整理");
    }
    c.db.execute("UPDATE projects SET data=? WHERE id='p'", [p.to_string()])
        .unwrap();
    frame(c, "attach", json!({})).unwrap();
    let path = "设计/图片导出规范.md";
    crate::team::action(
        c,
        "library",
        &json!({"projectId":"p","op":"save","path":path,
        "expectedTeam":false,"base":0,"content":"对外分享时移除地理位置，保留拍摄时间。"}),
    )
    .unwrap()
    .unwrap();
    let sizing = if website { "业务规则/优惠计算规则.md" } else { "设计/相册缩略图.md" };
    let text = if website {
        "先计算活动满减，再按剩余金额判断优惠券是否可用。".to_owned()
    } else {
        "预览图使用长边缩放。\n".repeat(160)
    };
    crate::team::action(
        c,
        "library",
        &json!({"projectId":"p","op":"save","path":sizing,
        "expectedTeam":false,"base":0,"content":text}),
    )
    .unwrap()
    .unwrap();
    let read_document = |c: &mut Core| {
        frame(c, "call", json!({"name":"read_file","args":{"path":sizing,"version":1}})).unwrap();
    };
    let reads = |c: &mut Core| {
        crate::activity::notch(c, "notchActivity", &json!({"projectId":"p"})).unwrap()
    };
    if !website {
        read_document(c);
        assert_eq!(reads(c)["items"][0]["file"], "相册缩略图.md");
        let card = reads(c)["items"][0].clone();
        assert!(card.get("excerpt").is_none() && card.get("path").is_none());
        let mut query = json!({"projectId":"p","reading":{"scope":"p","key":card["key"],
            "version":card["version"], "path":path}});
        let read = |c: &mut Core, d: &Value| crate::activity::notch(c, "notchActivity", d);
        crate::team::action(c, "library", &json!({
            "projectId":"p","op":"save","path":sizing,
            "expectedTeam":false,"base":1,"content":"新版内容不应出现在旧版查阅记录中。"
        })).unwrap().unwrap();
        let preview = read(c, &query).unwrap();
        assert_eq!(preview["excerpt"], text.chars().take(1400).collect::<String>());
        assert_eq!(preview["truncated"], true);
        assert_eq!(preview["version"], 1);
        assert_eq!(preview["path"], sizing);
        query["reading"]["scope"] = json!("other");
        assert!(read(c, &query).is_err());
        query["reading"]["scope"] = json!("p");
        query["reading"]["version"] = json!("2");
        assert!(read(c, &query).is_err());
        query["reading"]["version"] = card["version"].clone();
        c.projects.get_mut("p").unwrap()["credentials"] = json!({});
        assert!(read(c, &query).is_err());
        assert_eq!(reads(c)["items"], json!([]));
        c.projects.get_mut("p").unwrap()["credentials"] = Value::Null;
    }
    let mut child = Command::new("node")
        .creation_flags(0x08000000)
        .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .arg("test/notch-renderer.mjs")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut sent = Value::Null;
    let mut decision = Value::Null;
    let mut question = Value::Null;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let req: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let action = name(&req["action"]);
        let value = match action {
            "readDocument" if website => {
                read_document(c);
                reads(c)["items"][0]["file"].clone()
            }
            "summary" if website => crate::notch::recording_summary(
                name(&req["data"]["signal"]),
                req["data"]["count"].as_u64().unwrap_or_default() as u32,
                list(&reads(c)["items"]).len() as u8,
            ),
            "pair" => {
                question = ask(c, "writer", "分享的照片会带上定位吗？");
                question["id"].clone()
            }
            "consult" => {
                for _ in 0..2 {
                    frame(
                        c,
                        "call",
                        json!({"name":"read_file","args":{
                            "path":path,"version":1,"questionId":question["id"]
                        }}),
                    )
                    .unwrap();
                }
                let cards = reads(c);
                let link = &cards["items"][0];
                assert_eq!(
                    link["trailFor"],
                    format!("message:{}", name(&question["id"]))
                );
                assert_eq!(link["visits"], 2);
                assert!(link.get("path").is_none());
                assert_eq!(list(&cards["items"]).len(), 3);
                assert_eq!(
                    list(&crate::activity::collaboration(c, "p", &json!({})).unwrap()["items"])
                        .len(),
                    4
                );
                json!(true)
            }
            "answer" => c
                .tool(
                    "p",
                    "reader",
                    "reply_if_open",
                    &json!({"id":question["id"],"body":"会移除定位，只保留拍摄时间。"}),
                )
                .unwrap(),
            "question" => {
                let body = if website { "把满减和优惠券的叠加顺序写进规则吗？" } else { "分享页需要显示具体的拍摄时间吗？" };
                sent = c.route("p","send",json!({"actor":"writer","message":{"kind":"ask","spaceId":"s","to":"me","body":body}})).unwrap();
                sent["id"].clone()
            }
            "decision" => {
                decision = c.route("p","send",json!({"actor":"reader","message":{"kind":"decision","spaceId":"s","to":"me","body":"分享时默认隐去照片位置和具体时间，只保留日期。按这个规则更新导出规范吗？"}})).unwrap();
                decision["id"].clone()
            }
            "draft" => {
                assert_eq!(
                    c.message("p", name(&decision["id"])).unwrap()["status"],
                    "approved"
                );
                let change = c
                    .tool(
                        "p",
                        "reader",
                        "propose_change",
                        &json!({
                            "path":path, "base":"1", "note":"调整分享设置",
                            "content":"隐藏拍摄位置和具体时间，只保留日期。"
                        }),
                    )
                    .unwrap();
                assert!(reads(c).get("draft").is_none());
                let draft = |c: &mut Core| {
                    crate::activity::notch(
                        c,
                        "notchActivity",
                        &json!({"projectId":"p","draftHint":true}),
                    )
                    .unwrap()["draft"]
                        .clone()
                };
                let hint = draft(c);
                assert_eq!(hint["id"], change["id"]);
                assert_eq!(hint["file"], "图片导出规范.md");
                assert_eq!(hint["actorName"], "我的图像处理");
                for field in ["content", "note", "path"] {
                    assert!(hint.get(field).is_none());
                }
                let mut preview = json!({"projectId":"p","draftHint":true,
                    "draft":{"scope":"p","id":hint["id"]}});
                let read = |c: &mut Core, d: &Value| crate::activity::notch(c, "notchActivity", d);
                let info = read(c, &preview).unwrap();
                assert_eq!(info["note"], "调整分享设置");
                assert_eq!(info["base"], 1);
                assert!(info.get("content").is_none() && info.get("path").is_none());
                preview["draft"]["scope"] = json!("other");
                assert!(read(c, &preview).is_err());
                preview["draft"]["scope"] = json!("p");
                c.projects.get_mut("p").unwrap()["credentials"] = json!({});
                assert!(read(c, &preview).is_err());
                assert!(draft(c).is_null());
                c.projects.get_mut("p").unwrap()["credentials"] = Value::Null;
                change["id"].clone()
            }
            "openDraft" => {
                let draft = crate::team::action(c,"libraryDraft",&json!({
                    "projectId":"p","op":"draft","expectedTeam":false,"id":req["data"]["draftId"]
                })).unwrap().unwrap();
                assert_eq!(draft["path"], path);
                assert_eq!(draft["content"], "隐藏拍摄位置和具体时间，只保留日期。");
                json!(true)
            }
            "notchActivity" | "notchReply" | "notchDecision" => {
                crate::activity::notch(c, action, &req["data"]).unwrap()
            }
            _ => panic!("unexpected renderer request"),
        };
        writeln!(input, "{value}").unwrap();
    }
    assert!(child.wait().unwrap().success());
    let reply_id: String =
        c.db.query_row(
            "SELECT id FROM messages WHERE project='p' AND json_extract(data,'$.parentId')=?",
            [name(&sent["id"])],
            |row| row.get(0),
        )
        .unwrap();
    let reply = c.message("p", &reply_id).unwrap();
    assert_eq!(reply["from"], "me");
    assert_eq!(reply["to"], "writer");
    if website {
        assert_eq!(reply["body"], "可以，补上未达到用券门槛的情况。");
        return;
    }
    assert_eq!(reply["body"], "只显示日期，具体时间也隐藏吧。");
    assert_eq!(
        c.message("p", name(&decision["id"])).unwrap()["status"],
        "approved"
    );
}

fn frame(c: &mut Core, op: &str, params: Value) -> Reply {
    let a = actor(c, "p", "reader").unwrap();
    let token = name(&a["key"]).to_owned();
    request(
        c,
        "agent",
        &json!({"projectId":"p","agentId":"reader","lease":"test-mcp-session","action":op,"params":params}),
        &token,
    )
}
#[test]
fn notch_read_context_requires_a_delivered_question_for_this_session() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    frame(c, "attach", json!({})).unwrap();
    let path = "规范/排版.md";
    crate::team::action(
        c,
        "library",
        &json!({"projectId":"p","op":"save","path":path,
        "expectedTeam":false,"base":0,"content":"排版规则"}),
    )
    .unwrap()
    .unwrap();
    let ask_id = ask(c, "writer", "字号？")["id"].clone();
    let other = c
        .route(
            "p",
            "send",
            json!({"actor":"writer","message":{
                "kind":"ask", "to":"me", "spaceId":"s", "body":"其他问题"
            }}),
        )
        .unwrap();
    let read = |c: &mut Core, question: &Value| {
        let doc = frame(
            c,
            "call",
            json!({"name":"read_file","args":{
                "path":path,"questionId":question
            }}),
        )
        .unwrap();
        assert_eq!(doc["content"], "排版规则");
        c.db.query_row("SELECT count(*) FROM read_questions", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert_eq!(read(c, &other["id"]), 0);
    assert_eq!(read(c, &json!("missing")), 0);
    assert_eq!(read(c, &ask_id), 1);
    c.tool(
        "p",
        "reader",
        "reply_if_open",
        &json!({"id":ask_id,"body":"14"}),
    )
    .unwrap();
    assert_eq!(read(c, &ask_id), 1);
    c.db.execute("DELETE FROM tool_reads WHERE project='p'", [])
        .unwrap();
    assert_eq!(
        c.db.query_row("SELECT count(*) FROM read_questions", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn mcp_reads_only_the_exact_quoted_revision_and_checks_freshness() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    frame(c, "attach", json!({})).unwrap();
    for (base, text) in [(0, "之前讨论的文字"), (1, "已经更新")] {
        crate::team::action(c, "library", &json!({"projectId":"p","op":"save","path":"设计/排版","expectedTeam":false,"base":base,"content":text})).unwrap().unwrap();
    }
    let read =
        |c: &mut Core, args: Value| frame(c, "call", json!({"name":"read_file","args":args}));
    let path = "设计/排版";
    frame(
        c,
        "call",
        json!({"name":"search_files","args":{"query":"排版"}}),
    )
    .unwrap();
    assert!(c.library_reads.is_empty());
    assert_eq!(
        read(c, json!({"path":path,"version":1})).unwrap()["content"],
        "之前讨论的文字"
    );
    assert_eq!(c.library_reads.get("p").map(|r| r.seq), Some(1));
    assert!(read(c, json!({"path":path,"version":1,"expectedSnapshot":"2"})).is_err());
    for version in [
        json!(0),
        json!(-1),
        json!(null),
        json!(1.2),
        json!("1"),
        json!(3),
    ] {
        assert!(read(c, json!({"path":path,"version":version})).is_err());
    }
    assert_eq!(c.library_reads.get("p").map(|r| r.seq), Some(1));
    assert_eq!(
        read(c, json!({"path":path})).unwrap()["content"],
        "已经更新"
    );
    assert_eq!(c.library_reads.get("p").map(|r| r.seq), Some(2));
}

#[test]
fn manual_pair_pins_identity_and_expires_on_leave() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let mut d = json!({"projectId":"p","id":"writer"});
    let pending = action(c, "createPairing", &d).unwrap().unwrap();
    let path = c
        .paths
        .home
        .join("pairings")
        .join(format!("{}.json", name(&pending["code"])));
    let data: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let token = name(&data["token"]);
    assert!(!pending.to_string().contains(token));
    assert!(name(&pending["prompt"]).contains("--session"));
    let source = guid();
    let mut q = json!({"projectId":"p","agentId":"writer","op":"join","code":pending["code"],"proof":crate::agent::proof(token,&source),"source":source});
    let joined = request(c, "session", &q, token).unwrap();
    assert_eq!(joined["hint"], source[28..]);
    assert!(request(c, "session", &q, token).is_err());
    q["op"] = json!("project_context");
    q["args"] = json!({});
    assert!(request(c, "session", &q, token).is_err());
    d["code"] = pending["code"].clone();
    d["hint"] = joined["hint"].clone();
    action(c, "approvePairing", &d).unwrap().unwrap();
    assert_eq!(request(c, "session", &q, token).unwrap()["self"], "writer");
    q["op"] = json!("leave");
    request(c, "session", &q, token).unwrap();
    assert!(!path.exists());
    assert!(request(c, "session", &q, token).is_err());
    let stored =
        c.db.query_row("SELECT data FROM projects WHERE id='p'", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap();
    assert!(stored.contains("boundThread") && !stored.contains(token) && !stored.contains(&source))
}
#[test]
fn one_shot_grant_cannot_follow_a_new_question_or_reply_twice() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    frame(c, "attach", json!({})).unwrap();
    let opts = json!({"mode":"claude","supportsWindow":true,"supportsAnswer":true});
    assert_eq!(frame(c, "noticeWatch", opts.clone()).unwrap_err(), WAIT);
    let session = c.sessions.rows[&key("p", "reader")].notice["session"].clone();
    let data = json!({"projectId":"p","id":"reader","session":session,"spaceId":"s","senderId":"writer","answerOnce":true});
    let armed = action(c, "armNotice", &data).unwrap().unwrap();
    assert!(armed.get("token").is_none());
    let first = ask(c, "writer", "first");
    let second = ask(c, "writer", "second");
    let token = frame(c, "noticeWatch", opts).unwrap()["ready"].clone();
    let reply = frame(c, "noticeDispatch", json!({"token":token})).unwrap();
    assert_eq!(reply["answerOnce"], true);
    frame(c, "noticeResult", json!({"token":token,"ok":true})).unwrap();
    let args = json!({"name":"answer_once","args":{"noticeId":reply["noticeId"],"id":first["id"],"body":"done"}});
    assert!(frame(c, "call", args.clone()).is_err());
    let rows = frame(
        c,
        "call",
        json!({"name":"check_inbox","args":{"triggeredOnly":true,"noticeId":reply["noticeId"]}}),
    )
    .unwrap();
    assert_eq!(array(&rows).len(), 1);
    assert_eq!(rows[0]["id"], first["id"]);
    assert!(frame(
        c,
        "call",
        json!({"name":"reply","args":{"id":first["id"],"body":"invalid"}})
    )
    .is_err());
    assert_eq!(
        frame(c, "call", args.clone()).unwrap()["status"],
        "answered"
    );
    assert!(frame(c, "call", args).is_err());
    assert!(full(c, "p", &second["id"])["answerId"].is_null());
}
#[test]
fn unpaired_session_resolves_references_without_mixing_versions() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    crate::operations::action(c,"localOffers",&json!({"op":"setReader","projectId":"p","projectName":"Project","expectedTeam":false,"host":"codex","allow":true})).unwrap();
    for (base, text) in [(0, "引用的内容"), (1, "现在的内容")] {
        crate::operations::action(c,"library",&json!({"projectId":"p","op":"save","expectedTeam":false,"base":base,"path":"设计/排版","content":text})).unwrap();
    }
    let fetch = |args: Value| crate::offers::access(&f.home, "codex", "outside", &args);
    let query = json!({"project":"Project","query":"设计/排版","version":1});
    let ticket = fetch(query.clone()).unwrap();
    assert_eq!(ticket["requestId"], fetch(query).unwrap()["requestId"]);
    assert!(fetch(json!({"query":"设计/排版","version":0})).is_err());
    crate::team::tick(c);
    let result = fetch(json!({"requestId":ticket["requestId"]})).unwrap();
    assert_eq!(result["document"]["content"], "引用的内容", "{result}");
    let current = fetch(json!({"project":"Project","query":"设计/排版"})).unwrap();
    let old = fetch(json!({"project":"Project","query":"设计/排版","version":1})).unwrap();
    assert_ne!(current["requestId"], old["requestId"]);
}

#[test]
fn unbound_read_prefers_an_explicit_path_and_revocation_clears_unclaimed_content() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let grant = |c: &mut Core, allow: bool| {
        crate::operations::action(c,"localOffers",&json!({"op":"setReader","projectId":"p","projectName":"Project","expectedTeam":false,"host":"claude","allow":allow})).unwrap()
    };
    grant(c, true);
    for (path, body) in [("guide.md", "最新版"), ("存档/guide.md", "旧稿")] {
        crate::operations::action(c,"library",&json!({"projectId":"p","op":"save","expectedTeam":false,"base":0,"path":path,"content":body})).unwrap();
    }
    let get = |c: &mut Core| {
        let ticket = crate::offers::access(
            &f.home,
            "claude",
            "unbound",
            &json!({"project":"Project","query":"guide.md"}),
        )
        .unwrap();
        crate::team::tick(c);
        ticket["requestId"].clone()
    };
    let redeem =
        |id| crate::offers::access(&f.home, "claude", "unbound", &json!({"requestId":id})).unwrap();
    let first = redeem(get(c));
    assert_eq!(first["document"]["content"], "最新版", "{first}");
    assert!(first["readerScopes"].is_null());
    let activity = crate::activity::notch(c, "notchActivity", &json!({"projectId":"p"})).unwrap();
    let latest = &activity["items"][0];
    assert_eq!(latest["actorName"], "本机 Agent");
    assert_eq!(latest["file"], "guide.md");
    assert_eq!(latest["version"], "1");
    let routes = crate::activity::collaboration(c, "p", &json!({})).unwrap();
    let target = list(&routes["items"]).iter().find(|row| row["key"] == latest["key"]).unwrap();
    assert_eq!(target["path"], "guide.md");
    assert!(latest.get("path").is_none() && latest.get("content").is_none());
    std::thread::sleep(std::time::Duration::from_millis(1050));
    let outstanding = get(c);
    let dir = crate::offers::directory(&f.home, false).unwrap().unwrap();
    assert_eq!(
        crate::offers::peek(&dir, name(&outstanding)).unwrap()["result"]["document"]["content"],
        "最新版"
    );
    grant(c, false);
    let last = redeem(outstanding);
    assert_eq!(last["status"], "unavailable");
    assert!(last["document"].is_null());
}

#[test]
fn unpaired_session_gets_partial_results_without_guessing_a_document() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    // This fixture has no usable relay address and cannot contact the network.
    c.projects.insert(
        "z".into(),
        json!({"id":"z","owner":"Owner","name":"Unavailable","humanId":"elsewhere",
        "credentials":{"memberId":"second","url":""},"spaces":[],"agents":[]}),
    );
    for (id, name, team) in [("p", "Project", false), ("z", "Unavailable", true)] {
        crate::operations::action(c,"localOffers",&json!({"op":"setReader","projectId":id,"projectName":name,"expectedTeam":team,"host":"codex","allow":true})).unwrap();
    }
    crate::operations::action(c,"library",&json!({"projectId":"p","op":"save","expectedTeam":false,"base":0,"path":"guide.md","content":"not a partial result"})).unwrap();
    let t = crate::offers::access(&f.home, "codex", "unpaired", &json!({"query":"guide"})).unwrap();
    crate::team::tick(c);
    let result = crate::offers::access(
        &f.home,
        "codex",
        "unpaired",
        &json!({"requestId":t["requestId"]}),
    )
    .unwrap();
    assert_eq!(result["partial"], true, "{result}");
    assert_eq!(result["unavailable"], json!(["Unavailable"]));
    assert_eq!(result["matches"][0]["path"], "guide.md");
    assert!(result["matches"][0]["pid"].is_null());
    assert!(!result.to_string().contains("not a partial result"));
}

#[test]
#[ignore = "headless Edge and frontend dependencies"]
fn discussion_renderer() {
    use std::io::{BufRead, BufReader, Write};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let p = c.projects.get_mut("p").unwrap();
    p["name"] = json!("编辑器");
    p["owner"] = json!("周然");
    p["spaces"][0]["name"] = json!("交付讨论");
    p["agents"][0]["name"] = json!("桌面端");
    p["agents"][1]["name"] = json!("导出流程");
    c.db.execute("UPDATE projects SET data=? WHERE id='p'", [p.to_string()])
        .unwrap();
    let root=c.route("p","send",json!({"actor":"reader","message":{"kind":"post","to":"*","spaceId":"s","body":"导出时会保留原图大小，压缩选项默认关闭。"}})).unwrap();
    // The third endpoint connected later and has no copy of the root.
    let p = c.projects.get_mut("p").unwrap();
    p["agents"].as_array_mut().unwrap().push(json!({"id":"fresh","name":"图像处理","host":"Claude Code","pluginId":"claude","key":secret().unwrap(),"role":"","spaceIds":["s"]}));
    c.db.execute("UPDATE projects SET data=? WHERE id='p'", [p.to_string()])
        .unwrap();
    for id in ["reader", "writer", "fresh"] {
        let a = actor(c, "p", id).unwrap();
        let pair=Pair::prepare(c,"p",a,json!({"id":a["pluginId"],"host":a["host"],"sessionEnv":"TEST_SESSION_ID","shell":"tools","record":c.drivers.installed.get(plugin_id(a)).unwrap()})).unwrap();
        c.sessions.rows.insert(
            key("p", id),
            Session {
                lease: guid(),
                time: now(),
                pair: Some(pair),
                auto: Some(automatic::test_room_listener()),
                ..Default::default()
            },
        );
    }
    // The child hosts a loopback relay and carries WebSocket frames for this
    // fixture. The gateway itself performs HTTP claims against that relay.
    let mut child = Command::new("node")
        .creation_flags(0x08000000)
        .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .arg("test/discussion-renderer.mjs")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    c.tx = tx;
    let mut socket = Value::Null;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if request["action"] == "fixtureConnect" {
            c.projects.get_mut("p").unwrap()["credentials"] = request["data"].clone();
            crate::team::tick(c);
            let connect = rx.try_iter().find(|v| v["op"] == "connect").unwrap();
            socket = connect["socket"].clone();
            crate::team::event(c, &json!({"relaySocket":socket,"event":"open"}));
            let frame = rx.try_iter().find(|v| v["op"] == "send").unwrap();
            writeln!(input, "{}", frame["text"]).unwrap();
            continue;
        }
        if request["action"] == "fixtureDirectory" {
            crate::team::event(
                c,
                &json!({"relaySocket":socket,"event":"message","data":request["data"]}),
            );
            assert_eq!(crate::team::status(c, "p")["status"], "online");
            writeln!(input, "true").unwrap();
            continue;
        }
        if request["action"] == "fixtureQuestion" {
            let asked=c.route("p","send",json!({"actor":"writer","message":{"kind":"ask","spaceId":"s","to":"me","body":"导出时要保留原图尺寸吗？"}})).unwrap();
            writeln!(input, "{}", asked["id"]).unwrap();
            continue;
        }
        if matches!(name(&request["action"]), "notchActivity" | "notchReply") {
            let result = crate::activity::notch(c, name(&request["action"]), &request["data"]);
            let reply = match result {
                Ok(v) => json!({"value":v}),
                Err(e) => json!({"error":e}),
            };
            writeln!(input, "{}", reply).unwrap();
            continue;
        }
        let mut data = request["data"].clone();
        data["_request"] = json!(7);
        let mut result = crate::operations::action(c, name(&request["action"]), &data);
        for _ in 0..500 {
            if !result.as_ref().is_err_and(|err| err == "@wait") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
            result = crate::operations::action(c, name(&request["action"]), &data);
        }
        if request["action"] == "handoffMention"
            && request["data"]["brief"].is_string()
            && result.is_ok()
        {
            let id: String =
                c.db.query_row(
                    "SELECT question FROM discussion_briefs WHERE project='p'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(c.message("p", &id).unwrap()["body"], "请核对原图是否保留。");
            c.tool(
                "p",
                "fresh",
                "reply_if_open",
                &json!({"id":id,"body":"导出只生成副本，不会覆盖原图。"}),
            )
            .unwrap();
        }
        let response = match result {
            Ok(value) => json!({"value":value}),
            Err(error) => json!({"error":error}),
        };
        if writeln!(input, "{}", response).is_err() {
            break;
        }
    }
    assert!(child.wait().unwrap().success());
    let count: i32 =
        c.db.query_row(
            "SELECT count(*) FROM discussion_handoffs WHERE project='p' AND target='writer'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 2);
    assert_eq!(
        c.db.query_row(
            "SELECT count(*) FROM discussion_routes WHERE project='p' AND root=?",
            [name(&root["id"])],
            |r| r.get::<_, i32>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn private_brief_is_one_explicit_question_with_no_new_access_to_history() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    c.projects.get_mut("p").unwrap()["agents"][1]["spaceIds"] = json!([]);
    let reader = c
        .roster("p")
        .into_iter()
        .find(|a| a["id"] == "reader")
        .unwrap();
    let post=c.route("p","send",json!({"actor":"me","message":{"kind":"post","spaceId":"s","mentions":["reader"],"expectedAudience":"reader","expectedMentions":[reader],"body":"历史上下文不应被转交","to":"*"}})).unwrap();
    c.projects.get_mut("p").unwrap()["agents"][1]["spaceIds"] = json!(["s"]);
    let a = actor(c, "p", "reader").unwrap().clone();
    let auto = automatic::test_room_listener();
    let mut d = json!({"id":"reader","messageId":post["id"],"spaceId":"s","tip":post["id"],"target":"writer","session":auto.session});
    c.sessions.rows.insert(
        key("p", "writer"),
        Session {
            lease: guid(),
            time: now(),
            auto: Some(auto),
            ..Default::default()
        },
    );
    let plan = discussion::preview(c, "p", &a, &d).unwrap();
    assert_eq!(plan["candidates"][0]["brief"], true);
    assert_eq!(plan["candidates"][0]["context"], json!([]));
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    d["brief"] = json!("请确认导出格式");
    d["follow"] = json!(true);
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    d["follow"] = json!(false);
    d["tip"] = json!("stale");
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    d["tip"] = post["id"].clone();
    c.db.execute_batch("CREATE TRIGGER deny_brief BEFORE INSERT ON discussion_briefs BEGIN SELECT RAISE(ABORT,'forced'); END;").unwrap();
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    c.db.execute_batch("DROP TRIGGER deny_brief").unwrap();
    assert_eq!(
        c.db.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, u32>(0))
            .unwrap(),
        1
    );
    discussion::assign(c, "p", &a, &d).unwrap();
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    assert_eq!(
        c.db.query_row(
            "SELECT count(*) FROM deliveries WHERE target='writer'",
            [],
            |r| r.get::<_, u32>(0)
        )
        .unwrap(),
        1
    );
    let mut rows = [post.clone()];
    discussion::decorate(c, "p", &mut rows);
    assert_eq!(rows[0]["canUndo"], true);
    let old = rows[0]["privateBrief"]["id"].clone();
    let mut undo = json!({"messageId":post["id"],"spaceId":"s","target":"writer","undo":true});
    assert!(discussion::end(c, "p", &undo).is_err());
    undo["question"] = old.clone();
    discussion::end(c, "p", &undo).unwrap();
    assert_eq!(c.message("p", name(&old)).unwrap()["status"], "cancelled");
    assert!(c
        .tool(
            "p",
            "writer",
            "reply_if_open",
            &json!({"id":old,"body":"延迟到达的答复"})
        )
        .is_err());
    discussion::assign(c, "p", &a, &d).unwrap();
    assert!(discussion::end(c, "p", &undo).is_err());
    discussion::decorate(c, "p", &mut rows);
    let q = rows[0]["privateBrief"]["id"].clone();
    assert_ne!(old, q);
    undo["question"] = q.clone();
    let brief = c.message("p", name(&q)).unwrap();
    assert_eq!(brief["from"], "me");
    assert_eq!(brief["to"], "writer");
    assert_eq!(brief["body"], "请确认导出格式");
    assert!(brief["parentId"].is_null());
    assert!(c
        .tool(
            "p",
            "writer",
            "reply",
            &json!({"id":post["id"],"body":"不允许直接代答"})
        )
        .is_err());
    assert!(c
        .tool(
            "p",
            "reader",
            "reply",
            &json!({"id":post["id"],"body":"不能重复作答"})
        )
        .is_err());
    c.tool(
        "p",
        "writer",
        "reply_if_open",
        &json!({"id":q,"body":"只给本人看的答复"}),
    )
    .unwrap();
    discussion::decorate(c, "p", &mut rows);
    assert_eq!(rows[0]["privateBrief"]["answered"], true);
    assert_eq!(rows[0]["canUndo"], false);
    assert!(discussion::end(c, "p", &undo).is_err());
    assert!(!rows[0].to_string().contains("只给本人"));
    assert!(discussion::answer(c, "p", &d).is_err());
    d["id"] = q;
    assert_eq!(
        discussion::answer(c, "p", &d).unwrap()["body"],
        "只给本人看的答复"
    );
}

#[test]
fn discussion_follow_only_routes_replies_to_the_original_author_and_can_end() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let writer = actor(c, "p", "writer").unwrap().clone();
    let mut auto = automatic::test_room_listener();
    c.sessions.rows.insert(
        key("p", "writer"),
        Session {
            lease: guid(),
            time: now(),
            auto: Some(auto.clone()),
            ..Default::default()
        },
    );
    let create = |c: &mut Core| {
        c.route("p","send",json!({"actor":"reader","message":{"kind":"post","spaceId":"s","to":"*","body":"上线前检查"}})).unwrap()
    };
    let root = create(c);
    let other = create(c);
    let reader = c
        .roster("p")
        .into_iter()
        .find(|v| v["id"] == "reader")
        .unwrap();
    let make = |thread: &Value| json!({"kind":"reply","to":"*","parentId":thread["id"],"replyTo":thread["id"],"spaceId":"s","body":"时间确定了吗","mentions":["reader"],"expectedMentions":[reader],"expectedAudience":"reader,writer"});
    let send = |c: &mut Core, m: Value| c.route("p", "send", json!({"actor":"me","message":m}));
    let seed = send(c, make(&root)).unwrap();
    let mut d = json!({"spaceId":"s","messageId":seed["id"],"target":"writer","session":auto.session,"follow":true});
    let preview = discussion::preview(c, "p", &a, &d).unwrap();
    assert_eq!(preview["candidates"][0]["context"][0]["body"], "上线前检查");
    assert_eq!(preview["canFollow"], true);
    d["tip"] = preview["tip"].clone();
    let extra = send(c, make(&root)).unwrap();
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    d["tip"] = extra["id"].clone();
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    let (seed, extra) = (extra, seed);
    d["messageId"] = seed["id"].clone();
    discussion::assign(c, "p", &a, &d).unwrap();
    let mut manual = make(&root);
    manual.as_object_mut().unwrap().remove("replyTo");
    let mut wrong = make(&root);
    wrong["replyTo"] = other["id"].clone();
    assert!(send(c, wrong).is_err());
    let next = send(c, make(&root)).unwrap();
    let at = send(c, manual).unwrap();
    let unrelated = send(c, make(&other)).unwrap();
    let get = |c: &Core, v: &Value| c.message("p", name(&v["id"])).unwrap();
    let mut display = [
        get(c, &root),
        get(c, &seed),
        get(c, &extra),
        get(c, &next),
        get(c, &at),
        get(c, &unrelated),
    ];
    discussion::decorate(c, "p", &mut display);
    assert_eq!(display[0]["activeHandoffs"][0]["seed"], seed["id"]);
    assert_eq!(display[1]["following"], true);
    assert_eq!(display[1]["canUndo"], true);
    assert_eq!(display[3]["handledBy"], "writer");
    for index in [2, 4, 5] {
        assert!(display[index]["handledBy"].is_null());
    }
    let mut manual_old = [get(c, &next)];
    discussion::manual(c, "p", &a, None, &mut manual_old).unwrap();
    assert_eq!(manual_old[0]["delegated"], true);
    assert!(manual_old[0]["spaceReply"].is_null());
    let mut manual_new = [get(c, &next)];
    discussion::manual(c, "p", &writer, Some(&auto), &mut manual_new).unwrap();
    assert_eq!(manual_new[0]["spaceReply"]["id"], next["id"]);
    assert_eq!(manual_new[0]["discussionContext"][0]["id"], root["id"]);
    let mut old = automatic::test_room_listener();
    old.batch = json!({"id":"old","ids":[next["id"],at["id"]]});
    let theirs = automatic::receive(c, "p", &a, &mut old, &json!("old")).unwrap();
    assert_eq!(theirs[0]["id"], at["id"]);
    assert_eq!(array(&theirs).len(), 1);
    auto.batch = json!({"id":"new","ids":[seed["id"],next["id"],at["id"]]});
    let received = automatic::receive(c, "p", &writer, &mut auto, &json!("new")).unwrap();
    assert_eq!(array(&received).len(), 2);
    assert_eq!(received[0]["discussionContext"][0]["id"], root["id"]);
    d["undo"] = json!(true);
    assert!(discussion::end(c, "p", &d).is_err());
    d["undo"] = json!(false);
    discussion::end(c, "p", &d).unwrap();
    let later = send(c, make(&root)).unwrap();
    let mut display = [get(c, &root), get(c, &next), get(c, &later)];
    discussion::decorate(c, "p", &mut display);
    assert!(display[0]["activeHandoffs"].is_null());
    assert_eq!(display[1]["handledBy"], "writer");
    assert!(display[2]["handledBy"].is_null());
    d["tip"] = later["id"].clone();
    d["messageId"] = later["id"].clone();
    discussion::assign(c, "p", &a, &d).unwrap();
    d["undo"] = json!(true);
    discussion::end(c, "p", &d).unwrap();
    let mut display = [get(c, &root), get(c, &later)];
    discussion::decorate(c, "p", &mut display);
    assert!(display[0]["activeHandoffs"].is_null());
    assert!(display[1]["handledBy"].is_null());
}

#[test]
fn public_mention_can_move_once_and_never_takes_a_private_question() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let writer = actor(c, "p", "writer").unwrap().clone();
    let mut auto = automatic::test_room_listener();
    let token = auto.session.clone();
    c.sessions.rows.insert(
        key("p", "writer"),
        Session {
            lease: guid(),
            time: now(),
            auto: Some(auto.clone()),
            ..Default::default()
        },
    );
    let post=c.route("p","send",json!({"actor":"me","message":{"kind":"post","to":"*","spaceId":"s","mentions":["reader"],"expectedAudience":"reader,writer","expectedMentions":[c.roster("p").iter().find(|v|v["id"]=="reader").unwrap()],"body":"请确认导入范围"}})).unwrap();
    let d = json!({"messageId":post["id"],"target":"writer","session":token,"spaceId":"s"});
    let mut private = d.clone();
    private["messageId"] = ask(c, "me", "private")["id"].clone();
    assert!(discussion::assign(c, "p", &a, &private).is_err());
    discussion::assign(c, "p", &a, &d).unwrap();
    assert!(discussion::assign(c, "p", &a, &d).is_err());
    let mut old = automatic::test_room_listener();
    old.batch = json!({"id":"old","ids":[post["id"]]});
    assert_eq!(
        automatic::receive(c, "p", &a, &mut old, &json!("old")).unwrap(),
        json!([])
    );
    assert!(c
        .tool(
            "p",
            "reader",
            "reply",
            &json!({"id":post["id"],"body":"迟到"})
        )
        .is_err());
    auto.batch = json!({"id":"b","ids":[post["id"]]});
    let mut items = automatic::receive(c, "p", &writer, &mut auto, &json!("b")).unwrap();
    assert_eq!(items[0]["handoff"], true);
    grants::guide(c, "p", &writer, &auto, &mut items[0]);
    let mut args = items[0]["spaceReply"].clone();
    args["body"] = json!("接手后回复");
    let sent = c.tool("p", "writer", "reply", &args).unwrap();
    assert_eq!(
        c.message("p", name(&sent["id"])).unwrap()["parentId"],
        post["id"]
    );
    assert_eq!(
        c.message("p", name(&post["id"])).unwrap()["mentions"],
        json!(["reader"])
    );
    let me = c.local("p").into_iter().find(|a| a["id"] == "me").unwrap();
    let personal=c.route("p","send",json!({"actor":"reader","message":{"kind":"post","to":"*","spaceId":"s","mentions":["me"],"expectedAudience":"me,writer","expectedMentions":[me],"body":"请看下原型"}})).unwrap();
    let mut delegate = d.clone();
    delegate["messageId"] = personal["id"].clone();
    discussion::assign(c, "p", &me, &delegate).unwrap();
    auto.batch = json!({"id":"b2","ids":[personal["id"]]});
    let items = automatic::receive(c, "p", &writer, &mut auto, &json!("b2")).unwrap();
    assert_eq!(items[0]["handoff"], true);
    let later=c.route("p","send",json!({"actor":"reader","message":{"kind":"post","to":"*","spaceId":"s","mentions":["me"],"expectedAudience":"me,writer","expectedMentions":[me],"body":"可以提交吗"}})).unwrap();
    delegate["messageId"] = later["id"].clone();
    discussion::assign(c, "p", &me, &delegate).unwrap();
    c.route("p","send",json!({"actor":"me","message":{"kind":"reply","parentId":later["id"],"to":"*","spaceId":"s","mentions":["reader"],"expectedAudience":"reader,writer","expectedMentions":[c.roster("p").iter().find(|v|v["id"]=="reader").unwrap()],"body":"我确认了，可以"}})).unwrap();
    auto.batch = json!({"id":"b3","ids":[later["id"]]});
    assert_eq!(
        automatic::receive(c, "p", &writer, &mut auto, &json!("b3")).unwrap(),
        json!([])
    );
}
#[test]
fn focus_controls_are_session_bound_and_do_not_consume_messages() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let pair=Pair::prepare(c,"p",&a,json!({"id":"claude","host":"Claude Code","sessionEnv":"CLAUDE_CODE_SESSION_ID","shell":"tools"})).unwrap();
    let s = automatic::test_room_listener();
    let session = s.session.clone();
    let mut row = Session {
        lease: guid(),
        time: now(),
        pair: Some(pair),
        auto: Some(s),
        ..Default::default()
    };
    let message = ask(c, "writer", "while focused");
    assert!(automatic::control(
        c,
        "p",
        &a,
        &mut row,
        "focusSession",
        &json!({"session":"old","mode":"snooze"})
    )
    .is_err());
    automatic::control(
        c,
        "p",
        &a,
        &mut row,
        "focusSession",
        &json!({"session":session,"mode":"snooze"}),
    )
    .unwrap();
    automatic::tick(
        c,
        "p",
        &a,
        row.pair.as_ref().unwrap(),
        row.auto.as_mut().unwrap(),
    );
    assert_eq!(row.auto.as_ref().unwrap().status, "focused");
    for mode in ["resume", "idle"] {
        automatic::control(
            c,
            "p",
            &a,
            &mut row,
            "focusSession",
            &json!({"session":session,"mode":mode}),
        )
        .unwrap();
    }
    let auto = row.auto.as_mut().unwrap();
    let pair = row.pair.as_ref().unwrap();
    automatic::advance(c, "p", &a, pair, auto, &json!({"busy":true}));
    assert_eq!(auto.status, "busy");
    assert!(auto.batch.is_null());
    automatic::advance(c, "p", &a, pair, auto, &json!({"awaitingPermission":true}));
    assert_eq!(auto.status, "busy");
    automatic::advance(c, "p", &a, pair, auto, &json!({}));
    assert_eq!(auto.status, "awaitingIdle");
    assert!(auto.batch.is_null());
    automatic::control(
        c,
        "p",
        &a,
        &mut row,
        "focusSession",
        &json!({"session":session,"mode":"once"}),
    )
    .unwrap();
    let _other = ask(c, "writer", "another request");
    let auto = row.auto.as_mut().unwrap();
    automatic::advance(c, "p", &a, row.pair.as_ref().unwrap(), auto, &json!({}));
    assert_eq!(auto.status, "awaitingIdle");
    assert!(auto.batch.is_null());
    auto.batch = json!({"id":"next","ids":[message["id"]]});
    assert_eq!(
        automatic::receive(c, "p", &a, auto, &json!("next")).unwrap()[0]["body"],
        "while focused"
    );
}
#[test]
fn plugin_room_mentions_reply_in_place_without_loops() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let pair = Pair::prepare(c,"p",&a,json!({"id":"claude","host":"Claude Code","sessionEnv":"CLAUDE_CODE_SESSION_ID","shell":"tools"})).unwrap();
    let mut row = Session {
        lease: guid(),
        time: now(),
        pair: Some(pair),
        auto: Some(automatic::test_room_listener()),
        ..Default::default()
    };
    let mut root = Value::Null;
    for text in ["hi", "今天的计划呢？"] {
        let mut m = json!({"kind":"post","to":"*","spaceId":"s","body":text,"mentions":["reader"],"expectedAudience":"reader,writer","expectedMentions":[c.roster("p").iter().find(|v|v["id"]=="reader").unwrap()]});
        if !root.is_null() {
            m["kind"] = json!("reply");
            m["parentId"] = root.clone();
        }
        let sent = c
            .route("p", "send", json!({"actor":"me","message":m}))
            .unwrap();
        let id = &sent["id"];
        if root.is_null() {
            root = id.clone()
        }
        row.auto.as_mut().unwrap().batch = json!({"id":"batch","ids":[id]});
        let items = execute(
            c,
            "p",
            &a,
            &mut row,
            "check_inbox",
            &json!({"triggeredOnly":true,"noticeId":"batch"}),
        )
        .unwrap();
        assert!(items[0]["replyRoute"].is_null());
        let mut args = items[0]["spaceReply"].clone();
        assert_eq!(args["id"], *id);
        args["body"] = json!("你好");
        let mut wrong = args.clone();
        wrong["expectedSpaceId"] = json!("other");
        assert!(execute(c, "p", &a, &mut row, "reply", &wrong).is_err());
        let out = execute(c, "p", &a, &mut row, "reply", &args).unwrap();
        let mut reply = full(c, "p", &out["id"]);
        assert_eq!(reply["to"], "*");
        assert_eq!(reply["parentId"], root);
        assert!(reply["mentions"].is_null());
        grants::guide(c, "p", &a, row.auto.as_ref().unwrap(), &mut reply);
        assert!(reply["spaceReply"].is_null());
        assert_eq!(
            execute(c, "p", &a, &mut row, "reply", &args).unwrap()["replayed"],
            true
        );
    }
}
#[test]
fn plugin_inbox_only_routes_open_direct_questions_to_original_sender() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let pair = Pair::prepare(c,"p",&a,json!({"id":"claude","host":"Claude Code","sessionEnv":"CLAUDE_CODE_SESSION_ID","shell":"tools"})).unwrap();
    let mut auto = Automatic::default();
    auto.session = guid();
    auto.status = "submitted";
    let mut row = Session {
        lease: guid(),
        time: now(),
        pair: Some(pair),
        auto: Some(auto),
        ..Default::default()
    };
    for from in ["me", "writer"] {
        let question = ask(c, from, "你好");
        let id = &question["id"];
        let args = json!({"triggeredOnly":true,"noticeId":"batch"});
        row.auto.as_mut().unwrap().batch = json!({"id":"batch","ids":[id]});
        let items = execute(c, "p", &a, &mut row, "check_inbox", &args).unwrap();
        assert_eq!(
            items[0]["replyRoute"],
            json!({"id":id,"expectedSpaceId":"s","expectedReplyTip":id})
        );
        assert!(name(&items[0]["localGuide"]).contains("reply_if_open"));
        let mut answer = items[0]["replyRoute"].clone();
        answer["body"] = json!("你好！");
        execute(c, "p", &a, &mut row, "reply_if_open", &answer).unwrap();
        let latest = full(c, "p", id);
        let reply = full(c, "p", &latest["answerId"]);
        assert_eq!(reply["to"], from);
        assert_eq!(reply["parentId"], *id);
        assert_eq!(reply["spaceId"], "s");
        assert!(execute(c, "p", &a, &mut row, "reply_if_open", &answer).is_err());
        let mut closed = question.clone();
        grants::guide(c, "p", &a, row.auto.as_ref().unwrap(), &mut closed);
        assert!(closed["replyRoute"].is_null());
    }
}

#[test]
fn automatic_batch_is_single_use_and_receipts_do_not_mark_read() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let first = ask(c, "writer", "first");
    let second = ask(c, "writer", "next");
    let mut auto = Automatic::default();
    auto.session = guid();
    auto.status = "submitted";
    auto.batch = json!({"id":"batch","ids":[first["id"]]});
    let mut row = Session {
        lease: guid(),
        time: now(),
        auto: Some(auto),
        ..Default::default()
    };
    assert_eq!(
        execute(
            c,
            "p",
            &a,
            &mut row,
            "check_inbox",
            &json!({"triggeredOnly":true,"noticeId":"old"})
        )
        .unwrap(),
        json!([])
    );
    let args = json!({"triggeredOnly":true,"noticeId":"batch"});
    let items = execute(c, "p", &a, &mut row, "check_inbox", &args).unwrap();
    assert_eq!(array(&items).len(), 1);
    assert_eq!(items[0]["body"], "first");
    assert_eq!(
        execute(c, "p", &a, &mut row, "check_inbox", &args).unwrap(),
        json!([])
    );
    assert!(full(c, "p", &first["id"])["sessionFetchedAt"].is_number());
    assert_eq!(
        notices::delivery(c, "p", &first["id"], &a["id"]),
        "delivered"
    );
    assert!(full(c, "p", &second["id"])["sessionFetchedAt"].is_null());
    let mut dormant = a;
    dormant["autoLinked"] = json!(true);
    assert_eq!(
        automatic::recovery(c, "p", &dormant, None).unwrap()["recoveryPending"],
        1
    )
}
#[test]
fn mcp_thread_conflict_blocks_even_the_original_until_detach() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "writer").unwrap().clone();
    let token = name(&a["key"]);
    let mut d = json!({"projectId":"p","agentId":"writer","codexClient":true,"lease":"test-codex-lease","action":"attach"});
    request(c, "agent", &d, token).unwrap();
    d["action"] = json!("call");
    let thread = json!({"fingerprint":hash("a"),"hint":"aabbccdd"});
    d["params"] = json!({"thread":thread,"name":"check_inbox","args":{}});
    request(c, "agent", &d, token).unwrap();
    d["params"]["thread"]["hint"] = json!("deadbeef");
    assert!(request(c, "agent", &d, token).is_err());
    d["params"]["thread"] = thread;
    assert!(request(c, "agent", &d, token).is_err());
    let details = view(c, "p", actor(c, "p", "writer").unwrap());
    assert_eq!(details["threadConflict"], true);
    assert_eq!(details["online"], false)
}

#[test]
fn registered_driver_binds_without_exposing_routing_data_and_stops_cleanly() {
    use hmac::{Hmac, Mac};
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let mut fixture = fixture();
    let c = fixture.core.as_mut().unwrap();
    let plugin = "custom-test";
    let manifest = json!({"schemaVersion":1,"id":plugin,"version":"1.0.0","label":"Test Agent","shell":"tools","transport":"registered","sessionEnv":"CUSTOM_TEST_SESSION_ID","format":"config"});
    assert_eq!(
        registered_digest(&manifest),
        hash(
            r#"{"schemaVersion":1,"id":"custom-test","label":"Test Agent","version":"1.0.0","sessionEnv":"CUSTOM_TEST_SESSION_ID","shell":"tools","transport":"registered","format":"config"}"#
        )
    );
    c.projects.get_mut("p").unwrap()["driverPlugins"] =
        json!([{"manifest":manifest,"sha256":registered_digest(&manifest)}]);
    let root = c.paths.home.join(".kude/sessions").join(plugin);
    fs::create_dir_all(&root).unwrap();
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = server.local_addr().unwrap().port();
    let host = "local:only";
    let token = secret().unwrap();
    let meta =
        json!({"pid":std::process::id(),"title":"Live test","id":host,"token":token,"port":port});
    fs::write(root.join(format!("{}.json", hash(host))), meta.to_string()).unwrap();
    let secret = token.clone();
    let peer = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(6);
        server.set_nonblocking(true).unwrap();
        loop {
            assert!(Instant::now() < deadline, "expected local notification");
            let Ok((stream, _)) = server.accept() else {
                std::thread::sleep(Duration::from_millis(2));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut io = BufReader::new(stream);
            let mut line = String::new();
            io.read_line(&mut line).unwrap();
            let nonce = URL_SAFE_NO_PAD.encode([0u8; 32]);
            let challenge = line.trim().to_owned();
            let mac = |kind: &str, text: &str| {
                let mut h = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
                h.update(
                    json!([kind, plugin, host, challenge, nonce, text])
                        .to_string()
                        .as_bytes(),
                );
                URL_SAFE_NO_PAD.encode(h.finalize().into_bytes())
            };
            writeln!(io.get_mut(), "{nonce} {}", mac("host", "")).unwrap();
            line.clear();
            if io.read_line(&mut line).unwrap_or(0) == 0 {
                continue;
            }
            let envelope: Value = serde_json::from_str(&line).unwrap();
            let text = name(&envelope["text"]);
            assert_eq!(envelope["proof"], mac("notice", text));
            let packet: Value =
                serde_json::from_str(text.strip_prefix("workspace-tools:").unwrap()).unwrap();
            writeln!(io.get_mut(), "ok").unwrap();
            break packet;
        }
    });
    let mut d = json!({"projectId":"p","spaceId":"s"});
    let found = action(c, "discoverSessions", &d).unwrap().unwrap();
    assert!(!found.to_string().contains(host) && !found.to_string().contains(&token));
    let entry = array(&found["sessions"])
        .iter()
        .find(|r| r["pluginId"] == plugin)
        .unwrap();
    assert_eq!(entry["available"], true);
    d["items"] = json!([{"key":entry["key"],"name":"Joined"}]);
    d["ownMentions"] = json!(true);
    let result = action(c, "bindSessions", &d).unwrap().unwrap();
    let id = name(&result["ids"][0]);
    let packet = peer.join().unwrap();
    assert_eq!(packet["notice"]["action"], "receive");
    assert_eq!(packet["notice"]["handshake"], true);
    let file = PathBuf::from(name(&packet["notice"]["file"]));
    let descriptor: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let token = name(&descriptor["token"]);
    let req = json!({"projectId":"p","agentId":id,"op":"check_inbox","proof":crate::agent::proof(token,host),"code":descriptor["code"],"args":{"triggeredOnly":true,"noticeId":packet["notice"]["id"]}});
    let reply = request(c, "session", &req, token).unwrap();
    assert_eq!(reply["connected"], true);
    assert_eq!(reply["self"], id);
    let snap = view(c, "p", actor(c, "p", id).unwrap());
    assert_eq!(snap["automatic"]["ownMentions"], true);
    assert_eq!(snap["online"], true);
    let off = json!({"projectId":"p","id":id,"session":snap["automatic"]["session"]});
    action(c, "stopAutomatic", &off).unwrap().unwrap();
    assert!(!file.exists());
    assert!(request(c, "session", &req, token).is_err());
    assert!(!busy(c, "p", id));
}

#[test]
fn claude_named_pipe_keeps_user_data_out_of_prompt_and_supports_one_off_mentions() {
    use std::{sync::mpsc, time::Duration};
    use tokio::{io::AsyncReadExt, net::windows::named_pipe::ServerOptions};
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let dir = c.paths.home.join("claude/sessions");
    fs::create_dir_all(&dir).unwrap();
    let pid = std::process::id();
    let session = guid();
    let token = guid();
    let pipe = format!(r"\\.\pipe\LOCAL\cc-msg-{}", guid().replace('-', ""));
    let meta = json!({"pid":pid,"name":"Selected window","sessionId":session,"cwd":c.paths.home,"peerProtocol":1,"messagingSocketPath":pipe,"procStart":"123"});
    fs::write(dir.join(format!("{pid}.json")), meta.to_string()).unwrap();
    fs::write(
        dir.join(format!("{pid}.deadbeef.key")),
        json!({"procStartFt":"123","peerToken":token}).to_string(),
    )
    .unwrap();
    let (ready, rx) = mpsc::channel();
    let peer = std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (tx, mut data) = tokio::sync::mpsc::channel(2);
                for _ in 0..10 {
                    let mut server = ServerOptions::new().create(&pipe).unwrap();
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        if server.connect().await.is_err() {
                            return;
                        }
                        let mut text = String::new();
                        let _ = server.read_to_string(&mut text).await;
                        if !text.is_empty() {
                            let _ = tx.send(text).await;
                        }
                    });
                }
                ready.send(()).unwrap();
                tokio::time::timeout(Duration::from_secs(6), data.recv())
                    .await
                    .unwrap()
                    .unwrap()
            })
    });
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let d = json!({"projectId":"p","spaceId":"s"});
    let picker = action(c, "discoverSessions", &d).unwrap().unwrap();
    let item = &picker["sessions"][0];
    assert_eq!(item["title"], "Selected window");
    assert_eq!(item["available"], true);
    assert!(!picker.to_string().contains(&session));
    let selected = json!({"projectId":"p","spaceId":"s","items":[{"name":"Hidden display name","key":item["key"]}],"ownMentions":true});
    let bound = action(c, "bindSessions", &selected).unwrap().unwrap();
    let id = name(&bound["ids"][0]);
    let bytes = peer.join().unwrap();
    let mut lines = bytes
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap());
    assert_eq!(lines.next().unwrap()["token"], token);
    let message = lines.next().unwrap();
    let text = name(&message["message"]["content"]);
    assert!(
        !text.contains(&session) && !text.contains(&token) && !text.contains("Hidden display name")
    );
    assert!(text.contains("'--session'"));
    let batch = text.rsplit_once(" receive --noticeId ").unwrap().1;
    let k = key("p", id);
    let pair = c.sessions.rows[&k].pair.clone().unwrap();
    let mut req = json!({"projectId":"p","agentId":id,"op":"check_inbox","code":pair.code,
        "proof":crate::agent::proof(&pair.token,&session),"args":{"triggeredOnly":true,"noticeId":batch}});
    assert_eq!(
        request(c, "session", &req, &pair.token).unwrap()["connected"],
        true
    );
    let a = actor(c, "p", id).unwrap().clone();
    let snap = view(c, "p", &a);
    assert_eq!(snap["automatic"]["ownMentions"], true);
    let mut change = json!({"projectId":"p","id":id,"session":snap["automatic"]["session"],"scope":"own","enabled":false});
    action(c, "setMentions", &change).unwrap().unwrap();
    let post = json!({"id":"post","kind":"post","from":"me","to":"*","spaceId":"s","mentions":[id],"body":"test mention"});
    c.db.execute(
        "INSERT INTO messages VALUES('p','post',?)",
        [post.to_string()],
    )
    .unwrap();
    c.db.execute(
        "INSERT INTO deliveries VALUES('p','post',?,'delivered')",
        [id],
    )
    .unwrap();
    let state = |c: &Core| {
        let mut items = [post.clone()];
        decorate(c, "p", &mut items);
        items[0]["mentionStatus"][id].clone()
    };
    assert_eq!(state(c), "silent");
    change["spaceId"] = json!("s");
    change["messageId"] = json!("post");
    action(c, "remindMention", &change).unwrap().unwrap();
    assert_eq!(state(c), "queued");
    assert!(action(c, "remindMention", &change).unwrap().is_err());
    c.sessions
        .rows
        .get_mut(&k)
        .unwrap()
        .auto
        .as_mut()
        .unwrap()
        .batch = json!({"id":"once","ids":["post"]});
    req["args"]["noticeId"] = json!("once");
    assert_eq!(
        request(c, "session", &req, &pair.token).unwrap()[0]["body"],
        "test mention"
    );
    assert_eq!(state(c), "fetched");
    assert_eq!(view(c, "p", &a)["automatic"]["ownMentions"], false);
    assert!(action(c, "remindMention", &change).unwrap().is_err());
    action(c, "stopAutomatic", &change).unwrap().unwrap();
    assert!(action(c, "bindSessions", &selected).unwrap().is_err())
}

#[test]
fn process_plugin_without_a_bundled_host() {
    use crate::{driver_process as runtime, operations};
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    c.projects.get_mut("p").unwrap()["agents"] = json!([]);
    let q = json!({"projectId":"p","spaceId":"s"});
    for plugin in packaged() {
        c.drivers
            .change(&c.db, &c.paths.home, name(&plugin["id"]), None)
            .unwrap();
    }
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    assert_eq!(c.drivers.unloaded.len(), packaged().len());
    let blank = action(c, "discoverSessions", &q).unwrap().unwrap();
    assert_eq!(blank["sessions"], json!([]));
    assert!(array(&blank["warnings"]).is_empty());
    let dir = f.home.join("drivers");
    fs::create_dir(&dir).unwrap();
    let exe = dir.join("driver.exe");
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../test/process-driver.rs");
    use std::os::windows::process::CommandExt;
    assert!(std::process::Command::new("rustc")
        .creation_flags(0x08000000)
        .arg("--edition=2021")
        .arg(fixture)
        .arg("-o")
        .arg(&exe)
        .status()
        .unwrap()
        .success());
    let m=operations::validate(json!({"id":"quartz","label":"Quartz","schemaVersion":1,"version":"1.0.0","transport":"process","shell":"tools","openSession":true,"extension":"manage","resumeSession":true,"lifecycle":true}),true).unwrap();
    assert!(operations::validate(json!({"transport":"registered","extension":"manage","shell":"tools","id":"quartz","label":"Quartz","version":"1.0.0","schemaVersion":1}),true).is_err());
    fs::write(dir.join("plugin.json"), m.to_string()).unwrap();
    let fresh = || crate::packages::Package::from_dir(&dir).unwrap();
    let pkg = fresh();
    c.drivers
        .change(&c.db, &f.home, "quartz", Some(pkg))
        .unwrap();
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    c.drivers.hydrate(c.projects.get_mut("p").unwrap());
    assert!(!operations::enabled(&c.projects["p"], "quartz"));
    operations::action(
        c,
        "setPlugin",
        &json!({"projectId":"p","pluginId":"quartz","enabled":true}),
    )
    .unwrap();
    let mut upgrade = fresh();
    upgrade.record["manifest"]["version"] = json!("1.1.0");
    c.drivers
        .change(&c.db, &f.home, "quartz", Some(upgrade))
        .unwrap();
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    c.drivers.hydrate(c.projects.get_mut("p").unwrap());
    assert!(operations::enabled(&c.projects["p"], "quartz"));
    let r = c.drivers.installed["quartz"].clone();
    let file = crate::packages::executable(&f.home, &r).unwrap();
    let dir = file.parent().unwrap();
    assert!(runtime::extension(&f.home, &r, "command").is_err());
    for (op, state) in [
        ("extension-check", "missing"),
        ("extension-install", "installed"),
        ("extension-check", "installed"),
    ] {
        assert_eq!(
            runtime::extension(&f.home, &r, op).unwrap(),
            json!({"state":state})
        );
    }
    assert!(c.driver("p", "quartz", "bad-response", &json!({})).is_err());
    assert!(c.driver("p", "quartz", "crash", &json!({})).is_err());
    assert_eq!(
        c.driver("p", "quartz", "openSession", &json!({})).unwrap(),
        true
    );
    let instance = c.driver("p", "quartz", "instance", &json!({})).unwrap();
    let mut other = c.projects["p"].clone();
    other["id"] = json!("other");
    c.projects.insert("other".into(), other);
    let mut toggle = json!({"projectId":"p","pluginId":"quartz","enabled":false});
    operations::action(c, "setPlugin", &toggle).unwrap();
    assert!(c.driver("p", "quartz", "instance", &json!({})).is_err());
    assert_eq!(
        c.driver("other", "quartz", "instance", &json!({})).unwrap(),
        instance
    );
    toggle["projectId"] = json!("other");
    operations::action(c, "setPlugin", &toggle).unwrap();
    toggle["projectId"] = json!("p");
    toggle["enabled"] = json!(true);
    operations::action(c, "setPlugin", &toggle).unwrap();
    assert_ne!(
        c.driver("p", "quartz", "instance", &json!({})).unwrap(),
        instance
    );
    let list = action(c, "discoverSessions", &q).unwrap().unwrap();
    let rows = array(&list["sessions"]);
    assert_eq!(rows.len(), 2, "{list}");
    assert!(!list.to_string().contains("private-route"));
    let row = rows.iter().find(|v| v["available"] == true).unwrap();
    let history = rows.iter().find(|v| v["history"] == true).unwrap();
    assert_eq!(history["available"], false);
    assert_eq!(history["title"], "Yesterday");
    assert_eq!(history["canResume"], true);
    let join = json!({"projectId":"p","spaceId":"s","items":[{"key":row["key"],"name":"Example"}]});
    fs::write(dir.join("reject"), b"1").unwrap();
    assert!(action(c, "bindSessions", &join).unwrap().is_err());
    assert!(!dir.join("lease").exists());
    assert!(array(&c.projects["p"]["agents"]).is_empty());
    assert!(!dir.join("delivered").exists());
    fs::remove_file(dir.join("reject")).unwrap();
    let result = action(c, "bindSessions", &join).unwrap().unwrap();
    let id = name(&result["ids"][0]);
    assert!(dir.join("lease").is_file());
    let start = std::time::Instant::now();
    let packet = loop {
        if let Ok(b) = fs::read(dir.join("delivered")) {
            if let Ok(v) = serde_json::from_slice::<Value>(&b) {
                break v;
            }
        }
        assert!(start.elapsed().as_secs() < 6, "plugin did not deliver");
        std::thread::sleep(std::time::Duration::from_millis(10))
    };
    let notice = &packet["params"]["notice"];
    assert_eq!(notice["handshake"], true);
    let descriptor: Value =
        serde_json::from_slice(&fs::read(name(&notice["file"])).unwrap()).unwrap();
    let token = name(&descriptor["token"]);
    let req = json!({"projectId":"p","agentId":id,"op":"check_inbox","proof":crate::agent::proof(token,"private-route"),"code":descriptor["code"],"args":{"triggeredOnly":true,"noticeId":notice["id"]}});
    assert_eq!(
        request(c, "session", &req, token).unwrap()["connected"],
        true
    );
    let snap = view(c, "p", actor(c, "p", id).unwrap());
    action(
        c,
        "stopAutomatic",
        &json!({"projectId":"p","id":id,"session":snap["automatic"]["session"]}),
    )
    .unwrap()
    .unwrap();
    assert!(request(c, "session", &req, token).is_err());
    assert!(!dir.join("lease").exists());
    c.drivers.remove(&r);
    assert_eq!(
        runtime::extension(&f.home, &r, "extension-uninstall").unwrap()["state"],
        "missing"
    );
    fs::write(&file, b"replaced").unwrap();
    assert!(c.driver("p", "quartz", "discover", &Value::Null).is_err());
    c.drivers.change(&c.db, &f.home, "quartz", None).unwrap();
    assert!(!file.exists());
    let mut stale_project = c.projects["p"].clone();
    c.drivers
        .change(&c.db, &f.home, "quartz", Some(fresh()))
        .unwrap();
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    c.drivers.hydrate(&mut stale_project);
    assert!(!operations::enabled(&stale_project, "quartz"));
    c.drivers.change(&c.db, &f.home, "quartz", None).unwrap();
    for plugin in packaged() {
        let id = name(&plugin["id"]);
        let pkg = crate::packages::source(&c.paths, id).unwrap();
        c.drivers
            .change(&c.db, &c.paths.home, id, Some(pkg))
            .unwrap();
    }
    assert!(runtime::Pool::load(&c.db).unwrap().unloaded.is_empty());
}
