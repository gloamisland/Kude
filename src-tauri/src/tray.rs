use crate::{island, native, open_inbox, window, Desktop};
use serde_json::json;
use std::sync::atomic::Ordering;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

pub struct Controls {
    inbox: MenuItem<tauri::Wry>,
    check: CheckMenuItem<tauri::Wry>,
}
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "show", "打开 Kude", true, None::<&str>)?;
    let inbox = MenuItem::with_id(app, "inbox", "收件箱", true, None::<&str>)?;
    let check = CheckMenuItem::with_id(
        app,
        "reminder",
        "屏幕顶部协作提醒",
        true,
        false,
        None::<&str>,
    )?;
    let help = MenuItem::with_id(app, "help", "离线使用手册", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出并停止本地网关", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &inbox, &check, &help, &separator, &quit])?;
    TrayIconBuilder::with_id("workspace")
        .icon(tauri::include_image!("../desktop/tray.png"))
        .tooltip("Kude · 项目协作")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                window::show(tray.app_handle());
            }
        })
        .on_menu_event(|app, e| match e.id().as_ref() {
            "show" => window::show(app),
            "inbox" => open_inbox(app, None),
            "reminder" => {
                let a = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = toggle(&a, !island::enabled(&a), true);
                });
            }
            "help" => {
                let path = app
                    .state::<Desktop>()
                    .gateway
                    .paths
                    .root
                    .join("help/guide/index.html");
                if !path.is_file() || !native::open(&path.to_string_lossy()) {
                    native::error("请从应用目录打开 help/guide/index.html。")
                }
            }
            "quit" => crate::quit(app, false),
            _ => {}
        })
        .build(app)?;
    app.manage(Controls { inbox, check });
    Ok(())
}
pub fn toggle(app: &AppHandle, active: bool, persist: bool) -> Result<(), String> {
    island::set_enabled(app, active)?;
    if persist {
        let state = app.state::<Desktop>();
        let saved = window::write(
            &state.gateway.paths.home.join("island.json"),
            json!({"enabled":active}),
        );
        state.saved.store(saved, Ordering::Relaxed);
    }
    if let Some(items) = app.try_state::<Controls>() {
        let _ = items.check.set_checked(active);
    }
    if persist && active {
        island::reveal(app)
    }
    window::dispatch(app, "native", window::snapshot(app));
    Ok(())
}
pub fn attention(app: &AppHandle, count: u32, values: &[u32], signal: &str) {
    let count = count.min(1000);
    island::update(app, count, values, signal);
    if let Some(tray) = app.tray_by_id("workspace") {
        let tooltip = match count {
            0 => "项目协作".into(),
            1000 => "当前项目有 999+ 项待处理".into(),
            n => format!("当前项目有 {n} 项待处理"),
        };
        let _ = tray.set_tooltip(Some(format!("Kude · {tooltip}")));
        let icon = if count == 0 {
            tauri::include_image!("../desktop/tray.png")
        } else {
            tauri::include_image!("../desktop/attention.png")
        };
        let _ = tray.set_icon(Some(icon));
        if let Some(items) = app.try_state::<Controls>() {
            let _ = items.inbox.set_text(if count > 0 {
                format!("收件箱 · {tooltip}")
            } else {
                "收件箱".into()
            });
        }
    }
}
