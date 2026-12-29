use super::*;
use regex::Regex;
use std::collections::{BTreeMap, HashSet};

const DIFF: &[&str] = &[
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-color",
];
const PAGE_SIZE: usize = 60;

pub(super) fn changed_paths(dir: &Path, base: &str, head: &str, offset: usize) -> Result<Value> {
    let mut args = DIFF.to_vec();
    args.extend(["--name-status", "-z", base, head, "--"]);
    let output = git(dir, &args)?;
    let text = String::from_utf8_lossy(&output);
    let mut fields = text.split('\0');
    let (mut total, mut skipped, mut files) = (0, 0, vec![]);
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        if file_path(path).is_err() {
            skipped += 1;
            continue;
        }
        if total >= offset && files.len() < PAGE_SIZE {
            files.push(json!({"status":status,"path":path}));
        }
        total += 1;
    }
    Ok(
        json!({"base":base,"head":head,"total":total,"skipped":skipped,"files":files,"offset":offset,"pageSize":PAGE_SIZE}),
    )
}

fn version_text(dir: &Path, version: &str, path: &str) -> Result<Option<String>> {
    files_at(dir, version, &[path])?
        .get(path)
        .map(|e| read_blob(dir, Some(e)))
        .transpose()
}
pub(super) fn diff(dir: &Path, base: &str, head: &str, path: &str) -> Result<Value> {
    file_path(path)?;
    let before = version_text(dir, base, path)?;
    let after = version_text(dir, head, path)?;
    if before.is_none() && after.is_none() {
        return Err("所选版本中找不到此文件".into());
    }
    let mut args = DIFF.to_vec();
    args.extend(["--text", base, head, "--", path]);
    let bytes = git(dir, &args)?;
    Ok(
        json!({"base":base,"head":head,"path":path,"before":before,"after":after,"diff":String::from_utf8_lossy(&bytes)}),
    )
}

pub(super) fn reapply(dir: &Path, proposal: &Value, head: &str) -> Result<Value> {
    if proposal["status"] != "stale" {
        return Err("请先同步资料，仅可重新应用基线已变的提议".into());
    }
    let path = string(&proposal["path"]);
    let base = string(&proposal["base"]);
    let patch = diff(dir, base, string(&proposal["revision"]), path)?;
    let before = patch["before"].as_str();
    let after = patch["after"].as_str().ok_or("原提议的内容不可用")?;
    let latest = version_text(dir, head, path)?;
    let mut result = json!({"path":path,"base":head,"originalBase":base,"note":proposal["note"],"latest":latest,"diff":patch["diff"],"content":after});
    let mode = match (before, latest.as_deref()) {
        (_, Some(current)) if current == after => "identical",
        (old, current) if old == current => "clean",
        (_, None) => "deleted",
        (None, Some(current)) => {
            result["content"] = json!(current);
            result["proposal"] = json!(after);
            "added"
        }
        (Some(old), Some(current)) => {
            let (content, conflicts) = proposals::merge(dir, current, old, after)?;
            result["content"] = json!(content);
            result["conflicts"] = json!(conflicts);
            if conflicts > 0 {
                "conflict"
            } else if content == current {
                "identical"
            } else {
                "merged"
            }
        }
    };
    result["mode"] = json!(mode);
    Ok(result)
}

// Resolve each path against a confirmed commit, in one bounded batch. A
// missing object and a non-blob are both represented by None.
fn previous_objects(dir: &Path, keys: &[String]) -> Result<HashMap<String, Option<String>>> {
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let input = keys.join("\n") + "\n";
    let raw = run(
        dir,
        &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        Options {
            input: Some(&input),
            ..Default::default()
        },
    )?
    .0;
    let text = String::from_utf8_lossy(&raw);
    let mut lines = text.lines();
    Ok(keys
        .iter()
        .map(|key| {
            let object = lines
                .next()
                .and_then(|s| s.strip_suffix(" blob"))
                .filter(|s| valid_sha(s))
                .map(str::to_owned);
            (key.clone(), object)
        })
        .collect())
}

fn local_target(path: &str, href: &str) -> Option<String> {
    let raw = href.split(['?', '#']).next()?;
    let mut bytes = raw.bytes();
    let mut decoded = Vec::new();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let high = (bytes.next()? as char).to_digit(16)?;
            let low = (bytes.next()? as char).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
        } else {
            decoded.push(b);
        }
    }
    let target = std::str::from_utf8(&decoded).ok()?;
    if target.is_empty()
        || target.starts_with('/')
        || target.ends_with('/')
        || target.contains([':', '\\'])
        || target.chars().any(|ch| ch <= '\x1f')
    {
        return None;
    }
    let mut parts = path.split('/').collect::<Vec<_>>();
    parts.pop();
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    let local = parts.join("/");
    file_path(&local).ok()?;
    (path != local).then_some(local)
}

// Inline, one-hop Markdown references only. Fences, code spans, images,
// links outside the repository and URLs never become filesystem requests.
fn local_links(path: &str, content: &str) -> Vec<String> {
    static MARK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^ {0,3}(\x60{3,}|~{3,})").unwrap());
    static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x60+[^\x60]*\x60+").unwrap());
    static LINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\[[^\[\]]{0,512}\]\(([^()\s]+)\)").unwrap());
    let mut fence: Option<&str> = None;
    let mut links = Vec::new();
    for line in content.lines() {
        let marker = MARK
            .captures(line)
            .and_then(|c| c.get(1))
            .map(|s| s.as_str());
        if let Some(open) = fence {
            if marker.is_some_and(|s| s.starts_with(open) && line.trim() == s) {
                fence = None;
            }
            continue;
        }
        if marker.is_some() {
            fence = marker;
            continue;
        }
        if line.starts_with("    ") || line.starts_with('\t') {
            continue;
        }
        let prose = CODE.replace_all(line, "");
        for cap in LINK.captures_iter(&prose) {
            let start = cap.get(0).unwrap().start();
            if prose[..start].ends_with(['!', '\\']) || cap[1].encode_utf16().count() > 3072 {
                continue;
            }
            if let Some(target) = local_target(path, &cap[1]) {
                if !links.contains(&target) {
                    links.push(target);
                }
                if links.len() > 32 {
                    return links;
                }
            }
        }
    }
    links
}

struct Read {
    path: String,
    base: String,
    key: String,
    identity: Option<(Value, Value)>,
}
impl Read {
    fn change(&self, head: &str) -> Value {
        let mut row = json!({"path":self.path,"base":self.base,"head":head});
        if let Some((id, name)) = &self.identity {
            row["id"] = id.clone();
            row["name"] = name.clone();
        }
        row
    }
}
#[derive(Default)]
struct Links {
    paths: Vec<String>,
    unchecked: bool,
}
fn linked_changes(dir: &Path, files: &Files, docs: &[Read]) -> Result<HashMap<String, Links>> {
    let blobs = text_blobs(dir, docs.iter().filter_map(|doc| files.get(&doc.path)))?;
    let mut parsed = HashMap::new();
    let mut candidates = HashMap::new();
    let mut keys = HashSet::new();
    let mut remaining = MAX_BATCH;
    let mut result = HashMap::<String, Links>::new();
    for doc in docs {
        if candidates.contains_key(&doc.key) {
            continue;
        }
        let entry = &files[&doc.path];
        let Some(Some(content)) = blobs.get(&entry.object) else {
            result.entry(doc.key.clone()).or_default().unchecked = true;
            continue;
        };
        if !parsed.contains_key(&doc.path) {
            if entry.size > remaining {
                result.entry(doc.key.clone()).or_default().unchecked = true;
                continue;
            }
            remaining -= entry.size;
            parsed.insert(doc.path.clone(), local_links(&doc.path, content));
        }
        let mut targets = Vec::new();
        for target in &parsed[&doc.path] {
            let lookup = format!("{}:{target}", doc.base);
            if targets.len() >= 32 || (keys.len() >= 2048 && !keys.contains(&lookup)) {
                result.entry(doc.key.clone()).or_default().unchecked = true;
                break;
            }
            keys.insert(lookup.clone());
            targets.push((target.clone(), lookup));
        }
        candidates.insert(doc.key.clone(), targets);
    }
    let keys = keys.into_iter().collect::<Vec<_>>();
    let before = previous_objects(dir, &keys)?;
    for (key, targets) in candidates {
        for (path, lookup) in targets {
            if let Some(Some(old)) = before.get(&lookup) {
                if !files
                    .get(&path)
                    .is_some_and(|e| e.regular && e.object == *old)
                {
                    result
                        .entry(key.clone())
                        .or_default()
                        .paths
                        .push(path.clone());
                }
            }
        }
    }
    Ok(result)
}

fn reference(path: &str, files: &Files) -> &'static str {
    if file_path(path).is_err() || path.contains('\u{fffd}') {
        return "invalid";
    }
    match files.get(path) {
        None => "missing",
        Some(e) if !e.regular => "unsupported",
        Some(e) if e.size > MAX_TEXT => "oversize",
        _ => "unchecked",
    }
}
fn distinct(paths: &[Value]) -> Vec<&Value> {
    let mut seen = HashSet::new();
    paths.iter().filter(|v| seen.insert(*v)).collect()
}
fn inspect_references(
    dir: &Path,
    files: &Files,
    paths: &[Value],
    previous: &[String],
) -> Result<Value> {
    let unique = distinct(paths);
    let mut refs = Vec::new();
    let mut keys = Vec::new();
    let mut checks = Vec::new();
    let mut entries = Vec::new();
    for (i, path) in unique.iter().take(256).enumerate() {
        let name = string(path);
        let state = reference(name, files);
        refs.push(json!({"path":path,"state":state}));
        if state == "unchecked" {
            entries.push(&files[name]);
        } else if state != "missing" {
            continue;
        }
        for base in previous.iter().take(if state == "missing" { 8 } else { 1 }) {
            let key = format!("{base}:{name}");
            checks.push((i, base));
            keys.push(key);
        }
    }
    let old = previous_objects(dir, &keys)?;
    let mut matched = BTreeMap::new();
    for ((i, base), key) in checks.into_iter().zip(keys) {
        if let Some(Some(object)) = old.get(&key) {
            if !files
                .get(string(unique[i]))
                .is_some_and(|e| e.object == *object)
            {
                matched.entry(i).or_insert(base);
            }
        }
    }
    // A symlink is also a blob. Inspect the historical mode and text before
    // offering a diff. Split batches to stay within Windows argument limits.
    let mut prior = BTreeMap::new();
    for base in previous {
        let group = matched
            .iter()
            .filter_map(|(i, v)| (*v == base).then_some(*i))
            .collect::<Vec<_>>();
        let mut indices = group.as_slice();
        while !indices.is_empty() {
            let mut paths = vec![];
            let mut length = 0;
            for &i in indices {
                let path = string(unique[i]);
                length += path.encode_utf16().count() + 3;
                paths.push(path);
                if length >= 12000 {
                    break;
                }
            }
            let mut old = files_at(dir, base, &paths)?;
            let (batch, rest) = indices.split_at(paths.len());
            for (&i, path) in batch.iter().zip(paths) {
                if let Some(e) = old.remove(path).filter(|e| e.regular && e.size <= MAX_TEXT) {
                    prior.insert(i, e);
                }
            }
            indices = rest;
        }
    }
    entries.extend(prior.values());
    let blobs = text_blobs(dir, entries)?;
    let mut lost = HashMap::new();
    for (i, e) in &prior {
        if matches!(blobs.get(&e.object), Some(Some(_))) {
            refs[*i]["base"] = json!(matched[i]);
            if refs[*i]["state"] == "missing" {
                lost.insert(*i, &e.object);
            }
        }
    }
    let mut candidates = HashMap::new();
    if !lost.is_empty() {
        let wanted = lost.values().copied().collect::<HashSet<_>>();
        for (path, e) in files {
            if !e.regular || e.size == 0 || !wanted.contains(&e.object) {
                continue;
            }
            candidates
                .entry(&e.object)
                .and_modify(|s| *s = None)
                .or_insert(Some(path));
        }
    }
    for (i, row) in refs.iter_mut().enumerate() {
        if row["state"] == "unchecked" {
            if let Some(data) = blobs.get(&files[string(&row["path"])].object) {
                row["state"] = json!(if data.is_some() { "present" } else { "binary" });
            }
        } else if let Some(Some(path)) = lost.get(&i).and_then(|oid| candidates.get(oid)) {
            if reference(path, files) == "unchecked" {
                row["suggestedPath"] = json!(path);
            }
        }
    }
    Ok(
        json!({"refs":refs,"truncated":unique.len()>refs.len()||refs.iter().any(|r|r["state"]=="unchecked")}),
    )
}

impl Knowledge<'_> {
    pub(super) fn references(&mut self, paths: &[Value]) -> Result<Value> {
        let previous=rows(&self.db,"SELECT head FROM sync_history WHERE source=? AND head<>? GROUP BY head ORDER BY MAX(id) DESC LIMIT 8",
            params![self.cache.source.id,self.cache.source.head])?.iter().map(|r|string(&r["head"]).to_owned()).filter(|head|valid_sha(head)).collect::<Vec<_>>();
        let files = self.files()?;
        let mut result = inspect_references(&self.dir(), &files, paths, &previous)?;
        result["head"] = json!(self.cache.source.head);
        Ok(result)
    }
    fn affected(
        &mut self,
        readers: Vec<(&Value, Option<&Value>)>,
        limit: usize,
    ) -> Result<(Vec<Value>, bool)> {
        let mut known = HashMap::new();
        let mut missing = HashSet::new();
        let mut queue = Vec::new();
        let mut changes = Vec::new();
        let mut truncated = false;
        let head = self.cache.source.head.clone();
        'outer: for (reads, reader) in readers {
            let Some(map) = reads.as_object() else {
                continue;
            };
            for (path, version) in map {
                let base = string(version);
                if base == head {
                    continue;
                }
                if queue.len() >= 2048 {
                    truncated = true;
                    break 'outer;
                }
                if !known.contains_key(base) {
                    known.insert(base, self.known(base)?);
                }
                if !known[base] {
                    continue;
                }
                file_path(path)?;
                let key = format!("{base}:{path}");
                if !self.cache.reads.contains_key(&key) {
                    missing.insert(key.clone());
                }
                queue.push(Read {
                    path: path.clone(),
                    base: base.into(),
                    key,
                    identity: reader.map(|r| (r["id"].clone(), r["name"].clone())),
                });
            }
        }
        if queue.is_empty() {
            return Ok((changes, truncated));
        }
        let files = self.files()?;
        let old = previous_objects(&self.dir(), &missing.into_iter().collect::<Vec<_>>())?;
        let mut documents = Vec::new();
        for item in queue {
            let original = old
                .get(&item.key)
                .or_else(|| self.cache.reads.get(&item.key))
                .and_then(|s| s.as_ref());
            if files
                .get(&item.path)
                .is_some_and(|e| e.regular && Some(&e.object) == original)
            {
                let path = item.path.to_ascii_lowercase();
                if path.ends_with(".md") || path.ends_with(".markdown") {
                    documents.push(item);
                }
                continue;
            }
            if changes.len() >= limit {
                truncated = true;
                break;
            }
            changes.push(item.change(&head));
        }
        for (key, value) in old {
            self.cache.remember(key, value);
        }
        if !truncated && !documents.is_empty() {
            let linked = linked_changes(&self.dir(), &files, &documents)?;
            for item in documents {
                let Some(detail) = linked.get(&item.key) else {
                    continue;
                };
                if changes.len() >= limit {
                    truncated = true;
                    break;
                }
                let mut row = item.change(&head);
                if !detail.paths.is_empty() {
                    row["linkedPaths"] = json!(detail.paths);
                }
                if detail.unchecked {
                    row["linksUnchecked"] = json!(true);
                }
                changes.push(row);
            }
        }
        Ok((changes, truncated))
    }
    pub(super) fn updates(&mut self, reads: &Value, agent: bool) -> Result<Value> {
        let (changes, truncated) = self.affected(vec![(reads, None)], 80)?;
        let mut result = json!({"head":self.cache.source.head,"lastSync":self.cache.source.last_sync,"stale":!self.cache.error.is_empty(),"changes":changes});
        if truncated {
            result["truncated"] = json!(true);
        }
        if agent {
            result["configured"] = json!(true);
            result["snapshotId"] = json!(self.cache.snapshot);
        }
        Ok(result)
    }
    pub(super) fn activity(&mut self) -> Result<Value> {
        let history=rows(&self.db,"SELECT id,base,head,at,summary FROM sync_history WHERE source=? ORDER BY id DESC LIMIT 40",[&self.cache.source.id])?;
        let readers = array(&self.project["agents"])
            .iter()
            .filter(|a| a["sample"] != true)
            .map(|a| (reads(a, &self.cache.source.id), Some(a)))
            .collect::<Vec<_>>();
        let (changes, truncated) = self.affected(readers, 200)?;
        Ok(
            json!({"history":history,"outdated":changes,"truncated":truncated,"older":self.cache.history_count>history.len()}),
        )
    }
    pub(super) fn handoff(&mut self, paths: &[Value], reads: &Value) -> Result<Value> {
        let unique = distinct(paths);
        let mut previous = json!({});
        for path in &unique {
            let path = string(path);
            if let Some(version) = reads.get(path) {
                previous[path] = version.clone();
            }
        }
        let (changes, truncated) = self.affected(vec![(&previous, None)], unique.len())?;
        let files = self.files()?;
        let checked = inspect_references(&self.dir(), &files, paths, &[])?;
        let mut references = Vec::new();
        for row in array(&checked["refs"]) {
            let path = string(&row["path"]);
            let change = changes.iter().find(|r| r["path"] == path);
            let mut item = row.clone();
            if row["state"] == "present" {
                let state = if previous.get(path).is_none() {
                    "unread"
                } else if truncated || !self.known(string(&previous[path]))? {
                    "unchecked"
                } else if let Some(c) = change {
                    if c["linksUnchecked"] == true {
                        item["linksUnchecked"] = json!(true);
                    }
                    if c["linkedPaths"].is_array() {
                        item["linkedPaths"] = c["linkedPaths"].clone();
                        "review"
                    } else if c["linksUnchecked"] == true {
                        "unchecked"
                    } else {
                        "changed"
                    }
                } else {
                    "current"
                };
                item["state"] = json!(state);
            }
            references.push(item);
        }
        Ok(json!({"changes":changes,"references":references}))
    }
}
