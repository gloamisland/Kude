//! The collapsed reminder is a native button. Only expand loads a second
//! local document. Only an explicit decision request fetches one review card.
#[path = "notch_compact.rs"]
mod compact;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Mutex, thread, time::Duration};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    Graphics::{
        Dwm::{
            DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
            DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
        },
        Gdi::{
            CreateRectRgn, CreateRoundRectRgn, DeleteObject, EqualRgn, GetWindowRgn, SetWindowRgn,
        },
    },
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER,
            SWP_SHOWWINDOW, WM_DISPLAYCHANGE, WM_DPICHANGED, WM_ERASEBKGND, WM_NCDESTROY,
            WM_SETTINGCHANGE,
        },
    },
};

const LABEL: &str = "notch";
const STRIP_HEIGHT: u32 = 30;
const WIDE: u32 = 400;

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq, Eq)]
pub struct Frame {
    width: u32,
    height: u32,
    radius: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    folded: Frame,
    left: i32,
    edge: i32,
    center: i32,
    top: i32,
    width: u32,
    height: u32,
    dpi: f64,
    display_scale: f64,
}
fn pixels(n: u32, dpi: f64) -> i32 {
    (n as f64 * dpi).round() as i32
}

// Title-bar clearance belongs to the application geometry, not the
// activation state or WebView zoom. Dragged positions bypass it entirely.
fn title_clearance(
    edge: i32,
    center: i32,
    monitor_scale: f64,
    x: i32,
    y: i32,
    width: u32,
    title_scale: f64,
) -> i32 {
    // Reserve the panel envelope once, so a new digit cannot change the top offset.
    let half = pixels(WIDE, monitor_scale) / 2;
    let bar = y + pixels(36, title_scale);
    if x < center + half
        && x + width as i32 > center - half
        && y < edge + pixels(STRIP_HEIGHT, monitor_scale)
        && bar > edge
    {
        bar
    } else {
        edge
    }
}

impl Area {
    fn get(app: &AppHandle, ratio: f64) -> Option<Self> {
        let monitor = app.primary_monitor().ok()??;
        let r = monitor.work_area();
        let display_scale = monitor.scale_factor();
        // WebView2 can use a different scale from the host display. The
        // renderer's actual pixel ratio determines the canvas and hit mask.
        let dpi = if (0.5..=5.0).contains(&ratio) {
            ratio
        } else {
            display_scale
        };
        let mut center = r.position.x + (r.size.width / 2) as i32;
        let mut top = r.position.y;
        // Anchor the button and the WebView to the same physical work area.
        // Activating one of the two surfaces must never move that anchor.
        let edge = r.position.y;
        if let Some(anchor) = with(app, |s| s.anchor) {
            center = r.position.x + (r.size.width as f64 * anchor.x).round() as i32;
            top = edge + (r.size.height as f64 * anchor.y).round() as i32;
        } else if let Some(main) = app.get_webview_window("main") {
            if main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(true) {
                if let (Ok(pos), Ok(size)) = (main.inner_position(), main.inner_size()) {
                    let scale = main.scale_factor().unwrap_or(display_scale);
                    top = title_clearance(
                        edge,
                        center,
                        display_scale,
                        pos.x,
                        pos.y,
                        size.width,
                        scale,
                    );
                }
            }
        }
        Some(Self {
            folded: with(app, |s| s.indicator).frame(),
            left: r.position.x,
            edge,
            center,
            top,
            dpi,
            display_scale,
            width: ((r.size.width as f64 / dpi).floor() as u32).max(1),
            height: ((r.size.height as f64 / dpi).floor() as u32).max(1),
        })
    }
    fn origin(self, canvas: Frame) -> (i32, i32) {
        let w = pixels(canvas.width, self.dpi);
        let h = pixels(canvas.height, self.dpi);
        let max_left = self.left + (pixels(self.width, self.dpi) - w).max(0);
        let max_top = self.edge + (pixels(self.height, self.dpi) - h).max(0);
        (
            (self.center - w / 2).clamp(self.left, max_left),
            self.top.clamp(self.edge, max_top),
        )
    }
    fn target(self, expanded: bool, values: [u32; 4]) -> Frame {
        let lines = values.into_iter().filter(|v| *v != 0).count().max(1) as u32;
        let mut frame = if expanded {
            Frame {
                width: WIDE,
                height: 96 + 56 * lines,
                radius: 23,
            }
        } else {
            self.folded
        };
        frame.width = frame.width.min(self.width);
        frame.height = frame.height.min(self.height);
        frame
    }
}

// Keep one WebView surface at its maximum size. Only the visible shape
// participates in hit testing at rest. A resize can clear the swap chain.
fn viewport(area: Area, canvas: Frame, custom: bool) -> Value {
    let (left, top) = area.origin(canvas);
    json!({"floating":area.top>area.edge,"custom":custom,
        "cx":(area.center-left) as f64/area.dpi,
        "cy":(area.top-top) as f64/area.dpi,
        "canvas":canvas})
}

fn place(hwnd: HWND, area: Area, canvas: Frame, reveal: bool) {
    let w = pixels(canvas.width, area.dpi).max(1);
    let h = pixels(canvas.height, area.dpi).max(1);
    let (left, top) = area.origin(canvas);
    let flags = SWP_NOACTIVATE
        | SWP_NOOWNERZORDER
        | if reveal && !crate::smoke() {
            SWP_SHOWWINDOW
        } else {
            SWP_NOZORDER
        };
    unsafe {
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), left, top, w, h, flags);
    }
}

// The OS must not fade one surface out while our renderer is fading the other
// one in. Windows 11's default frame can also peek through around a transparent
// WebView when a region changes. Older Windows versions ignore these hints.
fn configure_surface(hwnd: HWND) {
    for (attribute, value) in [
        (DWMWA_TRANSITIONS_FORCEDISABLED, 1u32),
        (DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE),
        (DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND.0 as u32),
    ] {
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                attribute,
                std::ptr::from_ref(&value).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }
}

fn shape(hwnd: HWND, area: Area, canvas: Frame, frame: Frame) -> bool {
    let dpi = area.dpi;
    let w = pixels(frame.width.min(canvas.width), dpi).max(1);
    let h = pixels(frame.height.min(canvas.height), dpi).max(1);
    let r = pixels(frame.radius, dpi).min(w / 2).min(h);
    let (left, top) = area.origin(canvas);
    let (fx, fy) = area.origin(frame);
    let x = fx - left;
    let y = fy - top;
    unsafe {
        let arc_top = if fy > area.edge { y - 1 } else { y - r };
        let region = CreateRoundRectRgn(x - 1, arc_top, x + w + 2, y + h + 2, r * 2 + 2, r * 2 + 2);
        if !region.is_invalid() {
            // Even setting the same region causes WM_WINDOWPOSCHANGED and
            // can discard the last composited frame on some display drivers.
            let old = CreateRectRgn(0, 0, 0, 0);
            if !old.is_invalid() {
                let same = GetWindowRgn(hwnd, old).0 != 0 && EqualRgn(old, region).as_bool();
                let _ = DeleteObject(old.into());
                if same {
                    let _ = DeleteObject(region.into());
                    return true;
                }
            }
            if SetWindowRgn(hwnd, Some(region), false) != 0 {
                return true;
            }
            let _ = DeleteObject(region.into());
        }
    }
    false
}

#[derive(Default)]
pub struct Notch(Mutex<State>);
#[derive(Default)]
struct State {
    anchor: Option<Anchor>,
    project: String,
    activity_revision: Option<u64>,
    activity_rows: u8,
    active: bool,
    compact: Option<isize>,
    compact_floating: bool,
    loading: bool,
    idle: u32,
    ready: bool,
    visible: bool,
    preview: bool,
    hover_only: bool,
    keyboard: bool,
    watching: bool,
    scheduled: bool,
    count: u32,
    values: [u32; 4],
    indicator: compact::Indicator,
    generation: u32,
    scene: Option<Scene>,
}

#[cfg(test)]
pub(crate) fn recording_summary(hint: &str, count: u32, rows: u8) -> Value {
    let values = [0, 0, count, 0];
    State {
        project: "p".into(),
        activity_rows: rows,
        count,
        values,
        indicator: compact::Indicator::new(count, values, hint),
        ..Default::default()
    }.summary()
}

impl State {
    fn expanded(&self) -> bool {
        self.active
            && self.ready
            && self.visible
            && self.scene.is_some_and(|v| v.target.height > STRIP_HEIGHT)
    }

    fn summary(&self) -> Value {
        json!({"hasProject":!self.project.is_empty(),"count":self.count, "values":self.values, "activityRows":self.activity_rows,
            "scope":self.project, "compactAction":self.indicator.action,
            "compactWidth": self.indicator.frame().width, "compactLabel":self.indicator.title(), "compactTone":self.indicator.tone,
            "compactGlyph":self.indicator.glyph})
    }

    fn activity_change(&mut self, revision: u64, activity_rows: u8) -> Option<&'static str> {
        // Versions belong to a single project. A switch invalidates the old
        // version even if the next project happens to have the same number.
        let refresh = self.activity_revision != Some(revision);
        let changed = self.activity_rows != activity_rows || self.activity_revision.is_none();
        self.activity_revision = Some(revision);
        self.activity_rows = activity_rows;
        if refresh && self.expanded() {
            Some("refresh")
        } else if changed && self.ready {
            // A warm folded renderer needs only the new layout hint.
            Some("count")
        } else {
            None
        }
    }
}
#[derive(Clone, Copy)]
struct Scene {
    area: Area,
    target: Frame,
    canvas: Frame,
    current: Frame,
}

impl Scene {
    // Keep a single bounded hit region throughout each motion. An opening
    // grows the mask once, a fold shrinks it only after CSS reaches the end.
    fn motion_mask(self) -> Frame {
        Frame {
            width: self.current.width.max(self.target.width),
            height: self.current.height.max(self.target.height),
            radius: self.current.radius.max(self.target.radius),
        }
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Anchor {
    x: f64,
    y: f64,
}

// Old shortcuts and user profiles keep working after the internal rename.
pub fn launch_flags(args: impl Iterator<Item = String>) -> (bool, bool) {
    let mut reveal = false;
    for arg in args {
        match arg.as_str() {
            "--enable-notch" | "--enable-island" => return (true, true),
            "--notch" | "--island" => reveal = true,
            _ => {}
        }
    }
    (reveal, false)
}

fn preference(path: &std::path::Path, legacy: &str) -> Value {
    // A reset writes JSON null. Only a missing file warrants a fallback.
    if matches!(path.try_exists(), Ok(false)) {
        return crate::window::read(&path.with_file_name(legacy));
    }
    crate::window::read(path)
}

pub fn saved_enabled(home: &std::path::Path) -> bool {
    preference(&home.join("notch.json"), "island.json")["enabled"] == true
}

fn position_path(app: &AppHandle) -> std::path::PathBuf {
    app.state::<crate::Desktop>()
        .gateway
        .paths
        .home
        .join("notch-position.json")
}
fn restore_position(app: &AppHandle) -> Option<Anchor> {
    serde_json::from_value::<Anchor>(preference(&position_path(app), "island-position.json"))
        .ok()
        .filter(|v| (0.0..=1.).contains(&v.x) && (0.0..=1.).contains(&v.y))
}

// Do not change focus or invoke a system modal move loop. Keep pointer
// coordinates in physical pixels, and persist only on pointer release.
fn slide(app: &AppHandle, dx: i32, dy: i32, finish: bool, reset: bool) -> bool {
    let (panel, scene) = with(app, |s| (s.visible, s.scene));
    let Some(area) = Area::get(app, scene.filter(|_| panel).map_or(0., |v| v.area.dpi)) else {
        return false;
    };
    let Ok(Some(monitor)) = app.primary_monitor() else {
        return false;
    };
    let r = monitor.work_area();
    let canvas = scene.filter(|_| panel).map_or(area.folded, |v| v.canvas);
    let shown = scene.filter(|_| panel).map_or(area.folded, |v| v.target);
    let (left, top) = area.origin(shown);
    let w = pixels(shown.width, area.dpi);
    let h = pixels(shown.height, area.dpi);
    let span = r.size.width.max(1) as i32;
    let high = r.size.height.max(1) as i32;
    let mut x = (left - area.left + w / 2 + dx.clamp(-65535, 65535))
        .clamp(w / 2, (span - w + w / 2).max(w / 2));
    let mut y = (top - area.edge + dy.clamp(-65535, 65535)).clamp(0, (high - h).max(0));
    if finish {
        if (x - span / 2).abs() <= pixels(10, area.dpi) {
            x = span / 2;
        }
        if y <= pixels(10, area.dpi) {
            y = 0;
        }
    }
    let anchor = (!reset).then_some(Anchor {
        x: x as f64 / span as f64,
        y: y as f64 / high as f64,
    });
    with(app, |s| s.anchor = anchor);
    let Some(new) = Area::get(app, area.dpi) else {
        return false;
    };
    if panel {
        compact::hide(app);
        if let Some(view) = app.get_webview_window(LABEL) {
            if let Ok(hwnd) = view.hwnd() {
                with(app, |s| {
                    if let Some(v) = s.scene.as_mut() {
                        v.area = new;
                    }
                });
                place(hwnd, new, canvas, false);
                let changed = viewport(new, canvas, anchor.is_some());
                if finish || changed != viewport(area, canvas, true) {
                    shape(hwnd, new, canvas, shown);
                    emit(&view, "position", changed);
                }
            }
        }
    } else {
        compact::show(app, false);
    }
    !finish || crate::window::write(&position_path(app), json!(anchor))
}

pub fn project(app: &AppHandle, id: &str) {
    if with(app, |s| {
        if s.project == id {
            return false;
        }
        s.project = id.to_owned();
        s.activity_revision = None;
        s.activity_rows = 0;
        s.ready
    }) {
        if let Some(win) = app.get_webview_window(LABEL) {
            emit(&win, "clear", Value::Null);
        }
    }
}

pub fn refresh_activity(app: &AppHandle, revision: u64, activity_rows: u8) {
    let change = with(app, |s| {
        let kind = s.activity_change(
            revision,
            if s.project.is_empty() {
                0
            } else {
                activity_rows
            },
        )?;
        Some((kind, s.summary()))
    });
    if let Some((kind, data)) = change {
        if let Some(win) = app.get_webview_window(LABEL) {
            emit(&win, kind, data);
        }
    }
}

#[tauri::command]
pub async fn notch_activity(
    window: WebviewWindow,
    preview: Option<bool>,
    reading: Option<Value>,
    draft: Option<Value>,
) -> Result<Value, String> {
    let app = window.app_handle();
    let project = active_project(&window, false).ok_or("请展开悬浮窗")?;
    let gateway = app.state::<crate::Desktop>().gateway.clone();
    let draft_hint = with(app, |s| s.indicator.action == "draft");
    if let Some(request) = &draft {
        if !draft_hint
            || reading.is_some()
            || request["scope"] != project
            || !request["id"].as_str().is_some_and(valid_id)
        {
            return Err("草稿已变动，请重新查看".into());
        }
    }
    let query = json!({"projectId":project,"previewText":preview.unwrap_or(false),
        "draftHint":draft_hint, "reading":reading, "draft":draft});
    let data = tauri::async_runtime::spawn_blocking(move || gateway.call("notchActivity", query))
        .await
        .map_err(|_| "无法读取协作动态")??;
    if active_project(&window, false).as_deref() != Some(&project) {
        return Err("悬浮窗已收起或项目已切换".into());
    }
    Ok(data)
}

fn active_project(window: &WebviewWindow, review: bool) -> Option<String> {
    with(window.app_handle(), |s| {
        (window.label() == LABEL
            && s.expanded()
            && (!review || s.values[0] > 0)
            && !s.project.is_empty())
        .then(|| s.project.clone())
    })
}

#[tauri::command]
pub async fn notch_reply(
    window: WebviewWindow,
    scope: String,
    message_id: String,
    ticket: Option<String>,
    text: Option<String>,
) -> Result<Value, String> {
    if active_project(&window, false).as_deref() != Some(&scope)
        || !valid_id(&message_id)
        || ticket.is_some() != text.is_some()
        || ticket.as_ref().is_some_and(|v| v.len() != 36)
        || text
            .as_ref()
            .is_some_and(|v| v.encode_utf16().count() > 600)
    {
        return Err("请重新查看问题".into());
    }
    let gateway = window
        .app_handle()
        .state::<crate::Desktop>()
        .gateway
        .clone();
    let query = json!({"projectId":scope,"messageId":message_id,"ticket":ticket,"text":text});
    let data = tauri::async_runtime::spawn_blocking(move || gateway.call("notchReply", query))
        .await
        .map_err(|_| "无法核对原问题")??;
    if active_project(&window, false).as_deref() != Some(&scope) {
        return Err("项目已切换".into());
    }
    Ok(data)
}

#[tauri::command]
pub async fn notch_review(
    window: WebviewWindow,
    index: u32,
    message_id: Option<String>,
    ticket: Option<String>,
    approved: Option<bool>,
) -> Result<Value, String> {
    let app = window.app_handle();
    let project = active_project(&window, true).ok_or("请刷新待办")?;
    if ticket.is_some() != approved.is_some()
        || message_id
            .as_deref()
            .is_some_and(|id| ticket.is_some() || !valid_id(id))
        || index >= 1000
        || ticket.as_ref().is_some_and(|v| v.len() != 36)
    {
        return Err("请重新查看".into());
    }
    let gateway = app.state::<crate::Desktop>().gateway.clone();
    let query = json!({"projectId":project,"index":index,"messageId":message_id,"ticket":ticket,"approved":approved});
    let data = tauri::async_runtime::spawn_blocking(move || gateway.call("notchDecision", query))
        .await
        .map_err(|_| "未能核对待办")??;
    if !with(app, |s| s.active && s.project == project) {
        return Err("项目已切换".into());
    }
    Ok(data)
}

fn with<T>(app: &AppHandle, task: impl FnOnce(&mut State) -> T) -> T {
    let notch = app.state::<Notch>();
    let mut state = notch.0.lock().unwrap_or_else(|e| e.into_inner());
    task(&mut state)
}
pub fn enabled(app: &AppHandle) -> bool {
    with(app, |s| s.active)
}
fn emit(win: &WebviewWindow, event: &str, data: Value) {
    let _ = win.eval(format!(
        "window.dispatchEvent(new CustomEvent('notch-{event}',{{detail:{data}}}))"
    ));
}
pub fn update(app: &AppHandle, count: u32, values: &[u32], signal: &str) {
    let count = count.min(1000);
    let values = if values.len() == 4
        && values.iter().all(|v| *v <= 1000)
        && values.iter().sum::<u32>().min(1000) == count
    {
        [values[0], values[1], values[2], values[3]]
    } else {
        [0; 4]
    };
    let (refresh, notify) = with(app, |s| {
        let indicator = compact::Indicator::new(count, values, signal);
        let redraw = indicator != s.indicator;
        let changed = redraw || count != s.count || values != s.values;
        s.indicator = indicator;
        s.count = count;
        s.values = values;
        (
            redraw && s.active && !s.visible,
            (changed && s.ready).then(|| s.summary()),
        )
    });
    if refresh {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || compact::refresh(&handle, true));
    }
    if let Some(summary) = notify {
        if let Some(win) = app.get_webview_window(LABEL) {
            emit(&win, "count", summary);
        }
    }
}

pub fn reset_position(app: &AppHandle) -> bool {
    enabled(app) && slide(app, 0, 0, true, true)
}

pub fn reveal(app: &AppHandle) {
    request_panel(app, false);
}
// Only an explicit text reply or keyboard invocation takes focus.
// Hover and ordinary pointer clicks keep focus in the current program.
pub fn focus(app: &AppHandle) {
    with(app, |s| s.keyboard = s.active);
    reveal(app)
}

fn release_focus(win: &WebviewWindow, restore: bool) {
    let app = win.app_handle();
    if !with(app, |s| std::mem::take(&mut s.keyboard)) || crate::smoke() {
        return;
    }
    if restore && win.is_focused().unwrap_or(false) {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
    }
    let _ = win.set_focusable(false);
}
fn leave_compact(app: &AppHandle) {
    with(app, |s| {
        // Clicking or explicitly locating the reminder always wins over hover.
        if !s.visible && s.hover_only {
            s.preview = false;
        }
    })
}
fn request_panel(app: &AppHandle, hover: bool) {
    prepare(app, hover, false)
}
// Use the hover dwell to prepare the renderer. Only an intentional hover,
// click or keyboard invocation may reveal the expanded view.
fn prepare(app: &AppHandle, hover: bool, warm: bool) {
    let load = with(app, |s| {
        if !s.active {
            return None;
        }
        if warm && (s.ready || s.loading || s.preview) {
            return None;
        }
        if s.ready {
            if !s.visible && (!s.preview || !hover) {
                s.preview = true;
                s.hover_only = hover;
            }
            // A cancelled prewarm still needs its cleanup. A visible sheet
            // must not retire between a fresh request and the next layout.
            if s.visible {
                s.idle = s.idle.wrapping_add(1);
            }
            return Some(false);
        }
        if !warm && (!s.preview || !hover) {
            s.preview = true;
            s.hover_only = hover;
        }
        if s.loading {
            return None;
        }
        s.loading = true;
        Some(true)
    });
    match load {
        None => return,
        Some(true) => {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = build_panel(&handle) {
                    let requested = with(&handle, |s| {
                        s.loading = false;
                        std::mem::take(&mut s.preview)
                    });
                    if requested && enabled(&handle) {
                        crate::native::error(&format!("悬浮窗展开失败，请重试。{error}"))
                    }
                }
            });
            return;
        }
        _ => (),
    }
    if let Some(win) = app.get_webview_window(LABEL) {
        emit(
            &win,
            "reveal",
            json!({"keyboard":with(app,|s|s.keyboard),"hover":hover}),
        );
    }
}

// Reposition only on actual display or workspace changes. Coalesce rapid
// resize events without polling the foreground window while idle.
fn reposition(app: &AppHandle) {
    let schedule = with(app, |s| {
        if !s.active || s.scheduled {
            return false;
        }
        s.scheduled = true;
        true
    });
    if !schedule {
        return;
    }
    let handle = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(16));
        let ui = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            with(&ui, |s| s.scheduled = false);
            if with(&ui, |s| s.active && !s.visible) {
                compact::show(&ui, false);
            }
            let Some(win) = ui.get_webview_window(LABEL) else {
                return;
            };
            let Some(ratio) = with(&ui, |s| s.scene.map(|scene| scene.area.dpi)) else {
                return;
            };
            let Some(area) = Area::get(&ui, ratio) else {
                return;
            };
            let changed = with(&ui, |s| {
                let scene = s.scene.as_mut()?;
                let old = scene.area;
                if old == area {
                    return None;
                }
                scene.area = area;
                Some((old, *scene))
            });
            if let Some((old, scene)) = changed {
                // Never leave the folded fallback at the previous position.
                if with(&ui, |s| s.visible) {
                    compact::hide(&ui);
                }
                if old.display_scale != area.display_scale
                    || old.width != area.width
                    || scene.target.height > area.height
                    || scene.target.height >= old.height
                {
                    emit(&win, "reflow", Value::Null)
                } else if let Ok(hwnd) = win.hwnd() {
                    place(hwnd, area, scene.canvas, false);
                    if viewport(old, scene.canvas, false) != viewport(area, scene.canvas, false) {
                        shape(hwnd, area, scene.canvas, scene.motion_mask());
                        emit(
                            &win,
                            "position",
                            viewport(area, scene.canvas, with(&ui, |s| s.anchor.is_some())),
                        );
                    }
                }
            }
        });
    });
}

unsafe extern "system" fn monitor_events(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    // This pointer belongs to the subclass and is freed once at WM_NCDESTROY.
    if msg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(monitor_events), id);
        drop(Box::from_raw(data as *mut AppHandle));
    } else if msg == WM_ERASEBKGND {
        // Tao's background brush discards alpha. WebView2 owns every pixel.
        return LRESULT(1);
    } else if matches!(msg, WM_DISPLAYCHANGE | WM_SETTINGCHANGE | WM_DPICHANGED) {
        reposition(&*(data as *const AppHandle));
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

fn attach(app: &AppHandle, win: &WebviewWindow) {
    let handle = app.clone();
    let view = win.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(hwnd) = view.hwnd() {
            configure_surface(hwnd);
            let data = Box::into_raw(Box::new(handle));
            unsafe {
                if !SetWindowSubclass(hwnd, Some(monitor_events), 0x5753, data as usize).as_bool() {
                    drop(Box::from_raw(data));
                }
            }
        }
    });
}

fn watch(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        if !with(app, |s| std::mem::replace(&mut s.watching, true)) {
            let handle = app.clone();
            main.on_window_event(move |e| {
                if matches!(
                    e,
                    WindowEvent::Focused(_)
                        | WindowEvent::Moved(_)
                        | WindowEvent::Resized(_)
                        | WindowEvent::ScaleFactorChanged { .. }
                ) {
                    reposition(&handle)
                }
            });
        }
    }
}

pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    // All HWND creation, disposal and replacement is serialized on the UI thread.
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(set_on_ui(&handle, enabled));
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|_| "悬浮窗暂时不可用".to_string())?
}

fn set_on_ui(app: &AppHandle, enabled: bool) -> Result<(), String> {
    if !with(app, |s| {
        if enabled == s.active {
            return false;
        }
        s.active = enabled;
        s.generation = s.generation.wrapping_add(1);
        s.preview = false;
        s.hover_only = false;
        s.keyboard = false;
        s.idle = s.idle.wrapping_add(1);
        s.visible = false;
        s.ready = false;
        s.scene = None;
        true
    }) {
        return Ok(());
    }
    if !enabled {
        compact::close(app);
        if let Some(win) = app.get_webview_window(LABEL) {
            with(app, |s| s.loading = false);
            win.destroy().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let saved = restore_position(app);
    with(app, |s| s.anchor = saved);
    watch(app);
    if let Err(e) = compact::create(app) {
        with(app, |s| s.active = false);
        return Err(e);
    }
    Ok(())
}

fn build_panel(app: &AppHandle) -> Result<(), String> {
    let build = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .data_directory(
            app.state::<crate::Desktop>()
                .gateway
                .paths
                .home
                .join("webview2"),
        )
        .title("协作提醒")
        .inner_size(WIDE as f64, 320.)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focusable(false)
        .focused(false)
        .transparent(true)
        .no_redirection_bitmap(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .skip_taskbar(true)
        .always_on_top(true)
        .shadow(false)
        .visible(false)
        .devtools(false)
        .disable_drag_drop_handler()
        .zoom_hotkeys_enabled(false)
        .on_navigation(|url| {
            let local = matches!(
                (url.scheme(), url.host_str()),
                ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
            );
            local && matches!(url.path(), "/" | "/index.html")
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build();
    match build {
        Ok(win) => {
            if enabled(app) {
                attach(app, &win);
            } else {
                with(app, |s| s.loading = false);
                let _ = win.destroy();
            }
            Ok(())
        }
        Err(err) => Err(err.to_string()),
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NotchEvent {
    Ready,
    Presented,
    Focus,
    Compose,
    CopyInstruction {
        scope: String,
        text: String,
    },
    Release {
        restore: bool,
    },
    Slide {
        dx: i32,
        dy: i32,
        finish: bool,
    },
    Layout {
        height: Option<u32>,
        #[serde(default)]
        review: bool,
        #[serde(default)]
        rows: u8,
        #[serde(default)]
        answers: u8,
        start: Option<Frame>,
        expanded: bool,
        animate: bool,
        ratio: f64,
    },
    Frame {
        generation: u32,
        frame: Frame,
        done: bool,
    },
    Connect,
    #[serde(rename_all = "camelCase")]
    Offers {
        scope: String,
        action: String,
        draft_id: Option<String>,
    },
    Open {
        category: Option<usize>,
        decision: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Activity {
        project_id: String,
        actor_id: Option<String>,
        message_id: Option<String>,
        key: Option<String>,
    },
}

fn frame(win: &WebviewWindow, generation: u32, current: Frame, done: bool) {
    let app = win.app_handle();
    let task = with(app, |s| {
        if !s.ready || s.generation != generation {
            return None;
        }
        let scene = s.scene.as_mut()?;
        scene.current = if done { scene.target } else { current };
        Some(*scene)
    });
    let Some(scene) = task else { return };
    let Ok(hwnd) = win.hwnd() else { return };
    if done {
        shape(hwnd, scene.area, scene.canvas, scene.current);
    }

    if done && scene.target.height > STRIP_HEIGHT {
        // The first folded rAF can precede the DWM presentation. Retain the
        // native surface underneath until the expanded WebView covers it.
        compact::hide(app);
    }
    if done && scene.target.height <= STRIP_HEIGHT {
        idle(app, generation);
    }
}

// Rapid leave/enter transitions reuse the live panel. Return to the native
// button once the folded state has remained idle for a few seconds.
fn idle(app: &AppHandle, generation: u32) {
    let (epoch, opened) = with(app, |s| (s.idle, s.visible));
    let handle = app.clone();
    thread::spawn(move || {
        // Brief passes only prewarm. Keep recent interactions on one surface.
        thread::sleep(Duration::from_secs(if opened { 20 } else { 4 }));
        let ui = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let Some(restore) = with(&ui, |s| {
                if !s.ready || s.generation != generation || s.idle != epoch {
                    return None;
                }
                let restore = s.visible;
                s.ready = false;
                s.visible = false;
                s.scene = None;
                Some(restore)
            }) else {
                return;
            };
            if restore {
                compact::show(&ui, true);
            }
            if let Some(win) = ui.get_webview_window(LABEL) {
                let _ = win.destroy();
            }
        });
    });
}

// WebView clipboard writes normally require foreground focus. Keep the
// editor active on a pointer click. Never read or retain clipboard contents.
fn copy_instruction(hwnd: HWND, text: &str) -> bool {
    use windows::Win32::{
        Foundation::{GlobalFree, HANDLE},
        System::{
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        },
    };
    const CF_UNICODETEXT: u32 = 13;
    if text.is_empty() || text.len() > 8192 || text.contains('\0') || crate::smoke() {
        return false;
    }
    let wide: Vec<_> = text.replace('\n', "\r\n").encode_utf16().chain([0]).collect();
    // SAFETY: the locked moveable block fits all UTF-16 units including NUL.
    // Windows takes ownership only on successful SetClipboardData.
    unsafe {
        let Ok(mem) = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2) else { return false };
        let dst = GlobalLock(mem).cast::<u16>();
        if !dst.is_null() {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
            let _ = GlobalUnlock(mem);
            if OpenClipboard(Some(hwnd)).is_ok() {
                let copied = EmptyClipboard().is_ok()
                    && SetClipboardData(CF_UNICODETEXT, Some(HANDLE(mem.0))).is_ok();
                let _ = CloseClipboard();
                if copied {
                    return true;
                }
            }
        }
        let _ = GlobalFree(Some(mem));
    }
    false
}

#[tauri::command]
pub fn notch_event(window: WebviewWindow, event: NotchEvent) -> Value {
    let app = window.app_handle();
    if window.label() != LABEL || !enabled(app) {
        return Value::Null;
    }
    match event {
        NotchEvent::CopyInstruction { scope, text } => {
            let current = active_project(&window, false);
            return Value::Bool(current.as_ref() == Some(&scope)
                && window.hwnd().is_ok_and(|hwnd| copy_instruction(hwnd, &text)));
        }
        NotchEvent::Compose => {
            if !with(app, |s| s.expanded() && !s.project.is_empty()) {
                return Value::Bool(false);
            }
            with(app, |s| s.keyboard = true);
            if !crate::smoke()
                && (window.set_focusable(true).is_err() || window.set_focus().is_err())
            {
                release_focus(&window, false);
                return Value::Bool(false);
            }
            return Value::Bool(true);
        }
        NotchEvent::Focus => {
            if !with(app, |s| s.keyboard && s.ready && s.visible) {
                return Value::Bool(false);
            }
            if !crate::smoke() {
                let active = app
                    .get_webview_window("main")
                    .is_some_and(|main| main.is_focused().unwrap_or(false));
                if !active || window.set_focusable(true).is_err() || window.set_focus().is_err() {
                    release_focus(&window, false);
                    return Value::Bool(false);
                }
            }
            return Value::Bool(true);
        }
        NotchEvent::Release { restore } => release_focus(&window, restore),
        // During preloading the WebView must not take the pointer from the
        // native button. Recheck the hover after the renderer is ready.
        NotchEvent::Presented => {
            return with(
                app,
                |s| json!({"preview":s.preview,"keyboard":s.keyboard,"hover":s.hover_only}),
            );
        }
        NotchEvent::Ready => {
            return with(app, |s| {
                s.loading = false;
                s.ready = true;
                let mut summary = s.summary();
                summary["keyboard"] = json!(s.keyboard);
                summary["preview"] = json!(s.preview);
                summary
            })
        }
        NotchEvent::Slide { dx, dy, finish } => {
            return Value::Bool(slide(app, dx, dy, finish, false));
        }
        NotchEvent::Layout {
            height,
            review,
            rows,
            answers,
            start: client_start,
            expanded,
            animate,
            ratio,
        } => {
            let (Some(area), Ok(hwnd)) = (Area::get(app, ratio), window.hwnd()) else {
                return Value::Null;
            };
            let (generation, scene, changed, reveal) = with(app, |s| {
                s.generation = s.generation.wrapping_add(1);
                let values = if review {
                    [1; 4]
                } else if rows > 0 {
                    // Keep the native surface fixed. Only change the visible region.
                    std::array::from_fn(|i| u32::from(i < rows as usize))
                } else {
                    s.values
                };
                let mut target = area.target(expanded, values);
                // Each visible answer adds a second line. Bound the region by the fixed
                // surface and work area. No resizing of the native window is required.
                if expanded && !review && rows > 0 {
                    target.height = (target.height + 16 * u32::from(answers.min(rows)))
                        .min(320)
                        .min(area.height);
                }
                // The UI measures the content (including wrapped CJK). The transparent
                // native surface stays the same size from peek through inline editing.
                if expanded {
                    if let Some(height) = height {
                        target.height = height.clamp(88, 320).min(area.height);
                    }
                }
                let start = if animate {
                    client_start
                        .filter(|f| {
                            f.width > 0
                                && f.width <= WIDE
                                && f.height > 0
                                && f.height <= 320
                                && f.radius <= 23
                        })
                        .or_else(|| s.scene.map(|old| old.current))
                        .unwrap_or(target)
                } else {
                    target
                };
                let canvas = area.target(true, [1; 4]);
                let changed = s
                    .scene
                    .is_none_or(|old| old.area != area || old.canvas != canvas);
                let scene = Scene {
                    area,
                    canvas,
                    target,
                    current: start,
                };
                s.scene = Some(scene);
                let reveal = expanded && !s.visible;
                if reveal {
                    s.visible = true;
                    s.preview = false;
                    s.hover_only = false;
                }
                (s.generation, scene, changed, reveal)
            });
            if changed && !reveal {
                place(hwnd, area, scene.canvas, false);
            }
            // One canvas for the transition. CSS supplies smooth alpha edges.
            // Rebuilding a GDI region on each frame forced synchronous redraws.
            let animated = animate && scene.current != scene.target;
            shape(hwnd, area, scene.canvas, scene.motion_mask());
            if reveal {
                // This is the first intentional expansion. The folded WebView
                // has already painted. Keep the native button underneath.
                place(hwnd, area, scene.canvas, true);
                compact::check_alignment(app, area);
            }
            if animated {
                let handle = app.clone();
                thread::spawn(move || {
                    // Reclaim the transparent area even if WebView2 suspends mid-collapse.
                    thread::sleep(Duration::from_millis(950));
                    let ui = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if with(&ui, |s| {
                            s.generation == generation
                                && s.scene.is_some_and(|v| v.current != v.target)
                        }) {
                            if let Some(view) = ui.get_webview_window(LABEL) {
                                frame(&view, generation, scene.target, true)
                            }
                        }
                    });
                });
            }
            let mut model = viewport(area, scene.canvas, with(app, |s| s.anchor.is_some()));
            model["generation"] = json!(generation);
            model["target"] = json!(scene.target);
            model["animate"] = json!(animated);
            return model;
        }
        NotchEvent::Frame {
            generation,
            frame: next,
            done,
        } => {
            if (1..=WIDE).contains(&next.width)
                && (1..=320).contains(&next.height)
                && (1..=23).contains(&next.radius)
            {
                frame(&window, generation, next, done)
            }
        }
        NotchEvent::Activity {
            project_id,
            actor_id,
            message_id,
            key,
        } => {
            if active_project(&window, false).as_deref() == Some(&project_id)
                && key
                    .as_deref()
                    .is_none_or(|key| valid_activity_key(key, message_id.as_deref()))
                && [actor_id.as_deref(), message_id.as_deref()]
                    .into_iter()
                    .flatten()
                    .all(valid_id)
            {
                crate::window::show(app);
                crate::window::dispatch(
                    app,
                    "activity",
                    json!({"projectId":project_id, "origin":key.is_some(),"actorId":actor_id, "messageId":message_id, "key":key}),
                );
            }
        }
        NotchEvent::Connect => {
            if let Some(project) = active_project(&window, false) {
                crate::window::show(app);
                crate::window::dispatch(app, "connect-session", json!(project));
            }
        }
        NotchEvent::Offers {
            scope,
            action,
            draft_id,
        } => {
            if active_project(&window, false).as_deref() == Some(&scope)
                && !action.is_empty()
                && draft_id
                    .as_deref()
                    .is_none_or(|id| action == "draft" && valid_id(id))
                && with(app, |s| s.indicator.action == action)
            {
                crate::window::show(app);
                crate::window::dispatch(
                    app,
                    "offers",
                    json!({"projectId":scope, "action":action, "draftId":draft_id}),
                );
            }
        }
        NotchEvent::Open { category, decision } => {
            if with(app, |s| {
                s.ready && category.is_none_or(|i| s.values.get(i).is_some_and(|v| *v > 0))
            }) {
                if let Some(id) = decision.filter(|id| category == Some(0) && valid_id(id)) {
                    crate::window::show(app);
                    crate::window::dispatch(app, "inbox", json!({"decision":id}));
                } else if with(app, |s| s.project.is_empty()) {
                    crate::window::show(app);
                } else {
                    crate::open_inbox(app, category);
                }
            }
        }
    }
    Value::Null
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn valid_activity_key(key: &str, message: Option<&str>) -> bool {
    if let Some(seq) = key.strip_prefix("material:") {
        return message.is_none() && seq.len() <= 20 && seq.bytes().all(|b| b.is_ascii_digit()) && seq.parse::<u64>().is_ok();
    }
    if let Some(seq) = key.strip_prefix("read:") {
        return seq.len() <= 20
            && seq.bytes().all(|b| b.is_ascii_digit())
            && seq.parse::<u64>().is_ok();
    }
    let Some(id) = key.strip_prefix("message:") else {
        return false;
    };
    id.len() == 36
        && message.is_none_or(|expected| expected == id)
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_shortcuts_keep_their_persistence_mode() {
        for (flag, persist) in [
            ("--notch", false),
            ("--island", false),
            ("--enable-notch", true),
            ("--enable-island", true),
        ] {
            assert_eq!(launch_flags(std::iter::once(flag.to_owned())), (true, persist));
        }
        assert_eq!(launch_flags(std::iter::empty()), (false, false));
    }

    #[test]
    fn legacy_preferences_never_override_disable_or_reset() {
        let dir = std::env::temp_dir().join(format!("kude-notch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let old = "island-position.json";
        let pos = dir.join("notch-position.json");
        let anchor = json!({"x":0.3, "y":0.1});
        assert!(!saved_enabled(&dir));
        assert!(crate::window::write(&dir.join("island.json"), json!({"enabled":true})));
        assert!(crate::window::write(&dir.join(old), anchor.clone()));
        assert!(saved_enabled(&dir));
        assert_eq!(preference(&pos, old), anchor);
        assert!(crate::window::write(&dir.join("notch.json"), json!({"enabled":false})));
        assert!(crate::window::write(&pos, Value::Null));
        assert!(!saved_enabled(&dir));
        assert!(preference(&pos, old).is_null());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn screen() -> Area {
        Area {
            folded: compact::Indicator::default().frame(),
            left: 0,
            edge: 0,
            center: 960,
            top: 0,
            width: 1920,
            height: 1080,
            dpi: 1.,
            display_scale: 1.,
        }
    }

    #[test]
    fn changing_the_badge_keeps_the_selected_center_or_screen_edge() {
        for dpi in [1., 1.25, 1.5, 1.75, 2.] {
            let right = pixels(screen().width, dpi);
            for count in [1, 10, 100, 1000] {
                let folded = compact::Indicator::new(count, [0, 0, count, 0], "").frame();
                let width = pixels(folded.width, dpi);
                for center in [0, right / 2, right] {
                    let area = Area {
                        folded,
                        center,
                        dpi,
                        ..screen()
                    };
                    let (left, top) = area.origin(area.target(false, [0, 0, count, 0]));
                    assert_eq!(top, 0);
                    if center == 0 {
                        assert_eq!(left, 0);
                    } else if center == right {
                        assert_eq!(left + width, right);
                    } else {
                        assert_eq!(left + width / 2, center);
                    }
                }
            }
        }
    }

    #[test]
    fn anchor_is_identical_for_native_and_browser_and_does_not_depend_on_focus() {
        for scale in [1., 1.25, 1.5, 1.75, 2.] {
            for y in [-80, 0, 12, 140] {
                let top = title_clearance(0, 960, scale, 20, y, 1800, scale);
                let a = Area {
                    top,
                    display_scale: scale,
                    dpi: scale,
                    ..screen()
                };
                let canvas = a.target(true, [1; 4]);
                let (_, base) = a.origin(canvas);
                let (_, native) = a.origin(a.folded);
                let local = viewport(a, canvas, false)["cy"].as_f64().unwrap();
                assert_eq!(base + (local * scale).round() as i32, native);
                assert_eq!(native, top);
            }
        }
        assert_eq!(title_clearance(0, 960, 1.25, 0, 0, 1920, 1.25), 45);
        assert_eq!(title_clearance(0, 960, 1.25, 10, 0, 400, 1.25), 0);
    }

    #[test]
    fn activity_only_refreshes_when_expanded_and_the_revision_changed() {
        let mut state = State {
            active: true,
            ..Default::default()
        };
        assert_eq!(state.activity_change(3, 1), None);
        assert_eq!(state.summary()["activityRows"], 1);
        state.ready = true;
        state.visible = true;
        let area = screen();
        state.scene = Some(Scene {
            area,
            canvas: area.target(true, [1; 4]),
            target: area.folded,
            current: area.folded,
        });
        assert_eq!(state.activity_change(4, 1), None);
        assert_eq!(state.activity_change(5, 0), Some("count"));
        state.scene.as_mut().unwrap().target = area.target(true, [1; 4]);
        assert_eq!(state.activity_change(6, 2), Some("refresh"));
        assert_eq!(state.activity_change(6, 2), None);
        state.activity_revision = None;
        assert_eq!(state.activity_change(6, 2), Some("refresh"));
        state.visible = false;
        assert_eq!(state.activity_change(7, 2), None);
    }

    #[test]
    fn opening_and_reversing_keep_the_same_bounded_region() {
        let area = screen();
        let open = area.target(true, [1, 0, 0, 0]);
        let canvas = area.target(true, [1; 4]);
        let mask = |current, target| {
            Scene {
                area,
                target,
                canvas,
                current,
            }
            .motion_mask()
        };
        assert_ne!(open, canvas);
        assert_eq!(mask(area.folded, open), open);
        assert_eq!(mask(open, area.folded), open);
        assert_eq!(mask(area.folded, area.folded), area.folded);
        let mid = Frame {
            width: 220,
            height: 90,
            radius: 19,
        };
        assert_eq!(mask(mid, open), open);
        assert_eq!(mask(mid, area.folded), mid);
    }

    #[test]
    fn activity_keys_distinguish_message_and_attachment() {
        let uuid = "46d404db-de59-429b-a46c-5b69b3d7ca1e";
        let key = format!("message:{uuid}");
        assert!(valid_activity_key(&key, None));
        assert!(valid_activity_key(&key, Some(uuid)));
        assert!(valid_activity_key("read:42", Some(uuid)));
        assert!(!valid_activity_key(&key, Some("other")));
        for key in [
            "read:",
            "read:+1",
            "read:2/3",
            "read:18446744073709551616",
            "other:42",
            "message:abc",
            "message:46d404db-de59-429b-a46c-5b69b3d7ca1z",
            "message:46d404db_de59-429b-a46c-5b69b3d7ca1e",
        ] {
            assert!(!valid_activity_key(key, None), "{key}");
        }
    }

    #[test]
    fn activity_navigation_uses_the_current_project_and_optional_ids() {
        let event = serde_json::from_value::<NotchEvent>(json!({
            "kind":"activity", "projectId":"project1", "actorId":"agent-1"
        }))
        .unwrap();
        assert!(
            matches!(event, NotchEvent::Activity {project_id, actor_id:Some(actor), message_id:None, key:None}
            if project_id=="project1" && actor=="agent-1" && valid_id(&actor))
        );
        assert!(serde_json::from_value::<NotchEvent>(json!({"kind":"activity"})).is_err());
        assert!(!valid_id(""));
        assert!(!valid_id("../another"));
        assert!(!valid_id(&"a".repeat(101)));
    }
}
