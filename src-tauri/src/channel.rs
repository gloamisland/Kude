//! Signed release channel for the existing side-by-side Windows installer.
//! The renderer never supplies a package URL, verification key or executable.
use crate::{update, window, VERSION};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    os::windows::process::CommandExt,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};
use tempfile::NamedTempFile;

struct Channel {
    endpoint: Url,
    preview: bool,
    stable: AtomicBool,
    lite: bool,
    checking: AtomicBool,
    staged: Mutex<Option<(Update, NamedTempFile)>>,
}
const NETWORK: &str = "无法检查更新，请稍后重试。";
const DOWNLOAD: &str = "更新下载或验证失败，请重试。";
const INSTALL: &str = "更新安装失败，当前版本仍可使用。";

fn secure(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn configure(
    app: &AppHandle,
    home: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let (Some(feed), Some(key)) = (
        option_env!("WORKSPACE_UPDATE_URL"),
        option_env!("WORKSPACE_UPDATE_PUBKEY"),
    ) else {
        return Ok(());
    };
    let Some(root) = update::install_root() else {
        return Ok(());
    };
    // Portable copies must not create shortcuts or silently become installations.
    if std::env::current_exe()?.parent() != Some(root.join(VERSION).as_path()) {
        return Ok(());
    }
    let lite = crate::runtime::is_lite(&root.join(VERSION));
    let Ok(mut endpoint) = Url::parse(feed) else {
        return Ok(());
    };
    let preview = endpoint.host_str() == Some("api.github.com");
    if lite && !preview {
        endpoint = endpoint.join("latest-lite.json")?;
    }
    if !secure(&endpoint) || key.trim().is_empty() {
        return Ok(());
    }
    // The build-specific key replaces the schema placeholder. Never register
    // a plugin using an empty key or accept one from downloaded metadata.
    app.plugin(
        tauri_plugin_updater::Builder::new()
            .pubkey(key.trim())
            .build(),
    )?;
    app.manage(Channel {
        endpoint,
        preview,
        stable: AtomicBool::new(window::read(&home.join("update-track.json"))["stable"] == true),
        lite,
        checking: AtomicBool::new(false),
        staged: Mutex::new(None),
    });
    Ok(())
}

pub fn status(app: &AppHandle, result: &mut Value) {
    if let Some(channel) = app.try_state::<Channel>() {
        result["online"] = json!(true);
        if channel.preview {
            result["track"] = json!(if channel.stable.load(Ordering::Acquire) {
                "stable"
            } else {
                "preview"
            });
        }
        if result.get("version").is_none() && result.get("error").is_none() {
            if let Some((package, _)) = channel.staged.lock().unwrap().as_ref() {
                result["version"] = json!(package.version);
            }
        }
    }
}

// Only select a tag from the list. Never follow an arbitrary asset link.
fn candidate(
    list: &Value,
    stable: bool,
    lite: bool,
    current: &str,
) -> Result<Option<(String, String)>, String> {
    let prefix = if stable { "v" } else { "preview-v" };
    let mut selected: Option<(String, String)> = None;
    let suffix = if lite { "-lite" } else { "" };
    for release in list.as_array().ok_or(NETWORK)? {
        if release["draft"] != false || release["prerelease"] != !stable {
            continue;
        }
        let Some(tag) = release["tag_name"].as_str() else {
            continue;
        };
        let Some(v) = tag.strip_prefix(prefix) else {
            continue;
        };
        if !v
            .split('.')
            .all(|p| p.parse::<u32>().is_ok_and(|n| n.to_string() == p))
            || !update::newer(v, current)
            || selected
                .as_ref()
                .is_some_and(|(_, highest)| !update::newer(v, highest))
        {
            continue;
        }
        let Some(assets) = release["assets"].as_array() else {
            continue;
        };
        let zip = format!("Kude-{v}-win-x64{suffix}.zip");
        if [format!("latest{suffix}.json"), format!("{zip}.sig"), zip]
            .iter()
            .all(|name| {
                assets
                    .iter()
                    .any(|a| a["name"].as_str() == Some(name.as_str()) && a["state"] == "uploaded")
            })
        {
            selected = Some((tag.into(), v.into()));
        }
    }
    Ok(selected)
}

async fn resolve_feed(channel: &Channel) -> Result<Option<(Url, Option<(String, Url)>)>, String> {
    let url = &channel.endpoint;
    if !channel.preview {
        return Ok(Some((url.clone(), None)));
    }
    let repo = url
        .path()
        .strip_prefix("/repos/")
        .and_then(|p| p.strip_suffix("/releases"))
        .ok_or(NETWORK)?;
    let mut index = url.clone();
    index.set_query(Some("per_page=100"));
    let list = reqwest::Client::builder()
        .user_agent(concat!("Kude/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| NETWORK)?
        .get(index)
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| NETWORK)?
        .bytes()
        .await
        .map_err(|_| NETWORK)?;
    let releases = serde_json::from_slice(&list).map_err(|_| NETWORK)?;
    let Some((tag, version)) = candidate(
        &releases,
        channel.stable.load(Ordering::Acquire),
        channel.lite,
        VERSION,
    )?
    else {
        return Ok(None);
    };
    let base = Url::parse(&format!(
        "https://github.com/{repo}/releases/download/{tag}/"
    ))
    .map_err(|_| NETWORK)?;
    let suffix = if channel.lite { "-lite" } else { "" };
    let manifest = base
        .join(&format!("latest{suffix}.json"))
        .map_err(|_| NETWORK)?;
    let archive = base
        .join(&format!("Kude-{version}-win-x64{suffix}.zip"))
        .map_err(|_| NETWORK)?;
    Ok(Some((manifest, Some((version, archive)))))
}

pub fn select_track(app: &AppHandle, stable: bool) -> Result<Value, String> {
    let channel = app.try_state::<Channel>().ok_or(NETWORK)?;
    if !channel.preview || channel.checking.swap(true, Ordering::AcqRel) {
        return Err("请等当前检查结束后再切换。".into());
    }
    let file = app
        .state::<crate::Desktop>()
        .gateway
        .paths
        .home
        .join("update-track.json");
    let saved = window::write(&file, json!({"stable":stable}));
    if saved {
        channel.stable.store(stable, Ordering::Release);
        channel.staged.lock().unwrap().take();
    }
    channel.checking.store(false, Ordering::Release);
    if !saved {
        return Err("无法保存更新通道。".into());
    }
    Ok(Value::Null)
}

#[test]
fn preview_selects_only_complete_newer_signed_editions() {
    let row = |v: &str, pre: bool| {
        json!({
            "tag_name": format!("{}{}", if pre {"preview-v"} else {"v"},v),
            "prerelease":pre, "draft":false,
            "assets": (["latest.json".to_string(),format!("Kude-{v}-win-x64.zip"),format!("Kude-{v}-win-x64.zip.sig")].map(|name| json!({"name":name,"state":"uploaded"})))
        })
    };
    let mut partial = row("1.9.2", true);
    partial["assets"][2]["state"] = json!("new");
    let mut draft = row("1.9.1", true);
    draft["draft"] = json!(true);
    let list = json!([
        row("1.2.0", false),
        row("1.1.12", true),
        row("1.1.9", true),
        row("2.0.0/other", true),
        partial,
        draft
    ]);
    assert_eq!(
        candidate(&list, false, false, "1.0.0").unwrap().unwrap().1,
        "1.1.12"
    );
    assert_eq!(
        candidate(&list, true, false, "1.0.0").unwrap().unwrap().1,
        "1.2.0"
    );
    assert!(candidate(&list, false, true, "1.0.0").unwrap().is_none());
    assert!(candidate(&list, false, false, "1.1.12").unwrap().is_none());
}

pub async fn check(app: &AppHandle) -> Result<Value, String> {
    let channel = app.try_state::<Channel>().ok_or(NETWORK)?;
    if channel.checking.swap(true, Ordering::AcqRel) {
        return Err("正在检查更新".into());
    }
    struct Reset<'a>(&'a AtomicBool);
    impl Drop for Reset<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release)
        }
    }
    let _guard = Reset(&channel.checking);
    let mut result = update::inspect();
    status(app, &mut result);
    if result["version"].is_string() || result["error"].is_string() {
        return Ok(result);
    }
    let Some((endpoint, expected)) = resolve_feed(&channel).await? else {
        return Ok(result);
    };
    let client = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|_| NETWORK)?
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| NETWORK)?;
    let Some(mut package) = client.check().await.map_err(|_| NETWORK)? else {
        return Ok(result);
    };
    if expected.is_some_and(|(v, url)| v != package.version || url != package.download_url)
        || !secure(&package.download_url)
        || !update::newer(&package.version, VERSION)
    {
        return Err(DOWNLOAD.into());
    }
    package.timeout = Some(Duration::from_secs(240));
    window::dispatch(app, "download", json!(0));
    let mut last = 0;
    let mut received = 0_u64;
    let bytes = package
        .download(
            |size, total| {
                received += size as u64;
                if let Some(total) = total.filter(|n| *n > 0) {
                    let percent = (received * 100 / total).min(99);
                    if percent >= last + 2 {
                        last = percent;
                        window::dispatch(app, "download", json!(percent));
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|_| DOWNLOAD)?;
    // Tauri verifies the signature before returning the archive. Keep it
    // private until the user requests a restart. No installer runs on check.
    let tmp = tauri::async_runtime::spawn_blocking(move || {
        let mut tmp = NamedTempFile::new()?;
        tmp.write_all(&bytes)?;
        tmp.flush()?;
        Ok::<_, std::io::Error>(tmp)
    })
    .await
    .map_err(|_| DOWNLOAD)?
    .map_err(|_| DOWNLOAD)?;
    *channel.staged.lock().unwrap() = Some((package, tmp));
    result = update::inspect();
    status(app, &mut result);
    Ok(result)
}

fn unpack_verified(
    bytes: &[u8],
    expected: &str,
    lite: bool,
) -> Result<(tempfile::TempDir, std::path::PathBuf), String> {
    let dir = tempfile::tempdir().map_err(|_| INSTALL)?;
    let archive = dir.path().join("update.zip");
    fs::write(&archive, bytes).map_err(|_| INSTALL)?;
    let system =
        std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or(INSTALL)?).join("System32");
    let ok = Command::new(system.join("tar.exe"))
        .creation_flags(0x08000000)
        .current_dir(dir.path())
        .args(["-xf", "update.zip"])
        .status()
        .is_ok_and(|s| s.success());
    let suffix = if lite { "-lite" } else { "" };
    let source = dir.path().join(format!("Kude-{expected}-win-x64{suffix}"));
    if !ok
        || ![
            "KudeSetup.exe",
            "Kude.exe",
            "resources/app/dist/index.html",
            if lite {
                "resources/runtime/system-node"
            } else {
                "resources/runtime/node.exe"
            },
            "resources/app/gateway/tauri-service.mjs",
        ]
        .iter()
        .all(|file| source.join(file).is_file())
        || window::read(&source.join("resources/app/package.json"))["version"] != expected
    {
        return Err(INSTALL.into());
    }
    Ok((dir, source))
}

pub fn install_if_staged(app: &AppHandle, expected: &str) -> Result<(), String> {
    let Some(channel) = app.try_state::<Channel>() else {
        return Ok(());
    };
    let mut slot = channel.staged.lock().unwrap();
    let Some((package, tmp)) = slot.as_ref() else {
        return Ok(());
    };
    if update::inspect()["version"].is_string() {
        return Ok(());
    }
    if package.version != expected || !update::newer(expected, VERSION) {
        return Err(INSTALL.into());
    }
    let bytes = fs::read(tmp.path()).map_err(|_| INSTALL)?;
    package.verify(&bytes).map_err(|_| DOWNLOAD)?;
    let (_dir, source) = unpack_verified(&bytes, expected, channel.lite)?;
    let installed = Command::new(source.join("KudeSetup.exe"))
        .current_dir(&source)
        .creation_flags(0x08000000)
        .arg("--update-root")
        .arg(update::install_root().ok_or(INSTALL)?)
        .status()
        .is_ok_and(|s| s.success());
    if !installed {
        return Err(INSTALL.into());
    }
    slot.take();
    Ok(())
}

#[test]
fn release_config_deserializes_before_installing_the_build_key() {
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let cfg: tauri_plugin_updater::Config =
        serde_json::from_value(config["plugins"]["updater"].clone()).unwrap();
    assert!(cfg.endpoints.is_empty());
    assert!(cfg.require_signed_version);
    assert!(!cfg.allow_downgrades && !cfg.dangerous_insecure_transport_protocol);
}

// A loopback release with a per-run CA. No additional trust in the installed app.
#[test]
#[ignore = "run with npm run verify:channel"]
fn signed_release_over_https() {
    use tauri::test::{mock_builder, mock_context, noop_assets};
    let endpoint = std::env::var("KUDE_TEST_FEED").unwrap();
    assert!(endpoint.starts_with("https://127.0.0.1:"));
    let ca = reqwest::Certificate::from_pem(
        &fs::read(std::env::var_os("KUDE_TEST_CA").unwrap()).unwrap(),
    )
    .unwrap();
    let mut context = mock_context(noop_assets());
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    context.config_mut().plugins = serde_json::from_value(config["plugins"].clone()).unwrap();
    context.package_info_mut().version = "0.0.0".parse().unwrap();
    let app = mock_builder()
        .plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(std::env::var("WORKSPACE_UPDATE_PUBKEY").unwrap())
                .build(),
        )
        .build(context)
        .unwrap();
    let client = app
        .updater_builder()
        .endpoints(vec![Url::parse(&endpoint).unwrap()])
        .unwrap()
        .no_proxy()
        .timeout(Duration::from_secs(75))
        .configure_client(move |client| client.add_root_certificate(ca.clone()))
        .build()
        .unwrap();
    tauri::async_runtime::block_on(async {
        let release = client.check().await.unwrap().expect("new version");
        assert_eq!(release.version, VERSION);
        assert!(secure(&release.download_url));
        let mut bytes = release.download(|_, _| {}, || {}).await.unwrap();
        release.verify(&bytes).unwrap();
        let (_dir, source) =
            unpack_verified(&bytes, VERSION, endpoint.ends_with("latest-lite.json")).unwrap();
        assert!(source.join("KudeSetup.exe").is_file());
        let mut fake = release.raw_json.clone();
        fake["version"] = json!("999.999.999");
        let relabeled = client.restore_update(fake).unwrap().unwrap();
        assert!(relabeled.verify(&bytes).is_err());
        bytes[0] ^= 1;
        assert!(release.verify(&bytes).is_err());
    });
}

#[test]
fn release_transport_requires_https_without_credentials() {
    for (url, allowed) in [
        ("https://example.com/latest.json", true),
        ("http://example.com", false),
        ("https://name@example.com", false),
        ("file:///tmp/a", false),
    ] {
        assert_eq!(secure(&Url::parse(url).unwrap()), allowed);
    }
}
