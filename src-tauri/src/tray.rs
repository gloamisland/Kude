use crate::{island, native, open_inbox, window, Desktop};
use serde_json::json;
use std::sync::{atomic::Ordering, Mutex};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
use uuid::Uuid;

pub struct Controls {
    inbox: MenuItem<tauri::Wry>,
    reminder: MenuItem<tauri::Wry>,
    settings: MenuItem<tauri::Wry>,
    pending_exit: Mutex<Option<(Uuid, Option<bool>)>>,
}
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "show", "打开 Kude", true, None::<&str>)?;
    let inbox = MenuItem::with_id(app, "inbox", "待办与跟进", false, None::<&str>)?;
    let reminder = MenuItem::with_id(app, "reminder", reminder_label(false), true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "应用设置…", false, None::<&str>)?;
    let tools = PredefinedMenuItem::separator(app)?;
    let end = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Kude", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&open, &inbox, &tools, &reminder, &settings, &end, &quit],
    )?;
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
                    if let Err(error) = toggle(&a, !island::enabled(&a), true) {
                        native::error(&error);
                    }
                });
            }
            "settings" => {
                window::show(app);
                window::dispatch(app, "settings", json!(null));
            }
            "quit" => request_exit(app, None),
            _ => {}
        })
        .build(app)?;
    app.manage(Controls {
        inbox,
        reminder,
        settings,
        pending_exit: Mutex::new(None),
    });
    Ok(())
}
fn reminder_label(enabled: bool) -> &'static str {
    if enabled {
        "隐藏悬浮窗"
    } else {
        "显示悬浮窗"
    }
}
fn inbox_label(count: u32) -> String {
    match count {
        0 => "待办与跟进".into(),
        1000.. => "待办与跟进（999+）".into(),
        n => format!("待办与跟进（{n}）"),
    }
}

// A single-use challenge links the renderer's draft verdict to a native tray click.
// A crashed or unresponsive renderer must never silently discard unsent work.
// None keeps the tray's existing force-quit prompt. Settings never force quit.
pub fn request_exit(app: &AppHandle, restart: Option<bool>) {
    let nonce = Uuid::new_v4();
    {
        let controls = app.state::<Controls>();
        let mut pending = controls
            .pending_exit
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if pending.is_some() {
            return;
        }
        *pending = Some((nonce, restart));
    }
    window::dispatch(app, "check-exit", json!(nonce.to_string()));
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(3));
        finish_exit(&app, &nonce.to_string(), "unknown");
    });
}
pub fn finish_exit(app: &AppHandle, id: &str, state: &str) {
    let Ok(id) = Uuid::parse_str(id) else {
        return;
    };
    let Some(controls) = app.try_state::<Controls>() else {
        return;
    };
    let mode = {
        let mut pending = controls
            .pending_exit
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some((expected, mode)) = *pending else {
            return;
        };
        if expected != id {
            return;
        }
        *pending = None;
        mode
    };
    if let Some(restart) = mode {
        if state == "ready" {
            crate::shutdown(app, false, restart);
        } else {
            window::dispatch(app, "gateway-blocked", json!(state));
        }
    } else if state == "ready" || native::confirm_exit(state) {
        crate::quit(app, false);
    } else {
        window::show(app);
    }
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
        let _ = items.reminder.set_text(reminder_label(active));
    }
    if persist && active {
        island::reveal(app)
    }
    window::dispatch(app, "native", window::snapshot(app));
    Ok(())
}
pub fn attention(
    app: &AppHandle,
    count: u32,
    values: &[u32],
    signal: &str,
    project: bool,
    settings: bool,
) {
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
            let _ = items.inbox.set_text(inbox_label(count));
            let _ = items.inbox.set_enabled(project);
            let _ = items.settings.set_enabled(settings);
        }
    }
}

#[test]
fn menu_actions_reflect_current_state() {
    assert_eq!(reminder_label(true), "隐藏悬浮窗");
    assert_eq!(reminder_label(false), "显示悬浮窗");
    assert_eq!(inbox_label(0), "待办与跟进");
    assert_eq!(inbox_label(3), "待办与跟进（3）");
    assert_eq!(inbox_label(1200), "待办与跟进（999+）");
}
