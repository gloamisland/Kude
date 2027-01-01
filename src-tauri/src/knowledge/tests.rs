use super::*;

struct Fixture {
    home: PathBuf,
    p: Value,
}
impl Fixture {
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!("kude-knowledge-{}", uuid()));
        fs::create_dir(&home).unwrap();
        let p = json!({"id":"project","owner":"Me","humanId":"owner",
        "spaces":[{"id":"space","name":"Docs","refs":["退款.md","../private"]}],
        "agents":[{"id":"a","name":"Alice","spaceIds":["space"]},{"id":"b","name":"Bob","role":"billing","host":"Codex","spaceIds":["space"]}]});
        let db = crate::store::open(&home).unwrap();
        db.execute_batch(include_str!("../../../gateway/schema.sql"))
            .unwrap();
        db.execute("INSERT INTO projects VALUES('project',?)", [p.to_string()])
            .unwrap();
        Self { home, p }
    }
    fn message(
        &self,
        id: &str,
        kind: &str,
        from: &str,
        to: &str,
        body: &str,
        parent: Option<&str>,
        recipient: &str,
    ) {
        let db = crate::store::open(&self.home).unwrap();
        let msg = json!({"id":id,"kind":kind,"from":from,"to":to,"spaceId":"space","body":body,"createdAt":now(),"parentId":parent});
        db.execute(
            "INSERT INTO messages VALUES('project',?,?)",
            params![id, msg.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO deliveries VALUES('project',?,?,'delivered')",
            params![id, recipient],
        )
        .unwrap();
    }
    fn request(&self, action: &str, d: Value) -> Result<Value> {
        call(&self.home, &self.p, action, &d)
    }
    fn agent(&self, action: &str, mut d: Value) -> Result<Value> {
        d["actor"] = json!("a");
        d["spaceId"] = json!("space");
        d["roster"] = self.p["agents"].clone();
        self.request(action, d)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        PROJECTS
            .lock()
            .unwrap()
            .remove(&self.home.join("knowledge/project"));
        if self.home.parent() == Some(std::env::temp_dir().as_path())
            && self
                .home
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("kude-knowledge-")
        {
            let _ = fs::remove_dir_all(&self.home);
        }
    }
}

#[test]
fn paths_and_remotes_are_literal() {
    for s in [
        "/x",
        "a/../b",
        ".git/config",
        "b\\x",
        "file:stream",
        "nuL.txt",
        "f\u{202e}x",
        "a//b",
    ] {
        assert!(file_path(s).is_err())
    }
    for s in [
        "-options",
        "topic:refs/heads/a",
        "test..a",
        "team/proposal/fake",
        ".invalid",
    ] {
        assert!(branch_name(s).is_err())
    }
    for s in [
        "https://user:pass@host/repo",
        "ext::cmd",
        "--flag",
        "ssh://-options/path",
        "https://host/repo?token=private",
        "file:///tmp/repo",
        "user@-host:repo",
    ] {
        assert!(remote_name(s).is_err())
    }
    for s in [
        "https://host/repo",
        "ssh://git@host:2222/path",
        "git@host:org/project.git",
    ] {
        assert_eq!(remote_name(s).unwrap(), s)
    }
}

#[test]
fn library_context_uses_only_shared_titles() {
    let mut f = Fixture::new();
    let d = json!({"spaceId":"space","actor":"a","roster":f.p["agents"],"query":"退款"});
    f.p["spaces"][0]["localRefs"] = json!(true);
    f.p["spaces"][0]["teamRefs"] = json!(["政策/退款流程", "../退款"]);
    let r = library_context(&f.home, &f.p, &d).unwrap();
    assert_eq!(r["knowledge"]["total"], 1);
    assert_eq!(r["knowledge"]["files"][0]["path"], "政策/退款流程");
    assert_eq!(r["knowledge"]["source"], "library");
    assert!(!r.to_string().contains("退款.md"));
    f.p["agents"][0]["spaceIds"] = json!([]);
    assert!(library_context(&f.home, &f.p, &d).is_err());
}

#[test]
fn discovery_enforces_grants_before_paging() {
    let f = Fixture::new();
    f.message("ask", "ask", "a", "b", "billing", None, "b");
    f.message("r1", "reply", "b", "a", "first", Some("ask"), "a");
    f.message("r2", "reply", "b", "a", "latest", Some("ask"), "a");
    f.message("p", "post", "b", "*", "billing", None, "a");
    f.message(
        "private",
        "reply",
        "b",
        "*",
        "private billing",
        Some("p"),
        "other",
    );
    f.message("public", "reply", "b", "*", "public", Some("p"), "a");
    let result = f.agent("find_context", json!({"query":"BILLING"})).unwrap();
    assert_eq!(result["selection"]["id"], "b");
    assert_eq!(result["priorQuestions"][0]["latestReply"]["id"], "r2");
    assert_eq!(result["spaceUpdates"][0]["replyCount"], 1);
    assert!(!result.to_string().contains("private"));
    let update = f.agent("read_update", json!({"id":"p"})).unwrap();
    assert_eq!(update["replies"][0]["id"], "public");
    assert!(!update.to_string().contains("private"));
    let question = f.agent("read_question", json!({"id":"ask"})).unwrap();
    assert_eq!(question["answerCount"], 2);
    assert_eq!(question["latestAnswerId"], "r2");
    f.message("incoming", "ask", "b", "a", "next", None, "a");
    let db = crate::store::open(&f.home).unwrap();
    let summary = brief(&db, "project", "a", "space", array(&f.p["agents"]), true).unwrap();
    assert_eq!(summary["incoming"]["count"], 1);
    assert_eq!(summary["awaitingReply"]["count"], 0);
    assert_eq!(summary["recentPosts"][0]["replyCount"], 1);
    assert_eq!(summary["recentPosts"][0]["latestReply"]["id"], "public");
    assert!(!summary.to_string().contains("private"));
    let counts = brief(&db, "project", "a", "space", array(&f.p["agents"]), false).unwrap();
    assert_eq!(counts["incoming"]["count"], 1);
    assert!(counts.get("recentPosts").is_none());
    assert_eq!(
        f.request("questionSource", json!({"id":"ask"})).unwrap()["stamp"],
        r#"["r1","r2"]"#
    );
    assert!(f
        .agent("read_question", json!({"id":"ask","expectedVersion":"old"}))
        .is_err());
    assert!(f
        .agent("checkRecipient", json!({"to":"a","matchQuery":"billing"}))
        .is_err());
}

#[test]
fn published_snapshots_revisions_and_linked_changes() {
    let f = Fixture::new();
    let repo = f.home.join("本地 仓库");
    fs::create_dir(&repo).unwrap();
    let author = |args: &[&str]| {
        run(
            &repo,
            args,
            Options {
                identity: true,
                ..Default::default()
            },
        )
        .unwrap()
        .0
    };
    author(&["init", "-b", "main"]);
    let path = "退款.md";
    let doc = "# 退款\n[实现](./handler%20v2.ts)\n";
    fs::write(repo.join(path), doc).unwrap();
    fs::write(repo.join("handler v2.ts"), "secret").unwrap();
    author(&["add", "--", "."]);
    author(&["commit", "-m", "seed"]);
    let state = f.request("gitConfigure", json!({"remote":repo})).unwrap();
    let base = &state["head"];
    assert_eq!(state["branch"], "main");
    let mut legacy = f.p.clone();
    legacy["agents"][0]["reads"] = json!({path:base});
    assert!(migrate_reads(&f.home, &mut legacy).unwrap());
    assert_eq!(
        legacy["agents"][0]["readsBySource"][string(&state["sourceId"])][path],
        *base
    );
    assert!(!migrate_reads(&f.home, &mut legacy).unwrap());
    assert_eq!(
        f.request("gitList", json!({"query":"退款.md 实现","mode":"all"}))
            .unwrap()[0]["line"],
        2
    );
    let read = f.agent("read_file", json!({"path":path})).unwrap();
    assert_eq!(read["content"], doc);
    assert_eq!(read["sourceId"], state["sourceId"]);
    let found = f
        .agent("find_context", json!({"query":"退款 secret"}))
        .unwrap();
    assert_eq!(found["knowledge"]["total"], 2);
    assert_eq!(found["knowledge"]["files"][0]["path"], path);
    assert!(!found.to_string().contains("本地 仓库"));
    f.message("q", "ask", "a", "b", "private note", None, "b");
    f.message("one", "reply", "b", "a", "private answer", Some("q"), "a");
    let stamp = f.request("questionSource", json!({"id":"q"})).unwrap()["stamp"].clone();
    let mut draft = json!({"path":path,"base":base,"sourceId":state["sourceId"],"content":"version 1","question":{"id":"q","stamp":stamp}});
    let old = f.request("propose", draft.clone()).unwrap();
    f.message("two", "reply", "b", "a", "late", Some("q"), "a");
    let err = f
        .request(
            "approve",
            json!({"id":old["id"],"revision":old["revision"],"base":base,"reviewedAnswers":stamp}),
        )
        .unwrap_err();
    assert!(err.contains("原答复已变化"));
    let stamp = f.request("questionSource", json!({"id":"q"})).unwrap()["stamp"].clone();
    draft["question"]["stamp"] = stamp.clone();
    draft["reviseFrom"] = json!({"id":old["id"],"revision":old["revision"]});
    draft["content"] = json!("version 2");
    let replacement = f.request("propose", draft).unwrap();
    let review = f
        .request("review", json!({"id":replacement["id"]}))
        .unwrap();
    assert_eq!(review["previous"], old["id"]);
    assert!(string(&review["revisionDiff"]).contains("-version 1"));
    assert_eq!(f.request("approve",json!({"id":review["id"],"base":base,"revision":review["revision"],"reviewedAnswers":stamp})).unwrap()["status"],"pushed");
    assert_eq!(
        author(&["show", &format!("{}:{path}", string(&review["branch"]))]),
        b"version 2"
    );
    assert!(author(&["branch", "--list", string(&old["branch"])]).is_empty());
    let reads = json!({path:base});
    fs::write(repo.join("handler v2.ts"), "changed").unwrap();
    author(&["commit", "-am", "handler update"]);
    let next = f.request("gitSync", json!({})).unwrap();
    assert_ne!(state["snapshotId"], next["snapshotId"]);
    assert!(f
        .agent(
            "read_file",
            json!({"path":path,"expectedSnapshot":state["snapshotId"]})
        )
        .is_err());
    let report = f
        .request("handoff", json!({"paths":[path],"reads":reads}))
        .unwrap();
    assert_eq!(
        report["references"][0],
        json!({"path":path,"state":"review","linkedPaths":["handler v2.ts"]})
    );
    let diff = f
        .request(
            "gitDiff",
            json!({"base":base,"head":next["head"],"path":"handler v2.ts"}),
        )
        .unwrap();
    assert_eq!(diff["after"], "changed");
    let changed = f
        .request("gitChanges", json!({"base":base,"head":next["head"]}))
        .unwrap();
    assert_eq!(changed["files"][0]["path"], "handler v2.ts");
    author(&["mv", "--", "handler v2.ts", "new.ts"]);
    author(&["commit", "-m", "rename"]);
    f.request("gitSync", json!({})).unwrap();
    let refs = f
        .request("references", json!({"paths":["handler v2.ts"]}))
        .unwrap();
    assert_eq!(refs["refs"][0]["suggestedPath"], "new.ts");
    fs::write(repo.join(path), "version 2").unwrap();
    author(&["commit", "-am", "publish"]);
    f.request("gitSync", json!({})).unwrap();
    assert_eq!(
        f.request("publishedSources", json!({})).unwrap()[0]["question"],
        "q"
    );
}
