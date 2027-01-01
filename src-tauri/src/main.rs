#![windows_subsystem = "windows"]
mod activity;
mod admission;
mod agent;
mod agent_view;
mod catalog;
#[cfg(feature = "online-updates")]
mod channel;
mod documents;
mod driver_process;
mod engine;
mod enrollment;
mod extensions;
mod gateway;
mod inbound;
mod island;
mod knowledge;
mod mcp;
mod messages;
mod native;
mod notice_text;
mod offers;
mod operations;
mod outbox;
mod overview;
mod packages;
mod registry;
mod relay_http;
mod relay_socket;
mod routing;
mod service;
mod sessions;
mod store;
mod team;
mod tools;
mod tray;
mod update;
mod vault;
mod window;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    env,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
struct Paths {
    root: PathBuf,
    home: PathBuf,
    app: PathBuf,
    legacy: PathBuf,
}
// The installer records one per-user location, independent of the active
// version. Never create an empty project store when that drive is unavailable.
fn profile_dir(local: &std::path::Path, fallback: PathBuf) -> Result<PathBuf, String> {
    let file = local.join("Kude/install-location.json");
    let invalid = "无法读取 Kude 安装记录，请检查磁盘和安装位置。";
    if !file.try_exists().map_err(|_| invalid)? {
        return Ok(fallback);
    }
    let record = window::read(&file);
    let root = record["root"].as_str().ok_or(invalid)?;
    if !std::path::Path::new(root).is_absolute() {
        return Err(invalid.to_string());
    }
    if record["data"].is_null() {
        return Ok(fallback);
    }
    let dir = PathBuf::from(record["data"].as_str().ok_or(invalid)?);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("找不到 Kude 数据目录，请检查磁盘和目录权限。".to_string());
    }
    Ok(dir)
}

#[test]
fn data_is_shared_across_versions_without_redirecting_old_profiles() {
    let local = env::temp_dir().join(format!("kude-location-{}", std::process::id()));
    let fallback = local.join("original");
    let path = local.join("Kude/install-location.json");
    let root = local.join("自选路径");
    let data = root.join("data");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    assert!(window::write(&path, json!({"root":root})));
    assert_eq!(profile_dir(&local, fallback.clone()).unwrap(), fallback);
    assert!(window::write(&path, json!({"root":root,"data":data})));
    assert!(profile_dir(&local, fallback.clone()).is_err());
    std::fs::create_dir_all(&data).unwrap();
    assert_eq!(profile_dir(&local, fallback).unwrap(), data);
    std::fs::remove_dir_all(local).unwrap();
}

// Older installers could bind data outside the installation folder. Honor
// that binding only for the same installation, never for a new location.
fn installed_profile(local: &std::path::Path, root: &std::path::Path) -> Result<PathBuf, String> {
    let record = window::read(&local.join("Kude/install-location.json"));
    let original = record["root"].as_str().map(std::path::Path::new);
    let fallback = root.join("data");
    if original.is_some_and(|path| {
        path == root
            || path
                .canonicalize()
                .is_ok_and(|p| Some(p) == root.canonicalize().ok())
    }) {
        if fallback.join("workspace.sqlite").is_file()
            && !record["data"]
                .as_str()
                .is_some_and(|p| std::path::Path::new(p).is_dir())
        {
            return Ok(fallback);
        }
        return profile_dir(local, fallback);
    }
    Ok(fallback)
}

#[test]
fn legacy_data_is_only_reused_by_its_own_installation() {
    let local = env::temp_dir().join(format!("kude-nsis-{}", std::process::id()));
    let file = local.join("Kude/install-location.json");
    let original = local.join("old");
    let moved = local.join("moved");
    let other = local.join("other");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::create_dir_all(&moved).unwrap();
    assert!(window::write(&file, json!({"root":original, "data":moved})));
    assert_eq!(installed_profile(&local, &original).unwrap(), moved);
    assert_eq!(
        installed_profile(&local, &other).unwrap(),
        other.join("data")
    );
    std::fs::remove_dir(&moved).unwrap();
    assert!(installed_profile(&local, &original).is_err());
    std::fs::create_dir_all(original.join("data")).unwrap();
    std::fs::write(original.join("data/workspace.sqlite"), b"fixture").unwrap();
    assert_eq!(
        installed_profile(&local, &original).unwrap(),
        original.join("data")
    );
    std::fs::remove_dir_all(local).unwrap();
}

impl Paths {
    fn resolve() -> Result<Self, String> {
        let mut root = env::current_exe()
            .map_err(|_| "无法定位程序")?
            .parent()
            .unwrap()
            .to_path_buf();
        let data = dirs::home_dir().ok_or("无法定位用户目录")?;
        let (home, legacy) = if let Some(folder) = env::var_os("TANDEM_HOME") {
            let h = std::path::absolute(folder).map_err(|_| "数据目录错误")?;
            (h.clone(), h.join("electron"))
        } else {
            (
                if let Some(dir) = update::install_root() {
                    installed_profile(&dirs::data_local_dir().ok_or("无法定位系统目录")?, &dir)?
                } else {
                    profile_dir(
                        &dirs::data_local_dir().ok_or("无法定位系统目录")?,
                        data.join(".tandem"),
                    )?
                },
                dirs::data_dir()
                    .ok_or("无法定位系统目录")?
                    .join("tandem-agent-workspace"),
            )
        };
        std::fs::create_dir_all(&home).map_err(|_| "无法打开项目数据目录")?;
        let mut app = root.join("resources/app");
        if !app.is_dir()
            && env::var_os("WORKSPACE_DEV").is_some()
            && root.ends_with("src-tauri/target/release")
        {
            root = root
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf();
            app = root.clone();
        }
        if !app.join("dist/index.html").is_file() {
            return Err("缺少 Kude 文件，请完整解压并保留 resources 目录。".into());
        }
        Ok(Self {
            root,
            home,
            app,
            legacy,
        })
    }
}
struct Desktop {
    gateway: Arc<service::Service>,
    update: update::Update,
    origin: String,
    protocols: BTreeMap<String, String>,
    rect: Mutex<window::Rect>,
    saved: AtomicBool,
    closing: AtomicBool,
}
fn open_inbox(app: &AppHandle, category: Option<usize>) {
    window::show(app);
    window::dispatch(app, "inbox", json!(category));
}
fn exit(app: &AppHandle, code: i32) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(icon) = ui.remove_tray_by_id("workspace") {
            let _ = icon.set_visible(false);
        }
        ui.exit(code);
    });
}
fn quit(app: &AppHandle, update: bool) {
    shutdown(app, update, false);
}
fn shutdown(app: &AppHandle, update: bool, restart: bool) {
    let app = app.clone();
    if app.state::<Desktop>().closing.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let state = app.state::<Desktop>();
        window::save(&app);
        match state.gateway.stop(update) {
            Ok(()) => {
                state.update.finish(update);
                if restart {
                    app.request_restart();
                } else {
                    exit(&app, 0);
                }
            }
            Err(e) => {
                state.closing.store(false, Ordering::SeqCst);
                if update {
                    state.update.inform(&app, &e)
                } else {
                    native::error(&e)
                }
            }
        }
    });
}
#[tauri::command]
async fn desktop_action(
    window: WebviewWindow,
    action: String,
    data: Value,
) -> Result<Value, String> {
    let app = window.app_handle();
    let state = app.try_state::<Desktop>().ok_or("窗口未就绪")?;
    if window.label() != "main"
        || window
            .url()
            .map_err(|_| "窗口未就绪")?
            .origin()
            .ascii_serialization()
            != state.origin
    {
        return Err("来源不匹配".into());
    }
    match action.as_str() {
        "state" => return Ok(window::snapshot(app)),
        "minimize" => {
            let _ = window.minimize();
        }
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
        }
        "hide" => {
            window::save(app);
            window::hide(&window);
        }
        "drag" => {
            let _ = window.start_dragging();
        }
        "island" => tray::toggle(app, !island::enabled(app), true)?,
        "reset-island" => return Ok(Value::Bool(island::reset_position(app))),
        "locate-island" if data["keyboard"] == true => island::focus(app),
        "locate-island" => island::reveal(app),
        "attention" => {
            let n = data["count"].as_u64().unwrap_or(0).min(1000) as u32;
            let values = data["values"]
                .as_array()
                .into_iter()
                .flatten()
                .take(4)
                .map(|v| v.as_u64().unwrap_or_default().min(1000) as u32)
                .collect::<Vec<_>>();
            island::project(app, data["projectId"].as_str().unwrap_or_default());
            island::refresh_activity(
                app,
                data["revision"].as_u64().unwrap_or(0),
                data["activityRows"].as_u64().unwrap_or(0).min(4) as u8,
            );
            tray::attention(
                app,
                n,
                &values,
                data["signal"].as_str().unwrap_or_default(),
                data["workspace"] == true,
                data["settings"] == true,
            );
        }
        "check-exit" => {
            tray::finish_exit(
                app,
                data["nonce"].as_str().unwrap_or_default(),
                data["state"].as_str().unwrap_or_default(),
            );
        }
        "restart-gateway" | "stop-gateway" => {
            if !window.is_visible().unwrap_or(false)
                || !window.is_focused().unwrap_or(false)
                || state.closing.load(Ordering::SeqCst)
                || !state.update.detail().is_null()
            {
                return Err("请先完成当前操作，再从 Kude 主窗口重试。".into());
            }
            tray::request_exit(app, Some(action == "restart-gateway"));
        }
        "extension-check" | "extension-folder" | "extension-install" => {
            // Automated checks use a background WebView with isolated host profiles.
            // In a real profile, mutating commands require the visible, foreground Kude window.
            if !smoke()
                && (!window.is_visible().unwrap_or(false)
                    || (action != "extension-check" && !window.is_focused().unwrap_or(false)))
            {
                return Err("请在 Kude 主窗口中管理扩展。".into());
            }
            let id = data["pluginId"].as_str().ok_or("扩展标识无效")?;
            return extensions::handle(state.gateway.paths.clone(), id, &action).await;
        }
        "plugin-new" => {
            let plugin = data["pluginId"].as_str().unwrap_or("");
            if !state.protocols.contains_key(plugin)
                || !window.is_visible().unwrap_or(false)
                || !window.is_focused().unwrap_or(false)
            {
                return Ok(Value::Bool(false));
            }
            let gateway = state.gateway.clone();
            return tauri::async_runtime::spawn_blocking(move || gateway.call("openDesktop", data))
                .await
                .map_err(|_| "未能打开所选的编程工具，请确认已安装。")?;
        }
        "open-data" | "manage-installation" | "open-guide" => {
            if !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
                return Ok(Value::Bool(false));
            }
            let opened = if action == "open-guide" {
                let guide = state.gateway.paths.root.join("help/guide/index.html");
                guide.is_file() && native::open(&guide.to_string_lossy())
            } else if action == "open-data" {
                let home = &state.gateway.paths.home;
                home.is_dir() && native::open(&home.to_string_lossy())
            } else {
                update::install_root().is_some() && native::open("ms-settings:appsfeatures")
            };
            return Ok(Value::Bool(opened));
        }
        "installed-update" => {
            #[allow(unused_mut)]
            let mut result = json!({});
            result["installed"] = json!(update::install_root().is_some());
            #[cfg(feature = "online-updates")]
            channel::status(app, &mut result);
            return Ok(result);
        }
        #[cfg(feature = "online-updates")]
        "check-online" => return channel::check(app).await,
        #[cfg(feature = "online-updates")]
        "set-update-track" => {
            return channel::select_track(app, data["stable"].as_bool().ok_or("无效通道")?)
        }
        "launch-installed" => {
            if !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
                return Err("请在 Kude 中确认更新。".into());
            }
            if state.update.detail().is_null() {
                #[cfg(feature = "online-updates")]
                let expected = data["version"].as_str().unwrap_or_default().to_owned();
                #[cfg(feature = "online-updates")]
                {
                    let handle = app.clone();
                    let target = expected.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        channel::install_if_staged(&handle, &target)
                    })
                    .await
                    .map_err(|_| "无法安装更新")??;
                }
                #[cfg(not(feature = "online-updates"))]
                return Err("当前构建未启用在线更新。".into());
            } else {
                state.update.check(app);
            }
        }
        "apply-update" => state.update.check(app),
        "cancel-update" => state.update.cancel(app),
        "check-update" => {
            if state.update.valid(&data["nonce"]) {
                if data["ready"] == true {
                    quit(app, true)
                } else {
                    state.update.inform(app, "")
                }
            }
        }
        _ => return Err("未知窗口操作".into()),
    }
    Ok(Value::Null)
}
fn launch_service(
    paths: Paths,
    handle: AppHandle,
) -> Result<(Arc<service::Service>, Value), String> {
    loop {
        match service::Service::start(paths.clone(), handle.clone()) {
            Ok(result) => return Ok(result),
            Err(e) if e == service::IN_USE && !smoke() && !benchmark() => {
                if !native::retry_legacy() {
                    std::process::exit(0)
                }
            }
            Err(e) => return Err(e),
        }
    }
}
fn initialize(
    app: &mut tauri::App,
    paths: Paths,
    owner: update::Update,
) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    #[cfg(feature = "online-updates")]
    channel::configure(&handle, &paths.home)?;
    // Create the WebView in parallel with the local service. Until the pipe
    // returns the authenticated origin the hidden window can load only about:blank.
    let child_paths = paths.clone();
    let ui = handle.clone();
    let starting = std::thread::spawn(move || launch_service(child_paths, ui));
    let (rect, min, maximized) = window::layout(&handle, &paths.home);
    let allowed = Arc::new(std::sync::OnceLock::new());
    let binding = allowed.clone();
    let main = WebviewWindowBuilder::new(
        app,
        "main",
        WebviewUrl::External(tauri::Url::parse("about:blank")?),
    )
    .title("Kude")
    .visible(false)
    .decorations(false)
    .shadow(true)
    .background_color(tauri::window::Color(23, 23, 25, 255))
    .inner_size(rect.width as f64, rect.height as f64)
    .min_inner_size(min.0 as f64, min.1 as f64)
    .data_directory(paths.home.join("webview2"))
    .disable_drag_drop_handler()
    .devtools(false)
    .on_navigation(move |u| match binding.get() {
        None => u.as_str() == "about:blank",
        Some(origin) => &u.origin() == origin && u.path() == "/",
    })
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .initialization_script(include_str!("bridge.js"))
    .build()
    .map_err(|_| "主窗口未能启动。请检查 WebView2 和 Kude 数据目录。")?;
    let (gateway, ready) = starting.join().map_err(|_| "无法启动本机网关")??;
    let mut url = tauri::Url::parse(ready["url"].as_str().ok_or("网关未就绪")?)?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.origin().ascii_serialization() != ready["origin"]
    {
        return Err("仅允许本机网关".into());
    }
    if env::args().any(|a| a == "--welcome") {
        url.set_query(Some("welcome=1"))
    }
    let origin = url.origin();
    let protocols = ready["desktopPlugins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| {
            let id = v["id"].as_str()?;
            let uri = v["url"].as_str()?;
            native::registered(uri).then(|| (id.into(), uri.into()))
        })
        .collect();
    app.manage(Desktop {
        gateway,
        protocols,
        origin: origin.ascii_serialization(),
        rect: Mutex::new(rect),
        saved: AtomicBool::new(true),
        closing: AtomicBool::new(false),
        update: owner,
    });
    allowed.set(origin).map_err(|_| "网关已连接")?;
    main.navigate(url).map_err(|_| "无法连接本地界面")?;
    window::observe(&main, rect);
    if !smoke() && !benchmark() {
        tray::install(&handle)?;
    }
    if maximized {
        let _ = main.maximize();
    }
    if !smoke() {
        window::show(&handle);
    }
    let persist = env::args().any(|a| a == "--enable-island");
    if persist
        || env::args().any(|a| a == "--island")
        || window::read(&paths.home.join("island.json"))["enabled"] == true
    {
        tray::toggle(&handle, true, persist)?;
    }
    app.state::<Desktop>().update.publish(handle);
    Ok(())
}
fn benchmark() -> bool {
    env::var_os("TANDEM_HOME").is_some() && env::var("TANDEM_BENCHMARK").as_deref() == Ok("1")
}
fn run() -> Result<(), String> {
    let paths = Paths::resolve()?;
    let Some(owner) = update::acquire(&paths)? else {
        return Ok(());
    };
    tauri::webview_version()
        .map_err(|_| "无法启动界面。请先安装或修复 Microsoft Edge WebView2 运行时。")?;
    let app = tauri::Builder::default()
        .manage(island::Island::default())
        .invoke_handler(tauri::generate_handler![
            desktop_action,
            island::island_review,
            island::island_reply,
            island::island_activity,
            island::island_event
        ])
        .setup(move |app| {
            if let Err(error) = initialize(app, paths, owner) {
                native::error(&error.to_string());
                if let Some(icon) = app.remove_tray_by_id("workspace") {
                    let _ = icon.set_visible(false);
                }
                // No event loop is available to handle a failed setup. Closing
                // our pipe makes the child release its project lock.
                std::process::exit(1)
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|e| e.to_string())?;
    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested {
            api, code: None, ..
        } = event
        {
            if !app.state::<Desktop>().closing.load(Ordering::SeqCst) {
                api.prevent_exit();
                quit(app, false)
            }
        }
    });
    Ok(())
}
fn smoke() -> bool {
    env::var_os("TANDEM_HOME").is_some() && env::var("TANDEM_SMOKE").as_deref() == Ok("1")
}
fn main() {
    let mut args = env::args_os().skip(1);
    let mode = args.next();
    if mode.as_deref() == Some(std::ffi::OsStr::new("--driver-stdio")) {
        std::process::exit(crate::driver_process::run())
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--session")) {
        let Some(file) = args.next() else {
            std::process::exit(2)
        };
        let Ok(words) = args.map(|s| s.into_string()).collect::<Result<Vec<_>, _>>() else {
            std::process::exit(2)
        };
        match mcp::session::run(std::path::Path::new(&file), &words) {
            Ok(value) => println!("{value}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--mcp-stdio")) {
        let Some(path) = args.next() else {
            std::process::exit(2)
        };
        let channel = match args.next() {
            None => false,
            Some(v) if v == "--claude-channel" => true,
            _ => std::process::exit(2),
        };
        if args.next().is_some() || mcp::run(std::path::Path::new(&path), channel).is_err() {
            std::process::exit(1);
        }
        return;
    }
    if let Err(e) = run() {
        native::error(&e);
        std::process::exit(1)
    }
}
