use super::*;
use std::io::Write;

const FIELDS: &str = "id,path,author,note,status,base,revision,branch,createdAt,updatedAt";
const REVISED: &str = "原提议已变化，请重新打开审核页";
const PROCESSED: &str = "该提议已经处理";

fn ensure_editable(files: &Files, path: &str) -> Result<()> {
    let nfc = icu_normalizer::ComposingNormalizer::new_nfc();
    let normalize = |s: &str| nfc.normalize(s).to_lowercase();
    let normalized = normalize(path);
    let prefix = format!("{normalized}/");
    for name in files.keys().filter(|n| *n != path) {
        let candidate = normalize(name);
        if candidate == normalized
            || candidate.starts_with(&prefix)
            || normalized
                .strip_prefix(&candidate)
                .is_some_and(|s| s.starts_with('/'))
        {
            return Err("路径与现有文件、目录或符号链接冲突".into());
        }
    }
    Ok(())
}

// A temporary index starts at the published base. The working tree, clean
// filters, staged changes and previous drafts are never part of this commit.
fn draft(
    dir: &Path,
    path: &str,
    content: &str,
    mode: &str,
    base: &str,
    id: &str,
) -> Result<(String, String)> {
    let index = dir.join(format!("review-{id}.index"));
    let object = sha(&run(
        dir,
        &["hash-object", "-w", "--stdin"],
        Options {
            input: Some(content),
            ..Default::default()
        },
    )?
    .0)?;
    let result = (|| {
        let indexed = |args: &[&str]| {
            run(
                dir,
                args,
                Options {
                    index: Some(&index),
                    ..Default::default()
                },
            )
        };
        indexed(&["read-tree", base])?;
        indexed(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("{mode},{object},{path}"),
        ])?;
        let tree = sha(&indexed(&["write-tree"])?.0)?;
        let changed = git(
            dir,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--name-only",
                "-z",
                base,
                &tree,
            ],
        )?;
        if changed != format!("{path}\0").as_bytes() {
            return Err("变更范围异常，请检查目标路径".into());
        }
        let revision = sha(&run(
            dir,
            &["commit-tree", &tree, "-p", base],
            Options {
                input: Some(&format!("Update {path}\n")),
                identity: true,
                ..Default::default()
            },
        )?
        .0)?;
        git(
            dir,
            &[
                "update-ref",
                &format!("refs/local-proposals/{id}"),
                &revision,
            ],
        )?;
        Ok((revision, object))
    })();
    let _ = fs::remove_file(index);
    result
}

impl Knowledge<'_> {
    pub(super) fn proposals(&self) -> Result<Value> {
        Ok(Value::Array(rows(
            &self.db,
            &format!("SELECT {FIELDS} FROM proposals WHERE source=? ORDER BY createdAt DESC"),
            [&self.cache.source.id],
        )?))
    }
    pub(super) fn find(&self, id: &str) -> Result<Value> {
        let row = rows(
            &self.db,
            &format!("SELECT {FIELDS} FROM proposals WHERE source=? AND id=?"),
            params![self.cache.source.id, id],
        )?
        .pop()
        .ok_or("未找到当前仓库的提议")?;
        if !valid_sha(string(&row["base"]))
            || !valid_sha(string(&row["revision"]))
            || uuid::Uuid::parse_str(id).is_err()
        {
            return Err(DB_ERROR.into());
        }
        file_path(string(&row["path"]))?;
        Ok(row)
    }
    fn question(&self, id: &str) -> Result<Option<Value>> {
        Ok(rows(
            &self.db,
            "SELECT question AS id,stamp FROM proposal_questions WHERE proposal=?",
            [id],
        )?
        .pop())
    }
    pub(super) fn published_sources(&mut self, id: Option<&str>) -> Result<Value> {
        let files = self.files()?;
        let mut records=rows(&self.db,"SELECT p.id,p.path,p.object,q.question FROM proposals p JOIN proposal_questions q ON q.proposal=p.id
        WHERE p.source=? AND p.status='published' AND (? IS NULL OR p.id=?) ORDER BY p.updatedAt DESC,p.id",params![self.cache.source.id,id,id])?;
        records.retain_mut(|row| {
            let valid = files
                .get(string(&row["path"]))
                .is_some_and(|e| e.regular && row["object"] == e.object);
            if let Some(obj) = row.as_object_mut() {
                obj.remove("object");
            }
            valid
        });
        Ok(Value::Array(records))
    }
    pub(super) fn propose(&mut self, d: &Value, actor: Option<&Value>) -> Result<Value> {
        let desktop = actor.is_none();
        let source = &self.cache.source;
        if desktop && d.get("sourceId").is_some_and(|id| *id != source.id) {
            return Err("仓库或发布分支已切换，请确认提议的目标仓库".into());
        }
        let path = string(&d["path"]);
        file_path(path)?;
        let content = d["content"].as_str().ok_or("请提供完整的 UTF-8 文件内容")?;
        let err = "请缩短提交人或说明";
        let (author, note) = if let Some(a) = actor {
            (string(&a["name"]), field(&d["note"], 2000, false)?)
        } else {
            (
                self.project["owner"].as_str().unwrap_or("Agent"),
                match d.get("note") {
                    None => "",
                    Some(value) => value.as_str().ok_or(err)?,
                },
            )
        };
        if note.encode_utf16().count() > 4000 || author.encode_utf16().count() > 200 {
            return Err(err.into());
        }
        text(content.as_bytes())?;
        let base = string(&d["base"]);
        if base != source.head {
            return Err(STALE.into());
        }
        let dir = self.dir();
        let files = self.files()?;
        let current = files.get(path);
        if desktop && d["createOnly"] == true && current.is_some() {
            return Err(
                "该路径已有文件。请换一个文件名，或打开已有文件后选择「提议修改」。".into(),
            );
        }
        ensure_editable(&files, path)?;
        if current.is_some() && content == read_blob(&dir, current)? {
            return Err("相对已发布文件没有变化".into());
        }
        let question = if desktop && !d["question"].is_null() {
            let q = &d["question"];
            let q = json!({"id":field(&q["id"],100,false)?,"stamp":field(&q["stamp"],256,false)?});
            self.check_question(&q, d, false)?;
            Some(q)
        } else {
            None
        };
        let reapply = d["reapplyFrom"]
            .as_str()
            .filter(|id| desktop && !id.is_empty());
        if reapply.is_some() && question.is_some() {
            return Err("请保留原提议的讨论来源".into());
        }
        let earlier = if desktop && !d["reviseFrom"].is_null() {
            let prev = &d["reviseFrom"];
            let id = string(&prev["id"]);
            let old = self.find(id)?;
            if old["status"] != "pending"
                || old["revision"] != prev["revision"]
                || old["base"] != base
                || old["path"] != path
                || d["sourceId"] != self.cache.source.id
            {
                return Err(REVISED.into());
            }
            if question.is_none()
                || self.question(id)?.as_ref().map(|q| &q["id"])
                    != question.as_ref().map(|q| &q["id"])
            {
                return Err("修订必须保留原问题".into());
            }
            let original = files_at(&dir, string(&old["revision"]), &[path])?;
            if content == read_blob(&dir, original.get(path))? {
                return Err("修订内容没有变化".into());
            }
            Some(old)
        } else {
            None
        };
        let origin = if let Some(id) = reapply {
            self.find(id)?;
            self.question(id)?
        } else {
            question.clone()
        };
        let id = uuid();
        let mode = current.map_or("100644", |e| e.mode.as_str());
        let (revision, object) = draft(&dir, path, content, mode, base, &id)?;
        let time = now();
        let save = (|| -> Result<()> {
            if let Some(q) = question {
                self.check_question(&q, d, false)?;
            }
            let tx = self
                .db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .stored()?;
            tx.execute("INSERT INTO proposals(id,source,path,author,note,status,base,revision,object,branch,createdAt,updatedAt)
            VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?)",params![id,self.cache.source.id,path,author,note,base,revision,object,format!("team/proposal/{id}"),time,time]).stored()?;
            if let Some(q) = origin {
                tx.execute(
                    "INSERT INTO proposal_questions(proposal,question,stamp) VALUES(?,?,?)",
                    params![id, string(&q["id"]), string(&q["stamp"])],
                )
                .stored()?;
            }
            if let Some(old) = earlier {
                let previous = string(&old["id"]);
                if tx.execute("UPDATE proposals SET status='superseded',updatedAt=? WHERE id=? AND revision=? AND status='pending'",params![time,previous,string(&old["revision"])]).stored()?!=1{
                    return Err(REVISED.into())
                }
                tx.execute(
                    "INSERT INTO proposal_revisions(earlier,later) VALUES(?,?)",
                    params![previous, id],
                )
                .stored()?;
            }
            tx.commit().stored()
        })();
        if let Err(err) = save {
            let _ = git(
                &dir,
                &[
                    "update-ref",
                    "-d",
                    &format!("refs/local-proposals/{id}"),
                    &revision,
                ],
            );
            return Err(err);
        }
        self.find(&id)
    }
    pub(super) fn review(&self, id: &str) -> Result<Value> {
        let mut proposal = self.find(id)?;
        let path = string(&proposal["path"]);
        let revision = string(&proposal["revision"]).to_owned();
        let base = string(&proposal["base"]);
        let dir = self.dir();
        let original = files_at(&dir, base, &[path])?;
        let new_file = !original.contains_key(path);
        let before = if new_file {
            String::new()
        } else {
            read_blob(&dir, original.get(path))?
        };
        let after = read_blob(&dir, files_at(&dir, &revision, &[path])?.get(path))?;
        let compare = |from: &str| -> Result<Value> {
            let output = git(
                &dir,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-color",
                    "--text",
                    from,
                    &revision,
                ],
            )?;
            Ok(json!(String::from_utf8_lossy(&output)))
        };
        let diff = compare(base)?;
        proposal["before"] = json!(before);
        proposal["after"] = json!(after);
        proposal["diff"] = diff;
        let lookup = |sql: &str| {
            self.db
                .query_row(sql, [id], |r| r.get::<_, String>(0))
                .optional()
                .stored()
        };
        if let Some(remote) = lookup("SELECT remote FROM proposal_targets WHERE proposal=?")? {
            proposal["fork"] = json!(remote);
        }
        if let Some(q) = self.question(id)? {
            proposal["question"] = q;
            proposal["newFile"] = json!(new_file);
            proposal["sourceId"] = json!(self.cache.source.id);
        }
        if let Some(previous) = lookup("SELECT earlier FROM proposal_revisions WHERE later=?")? {
            proposal["revisionDiff"] = compare(string(&self.find(&previous)?["revision"]))?;
            proposal["previous"] = json!(previous);
        }
        if let Some(next) = lookup("SELECT later FROM proposal_revisions WHERE earlier=?")? {
            proposal["next"] = json!(next);
        }
        Ok(proposal)
    }
    pub(super) fn approve(&mut self, id: &str, d: &Value) -> Result<Value> {
        let item = self.find(id)?;
        if d["base"] != item["base"] || d["revision"] != item["revision"] {
            return Err("审核版本不匹配，请重新查看差异".into());
        }
        if item["status"] == "stale" {
            return Err(STALE.into());
        }
        if item["status"] != "pending" {
            return Err(PROCESSED.into());
        }
        let question = self.question(id)?;
        if let Some(q) = &question {
            self.check_question(q, d, true)?;
        }
        let fork = d.get("fork");
        let remote = match fork {
            Some(v) => remote_name(string(v))?,
            None => self.cache.source.remote.clone(),
        };
        if fork.is_some() && remote == self.cache.source.remote {
            return Err("Fork 和项目仓库相同。请改用项目仓库或更换地址。".into());
        }
        let branch = format!("team/proposal/{id}");
        if item["branch"] != branch || branch == self.cache.source.branch {
            return Err("目标分支异常".into());
        }
        let dir = self.dir();
        let target = format!("refs/heads/{branch}");
        let revision = string(&item["revision"]);
        let base = string(&item["base"]);
        let existing = remote_git(
            &dir,
            &["ls-remote", "--heads", "--", &remote, &target],
            &remote,
        )?;
        if !existing.is_empty()
            && String::from_utf8_lossy(&existing).split('\t').next() != Some(revision)
        {
            return Err("同名提议分支已存在，不能覆盖".into());
        }
        self.sync()?;
        if self.cache.source.head != base {
            return Err(STALE.into());
        }
        if fork.is_some() {
            let heads = remote_git(&dir, &["ls-remote", "--heads", "--", &remote], &remote)?;
            let prefix = format!("{base}\trefs/heads/");
            if !String::from_utf8_lossy(&heads)
                .lines()
                .any(|line| line.starts_with(&prefix))
            {
                return Err("Fork 没有分支指向本次审核的基线。请核对仓库地址，先将上游分支同步到 Fork 后重试。".into());
            }
        }
        if existing.is_empty() {
            // Recheck the discussion after fetching, immediately before publishing.
            if let Some(q) = &question {
                self.check_question(q, d, true)?;
            }
            remote_git(
                &dir,
                &[
                    "push",
                    "--quiet",
                    "--recurse-submodules=no",
                    "--",
                    &remote,
                    &format!("{revision}:{target}"),
                ],
                &remote,
            )?;
        }
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .stored()?;
        if fork.is_some() {
            tx.execute(
                "INSERT INTO proposal_targets(proposal,remote) VALUES(?,?)",
                params![id, remote],
            )
            .stored()?;
        }
        tx.execute(
            "UPDATE proposals SET status='pushed',updatedAt=? WHERE id=?",
            params![now(), id],
        )
        .stored()?;
        tx.commit().stored()?;
        self.find(id)
    }
    pub(super) fn reject(&self, id: &str) -> Result<Value> {
        let item = self.find(id)?;
        if !matches!(item["status"].as_str(), Some("pending" | "stale")) {
            return Err(PROCESSED.into());
        }
        self.db
            .execute(
                "UPDATE proposals SET status='rejected',updatedAt=? WHERE id=?",
                params![now(), id],
            )
            .stored()?;
        self.find(id)
    }
}

// Only three fixed names in a fresh, private folder reach merge-file.
pub(super) fn merge(dir: &Path, latest: &str, before: &str, after: &str) -> Result<(String, i32)> {
    let name = format!("merge-{}", uuid());
    let folder = dir.join(&name);
    fs::create_dir(&folder).map_err(|_| DB_ERROR)?;
    let paths = ["current", "original", "proposal"].map(|file| format!("{name}/{file}"));
    let result = (|| {
        for (path, body) in paths.iter().zip([latest, before, after]) {
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(dir.join(path))
                .and_then(|mut file| file.write_all(body.as_bytes()))
                .map_err(|_| DB_ERROR)?;
        }
        let (bytes, count) = run(
            dir,
            &[
                "merge-file",
                "--stdout",
                "--diff3",
                "-L",
                "CURRENT",
                "-L",
                "BASE",
                "-L",
                "PROPOSAL",
                &paths[0],
                &paths[1],
                &paths[2],
            ],
            Options {
                merge: true,
                ..Default::default()
            },
        )?;
        Ok((text(&bytes)?.to_owned(), count))
    })();
    for path in paths {
        let _ = fs::remove_file(dir.join(path));
    }
    let _ = fs::remove_dir(folder);
    result
}
