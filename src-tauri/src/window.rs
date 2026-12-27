use crate::{Desktop, VERSION};
use serde_json::{json, Value};
use std::{fs, path::Path};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Monitor, WebviewWindow, WindowEvent,
};
pub fn read(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null)
}
pub fn write(path: &Path, data: Value) -> bool {
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, data.to_string())
        .and_then(|_| fs::rename(temp, path))
        .is_ok()
}
#[derive(Clone, Copy)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}
impl Rect {
    fn work(mon: &Monitor) -> Self {
        let a = mon.work_area();
        let s = mon.scale_factor();
        let p = a.position.to_logical::<i32>(s);
        let size = a.size.to_logical::<u32>(s);
        Self {
            x: p.x,
            y: p.y,
            width: size.width,
            height: size.height,
        }
    }
    fn overlap(&self, r: Self) -> i64 {
        fn axis(a: i32, b: i32, x: u32, y: u32) -> i64 {
            ((a + x as i32).min(b + y as i32) - a.max(b)).max(0) as i64
        }
        axis(self.x, r.x, self.width, r.width) * axis(self.y, r.y, self.height, r.height)
    }
}
pub fn layout(app: &AppHandle, home: &Path) -> (Rect, (u32, u32), bool) {
    let data = read(&home.join("window.json"));
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .as_ref()
        .map(Rect::work)
        .unwrap_or(Rect {
            x: 0,
            y: 0,
            width: 1360,
            height: 880,
        });
    let mut area = primary;
    let mut best = 0;
    let valid = ["x", "y", "width", "height"]
        .iter()
        .all(|&k| data[k].as_i64().is_some_and(|n| n.unsigned_abs() < 100000))
        && data["width"].as_u64().unwrap_or(0) > 0
        && data["height"].as_u64().unwrap_or(0) > 0;
    let mut rect = if valid {
        let r = Rect {
            x: data["x"].as_i64().unwrap() as i32,
            y: data["y"].as_i64().unwrap() as i32,
            width: data["width"].as_u64().unwrap() as u32,
            height: data["height"].as_u64().unwrap() as u32,
        };
        for mon in app.available_monitors().unwrap_or_default() {
            let work = Rect::work(&mon);
            let score = work.overlap(r);
            if score > best {
                best = score;
                area = work
            }
        }
        r
    } else {
        Rect {
            x: 0,
            y: 0,
            width: 1360,
            height: 880,
        }
    };
    let min = (800.min(area.width), 560.min(area.height));
    rect.width = rect.width.clamp(min.0, area.width);
    rect.height = rect.height.clamp(min.1, area.height);
    let pos = |a: i32, b: i32, space: u32| {
        if best == 0 {
            b + (space / 2) as i32
        } else {
            a.clamp(b, b + space as i32)
        }
    };
    rect.x = pos(rect.x, area.x, area.width - rect.width);
    rect.y = pos(rect.y, area.y, area.height - rect.height);
    (rect, min, data["maximized"] == true)
}
pub fn observe(win: &WebviewWindow, r: Rect) {
    let _ = win.set_size(LogicalSize::new(r.width, r.height));
    let _ = win.set_position(LogicalPosition::new(r.x, r.y));
    let w = win.clone();
    win.on_window_event(move |event| {
        let state = w.state::<Desktop>();
        match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                save(w.app_handle());
                hide(&w);
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_)
                if !w.is_maximized().unwrap_or(true) && !w.is_minimized().unwrap_or(true) =>
            {
                if let (Ok(p), Ok(size), Ok(scale)) =
                    (w.outer_position(), w.inner_size(), w.scale_factor())
                {
                    let pos = p.to_logical::<i32>(scale);
                    let sz = size.to_logical::<u32>(scale);
                    if sz.width > 0 && sz.height > 0 && pos.x > -30000 && pos.y > -30000 {
                        *state.rect.lock().unwrap() = Rect {
                            x: pos.x,
                            y: pos.y,
                            width: sz.width,
                            height: sz.height,
                        };
                    }
                }
            }
            _ => {}
        }
    });
}
pub fn save(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let state = app.state::<Desktop>();
        let r = *state.rect.lock().unwrap();
        write(
            &state.gateway.paths.home.join("window.json"),
            json!({"width":r.width,"height":r.height,"x":r.x,"y":r.y,"maximized":win.is_maximized().unwrap_or(false)}),
        );
    }
}
// Keep the renderer, drafts and revision subscription alive when the user
// closes to tray. Ask WebView2 to reduce cached resources only while hidden.
fn memory_target(win: &WebviewWindow, hidden: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;
    let _ = win.with_webview(move |webview| unsafe {
        if let Ok(core) = webview
            .controller()
            .CoreWebView2()
            .and_then(|w| w.cast::<ICoreWebView2_19>())
        {
            let level = if hidden {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = core.SetMemoryUsageTargetLevel(level);
        }
    });
}
pub fn hide(win: &WebviewWindow) {
    if win.hide().is_ok() {
        memory_target(win, true)
    }
}
pub fn show(app: &AppHandle) {
    if crate::smoke() {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        memory_target(&win, false);
        let _ = win.show();
        let _ = win.set_focus();
    }
}
pub fn dispatch(app: &AppHandle, name: &str, v: Value) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.eval(format!(
            "window.dispatchEvent(new CustomEvent('workspace:{name}',{{detail:{v}}}))"
        ));
    }
}
pub fn snapshot(app: &AppHandle) -> Value {
    let state = app.state::<Desktop>();
    let maximized = app
        .get_webview_window("main")
        .is_some_and(|win| win.is_maximized().unwrap_or(false));
    json!({"version":VERSION,"island":crate::island::enabled(app),"saved":state.saved.load(std::sync::atomic::Ordering::Relaxed),"desktopPlugins":state.protocols.keys().collect::<Vec<_>>(),"maximized":maximized,"pending":state.update.detail()})
}
