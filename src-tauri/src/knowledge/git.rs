//! Git operations are restricted to the per-source bare repository and pinned
//! object IDs. Never pass an agent-supplied path to a shell or a checkout.
use super::{field, Result};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs,
    io::{Read, Write},
    os::windows::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    sync::{mpsc, Arc, LazyLock},
    thread,
    time::{Duration, Instant},
};

pub(super) const MAX_TEXT: usize = 512 * 1024;
pub(super) const MAX_BATCH: usize = 6 * 1024 * 1024;
const TOO_LARGE: &str = "在线查看和编辑仅支持 512 KiB 以内的文件";
const GIT_ERROR: &str = "Git 操作失败，请检查仓库地址、分支、网络和本机 Git 配置";
const TIMEOUT: &str = "Git 操作超时，请检查连接后重试";
const INVALID_PATH: &str = "文件路径必须是仓库内的相对路径，请使用 / 分隔目录";
pub(super) fn text(buf: &[u8]) -> Result<&str> {
    if buf.len() > MAX_TEXT {
        return Err(TOO_LARGE.into());
    }
    std::str::from_utf8(buf)
        .ok()
        .filter(|s| !s.contains('\0'))
        .ok_or_else(|| "仅支持 UTF-8 文本，不能查看或替换此文件".into())
}
pub(super) fn invisible(value: &str) -> bool {
    value
        .chars()
        .any(|c| matches!(c,'\0'..='\x1f'|'\x7f'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}
pub fn file_path(value: &str) -> Result<()> {
    static RESERVED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:\.git|git~[0-9]+|aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)").unwrap()
    });
    if value.encode_utf16().count() > 1024
        || invisible(value)
        || value.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        || value
            .split('/')
            .any(|part| part.is_empty() || part.ends_with(['.', ' ']) || RESERVED.is_match(part))
    {
        return Err(INVALID_PATH.into());
    }
    Ok(())
}

pub(super) fn branch_name(value: &str) -> Result<()> {
    static BRANCH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$").unwrap());
    if value.encode_utf16().count() > 240
        || !BRANCH.is_match(value)
        || value.contains("..")
        || value.ends_with('.')
        || value.starts_with("team/proposal/")
        || value
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.') || part.ends_with(".lock"))
    {
        return Err("发布分支名不合法，请输入短分支名，例如 main".into());
    }
    Ok(())
}

pub(super) fn remote_name(input: &str) -> Result<String> {
    static SCP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9_./-]+$")
            .unwrap()
    });
    static USER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*$").unwrap());
    let remote = input.trim();
    if remote.is_empty() || input.encode_utf16().count() > 2048 || invisible(input) {
        return Err("请输入仓库地址".into());
    }
    if Path::new(remote).is_absolute() && !remote.starts_with(['\\', '/']) {
        if let Ok(path) = fs::canonicalize(remote) {
            let name = path.to_string_lossy();
            let local = name.strip_prefix(r"\\?\").unwrap_or(&name);
            if Path::new(local).is_absolute() && !local.starts_with(['\\', '/']) && path.is_dir() {
                return Ok(local.to_owned());
            }
        }
        return Err("本地仓库目录不存在或不可访问".into());
    }
    if SCP.is_match(remote) {
        return Ok(remote.into());
    }
    if (remote.starts_with("https://") || remote.starts_with("ssh://"))
        && !remote.contains(['?', '#', '\\'])
        && !remote.contains(char::is_whitespace)
    {
        if let Ok(url) = url::Url::parse(remote) {
            if url
                .host_str()
                .is_some_and(|s| !s.is_empty() && !s.starts_with('-'))
                && url.path().len() > 1
                && url.password().is_none()
                && (url.username().is_empty()
                    || (url.scheme() == "ssh" && USER.is_match(url.username())))
            {
                return Ok(remote.into());
            }
        }
    }
    Err("使用本地绝对路径、HTTPS 或 SSH 仓库地址。请通过 Git 登录，地址中不要填写凭据".into())
}

fn git_error(stderr: &[u8]) -> String {
    let m = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    let has = |terms: &[&str]| terms.iter().any(|s| m.contains(s));
    if has(&[
        "authentication failed",
        "permission denied",
        "publickey",
        "terminal prompts disabled",
        "could not read username",
        "host key verification",
        "403",
    ]) {
        "无法访问仓库，请在本机确认 Git 登录、SSH 主机信任和仓库权限"
    } else if has(&["rejected", "remote ref does not exist", "failed to push"]) {
        "远端拒绝推送，请核对分支限制和写入权限"
    } else if has(&["couldn't find remote ref", "unadvertised object"]) {
        "找不到发布分支，请先向仓库提交初始版本或指定已有分支"
    } else {
        GIT_ERROR
    }
    .into()
}

const FLAGS: &[&str] = &[
    "credential.interactive=false",
    "core.quotepath=false",
    "core.ignorecase=false",
    "core.autocrlf=false",
    "commit.gpgSign=false",
    "core.fsmonitor=false",
    "gc.auto=0",
    "fetch.fsckObjects=true",
    "fetch.recurseSubmodules=false",
    "push.followTags=false",
    "http.followRedirects=false",
    "init.templateDir=",
];

fn drain(stream: impl Read + Send + 'static) -> mpsc::Receiver<Result<Vec<u8>>> {
    const LIMIT: u64 = 32 * 1024 * 1024;
    let (send, recv) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = vec![];
        let result = match stream.take(LIMIT + 1).read_to_end(&mut bytes) {
            Ok(n) if n > LIMIT as usize => Err("返回内容过多，请缩小资料范围".into()),
            Ok(_) => Ok(bytes),
            Err(_) => Err(GIT_ERROR.into()),
        };
        let _ = send.send(result);
    });
    recv
}

#[derive(Default)]
pub(super) struct Options<'a> {
    pub remote: Option<&'a str>,
    pub input: Option<&'a str>,
    pub index: Option<&'a Path>,
    pub identity: bool,
    pub merge: bool,
    pub grep: bool,
}

pub(super) fn run(dir: &Path, args: &[&str], opts: Options<'_>) -> Result<(Vec<u8>, i32)> {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .creation_flags(0x08000000)
        .stdin(if opts.input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            cmd.env_remove(key);
        }
    }
    cmd.env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env(
            "GIT_ALLOW_PROTOCOL",
            if opts.remote.is_some_and(|s| Path::new(s).is_absolute()) {
                "file"
            } else {
                "https:ssh"
            },
        )
        .env(
            "GIT_SSH_COMMAND",
            "ssh -oBatchMode=yes -oConnectTimeout=10 -oStrictHostKeyChecking=yes",
        )
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_CEILING_DIRECTORIES", dir.parent().unwrap_or(dir));
    if opts.identity {
        for who in ["AUTHOR", "COMMITTER"] {
            cmd.env(format!("GIT_{who}_NAME"), "Kude")
                .env(format!("GIT_{who}_EMAIL"), "workspace@localhost");
        }
    }
    if let Some(index) = opts.index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    for flag in FLAGS {
        cmd.arg("-c").arg(flag);
    }
    let mut child = cmd.args(args).spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "找不到 Git，请检查安装和 PATH 设置"
        } else {
            GIT_ERROR
        }
    })?;
    let deadline = Instant::now() + Duration::from_secs(90);
    if let (Some(input), Some(mut writer)) = (opts.input, child.stdin.take()) {
        let bytes = input.as_bytes().to_vec();
        thread::spawn(move || {
            let _ = writer.write_all(&bytes);
        });
    }
    let out = drain(child.stdout.take().unwrap());
    let err = drain(child.stderr.take().unwrap());
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(4)),
            other => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(if other.is_ok() { TIMEOUT } else { GIT_ERROR }.into());
            }
        }
    };
    let receive = |rx: mpsc::Receiver<Result<Vec<u8>>>| {
        rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| TIMEOUT)?
    };
    let bytes = receive(out)?;
    let stderr = receive(err)?;
    if code == 0 || (opts.grep && code == 1) || (opts.merge && (1..=127).contains(&code)) {
        Ok((bytes, code))
    } else {
        Err(git_error(&stderr))
    }
}

pub(super) fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    Ok(run(dir, args, Options::default())?.0)
}
pub(super) fn remote_git(dir: &Path, args: &[&str], remote: &str) -> Result<Vec<u8>> {
    Ok(run(
        dir,
        args,
        Options {
            remote: Some(remote),
            ..Default::default()
        },
    )?
    .0)
}
pub(super) fn valid_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
}
pub(super) fn sha(buf: &[u8]) -> Result<String> {
    let s = String::from_utf8_lossy(buf);
    let s = s.trim();
    if !valid_sha(s) {
        return Err("无法确认 Git 对象版本".into());
    }
    Ok(s.to_owned())
}

#[derive(Clone)]
pub(super) struct Entry {
    pub mode: String,
    pub object: String,
    pub size: usize,
    pub regular: bool,
}
pub(super) type Files = BTreeMap<String, Entry>;

pub(super) fn files_at(dir: &Path, version: &str, paths: &[&str]) -> Result<Files> {
    if !valid_sha(version) {
        return Err("无法确认 Git 对象版本".into());
    }
    let mut args = if paths.is_empty() {
        vec!["ls-tree", "-rzl", "--full-tree", version]
    } else {
        vec![
            "--literal-pathspecs",
            "ls-tree",
            "-zl",
            "--full-tree",
            version,
            "--",
        ]
    };
    for path in paths {
        file_path(path)?;
        args.push(path);
    }
    let raw = git(dir, &args)?;
    let mut files = Files::new();
    for line in String::from_utf8_lossy(&raw).split('\0') {
        let Some((meta, path)) = line.split_once('\t') else {
            continue;
        };
        let mut parts = meta.split_whitespace();
        let (Some(mode), Some("blob" | "commit"), Some(object), Some(size)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if !valid_sha(object) {
            continue;
        }
        files.insert(
            path.to_owned(),
            Entry {
                mode: mode.to_owned(),
                object: object.to_owned(),
                size: size.parse().unwrap_or(0),
                regular: matches!(mode, "100644" | "100755"),
            },
        );
    }
    Ok(files)
}
pub(super) fn read_blob(dir: &Path, entry: Option<&Entry>) -> Result<String> {
    let entry = entry.ok_or("该版本中找不到文件")?;
    if !entry.regular {
        return Err("不读取符号链接或子模块".into());
    }
    if entry.size > MAX_TEXT {
        return Err(TOO_LARGE.into());
    }
    Ok(text(&git(dir, &["cat-file", "blob", &entry.object])?)?.to_owned())
}

// Keep missing (over budget) and invalid (binary) distinct for reference checks.
pub(super) fn text_blobs<'a>(
    dir: &Path,
    entries: impl IntoIterator<Item = &'a Entry>,
) -> Result<HashMap<String, Option<String>>> {
    let mut queued = Vec::new();
    let mut seen = HashSet::new();
    let mut bytes = 0;
    let mut input = String::new();
    for entry in entries {
        if !entry.regular
            || entry.size > MAX_TEXT
            || bytes + entry.size > MAX_BATCH
            || !seen.insert(&entry.object)
        {
            continue;
        }
        bytes += entry.size;
        queued.push(entry);
        input.push_str(&entry.object);
        input.push('\n');
    }
    let mut blobs = HashMap::new();
    if queued.is_empty() {
        return Ok(blobs);
    }
    let raw = run(
        dir,
        &["cat-file", "--batch"],
        Options {
            input: Some(&input),
            ..Default::default()
        },
    )?
    .0;
    let mut batch = raw.as_slice();
    for entry in queued {
        let header = format!("{} blob {}\n", entry.object, entry.size);
        let data = batch
            .strip_prefix(header.as_bytes())
            .filter(|s| s.get(entry.size) == Some(&b'\n'))
            .ok_or("无法确认 Git 文件内容，请重新同步")?;
        blobs.insert(
            entry.object.clone(),
            text(&data[..entry.size]).ok().map(str::to_owned),
        );
        batch = &data[entry.size + 1..];
    }
    Ok(blobs)
}

type Hits = Arc<HashSet<String>>;
#[derive(Default)]
pub(super) struct SearchCache(VecDeque<(String, Hits)>);
impl SearchCache {
    fn matching(&mut self, dir: &Path, version: &str, files: &Files, needle: &str) -> Result<Hits> {
        if let Some((_, paths)) = self.0.iter().find(|(key, _)| key == needle) {
            return Ok(paths.clone());
        }
        let bytes = run(
            dir,
            &[
                "grep",
                "--no-textconv",
                "--no-color",
                "--full-name",
                "-z",
                "-I",
                "-ilF",
                "-e",
                needle,
                version,
                "--",
            ],
            Options {
                grep: true,
                ..Default::default()
            },
        )?
        .0;
        let prefix = format!("{version}:");
        let paths: Hits = Arc::new(
            String::from_utf8_lossy(&bytes)
                .split('\0')
                .filter_map(|s| s.strip_prefix(&prefix))
                .filter(|s| files.contains_key(*s))
                .map(str::to_owned)
                .collect(),
        );
        if paths.len() <= 12000 {
            while self.0.len() >= 24
                || self.0.iter().map(|(_, v)| v.len()).sum::<usize>() + paths.len() > 24000
            {
                self.0.pop_front();
            }
            self.0.push_back((needle.to_owned(), paths.clone()));
        }
        Ok(paths)
    }

    pub(super) fn search(
        &mut self,
        dir: &Path,
        version: &str,
        files: &Files,
        d: &Value,
        agent: bool,
    ) -> Result<Value> {
        let err = "搜索词过长或含特殊控制字符";
        let query = if d["query"].is_null() {
            ""
        } else if agent {
            field(&d["query"], 256, true)?
        } else {
            d["query"].as_str().ok_or(err)?
        };
        if query.encode_utf16().count() > 256 || invisible(query) {
            return Err(err.into());
        }
        let phrase = query.trim().to_lowercase();
        let mut words = Vec::new();
        match d.get("mode") {
            None => {
                if !phrase.is_empty() {
                    words.push(phrase.as_str())
                }
            }
            Some(v) if v == "exact" => {
                if !phrase.is_empty() {
                    words.push(phrase.as_str())
                }
            }
            Some(v) if v == "all" => {
                for word in phrase.split_whitespace() {
                    if !words.contains(&word) {
                        words.push(word);
                    }
                    if words.len() > 6 {
                        return Err("一次最多搜索 6 个关键词".into());
                    }
                }
            }
            _ => return Err("请选择全部关键词或完整短语".into()),
        }
        let by_word: Vec<Hits> = words
            .iter()
            .map(|word| self.matching(dir, version, files, word))
            .collect::<Result<_>>()?;
        let mut results = Vec::new();
        let mut snippets = Vec::new();
        let mut total = 0;
        for (path, entry) in files {
            if !entry.regular || path.contains('\u{fffd}') || file_path(path).is_err() {
                continue;
            }
            let lower = path.to_lowercase();
            if !words
                .iter()
                .zip(&by_word)
                .all(|(word, hits)| lower.contains(*word) || hits.contains(path))
            {
                continue;
            }
            if (agent || d["excerpts"] != false)
                && entry.size <= MAX_TEXT
                && snippets.len() < 80
                && total + entry.size <= MAX_BATCH
                && by_word.iter().any(|hits| hits.contains(path))
            {
                snippets.push((results.len(), entry));
                total += entry.size;
            }
            results.push(json!({"path":path,"size":entry.size}));
            if agent && results.len() >= 60 {
                break;
            }
        }
        let blobs = text_blobs(dir, snippets.iter().map(|(_, entry)| *entry))?;
        for (index, entry) in snippets {
            let Some(Some(content)) = blobs.get(&entry.object) else {
                continue;
            };
            let lower = content.to_lowercase();
            if let Some(pos) = words.iter().filter_map(|word| lower.find(word)).min() {
                let i = lower[..pos].encode_utf16().count();
                let units: Vec<u16> = content.encode_utf16().collect();
                if i >= units.len() {
                    continue;
                }
                results[index]["line"] = json!(1 + units[..i].iter().filter(|c| **c == 10).count());
                let preview = String::from_utf16_lossy(
                    &units[i.saturating_sub(50)
                        ..units.len().min(i + query.encode_utf16().count() + 100)],
                );
                results[index]["excerpt"] =
                    json!(preview.split_whitespace().collect::<Vec<_>>().join(" "));
            }
        }
        Ok(Value::Array(results))
    }
}
