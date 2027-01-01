//! A single standard button hosts the collapsed state. It has a real accessible
//! name and click action, but no second browser document, event loop or poller.
use super::{place, shape, with, Area, Frame, STRIP_HEIGHT};
use std::{cell::Cell, mem::size_of, time::Instant};
use tauri::AppHandle;
use windows::{
    core::{w, HSTRING},
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM},
        Graphics::Gdi::*,
        UI::{
            Input::KeyboardAndMouse::{
                ReleaseCapture, SetCapture, TrackMouseEvent, TME_HOVER, TME_LEAVE, TME_QUERY,
                TRACKMOUSEEVENT,
            },
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
};

const HOVER: u32 = 0x02a1; // WM_MOUSEHOVER
const LEAVE: u32 = 0x02a3; // WM_MOUSELEAVE
const COUNT: u32 = WM_APP + 21;
const PREPARE: usize = 0x5754;
const ANIMATE: usize = 0x5753;
const ROLL: f32 = 0.25;
struct Button {
    app: AppHandle,
    roll: Cell<Option<(Instant, f32)>>,
    indicator: Cell<Indicator>,
    hover: Cell<bool>,
    drag: Cell<Option<(i32, i32, bool)>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Indicator {
    pub(super) action: &'static str,
    pub(super) tone: &'static str,
    label: &'static str,
    number: u32,
}
// Includes the two 7 DIP reverse curves at the display edge.
const INSET: u32 = 23;
const GAP: u32 = 10;
const LEADING_AND_GAPS: u32 = 16 + GAP * 2;
const BADGE_HEIGHT: f32 = 15.;

unsafe fn counter_font(scale: f32) -> HFONT {
    CreateFontW(
        -(10.5 * scale).round() as i32,
        0,
        0,
        0,
        600,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        ANTIALIASED_QUALITY,
        0,
        w!("Segoe UI"),
    )
}

unsafe fn label_font(scale: f32) -> HFONT {
    CreateFontW(
        -(12. * scale).round() as i32,
        0,
        0,
        0,
        500,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        ANTIALIASED_QUALITY,
        0,
        w!("Microsoft YaHei UI"),
    )
}
impl Default for Indicator {
    fn default() -> Self {
        Self::new(0, [0; 4], "")
    }
}
impl Indicator {
    // Never forward arbitrary strings to the always-visible window.
    pub(super) fn new(count: u32, values: [u32; 4], hint: &str) -> Self {
        let (kind, amount) = hint.split_once(':').unwrap_or((hint, ""));
        let n = amount.parse::<u32>().unwrap_or_default();
        let action = match (kind, n) {
            ("review", 1..=20) => "review",
            ("lookup", 1..=20) => "lookup",
            ("handoff", 1..=100) => "handoff",
            ("draft", 1..=100) => "draft",
            ("offers", 1..=100) => "offers",
            ("hold", 1..=1000) => "hold",
            ("empty", _) if count == 0 => "connect",
            _ => "",
        };
        if count > 0 {
            let label = match values {
                [1..=1000, 0, 0, 0] => "待决策",
                [0, 1..=1000, 0, 0] => "待审阅",
                [0, 0, 1..=1000, 0] => "等你回复",
                [0, 0, 0, 1..=1000] => "待审核",
                _ => "待处理",
            };
            return Self {
                action,
                tone: "attention",
                label,
                number: count,
            };
        }
        let (tone, label, number) = match (kind, n) {
            ("read", 1..=1000) => ("online", "已查阅资料", 0),
            ("contact", 1..=1000) => ("waiting", "已发起协作", 0),
            ("waiting", 1..=1000) => ("waiting", "等答复", n),
            ("queued", 1..=1000) => ("waiting", "待投递", n),
            ("answered", 1..=1000) => ("online", "新答复", n),
            ("lookup", 1..=20) => ("waiting", "资料请求", n),
            ("review", 1..=20) => ("waiting", "待确认提问", n),
            ("hold", 1..=1000) => ("waiting", "等待提醒", n),
            ("handoff", 1..=100) => ("waiting", "待交接", n),
            ("draft", 1..=100) => ("online", "资料草稿", n),
            ("offers", 1..=100) => ("online", "待整理", n),
            ("online", 1..=1000) => ("online", "在线", n),
            ("offline", _) => ("quiet", "会话离线", 0),
            ("empty", _) => ("quiet", "未接入", 0),
            ("disconnected", _) => ("quiet", "连接中断", 0),
            _ => ("quiet", "协作", 0),
        };
        Self {
            action,
            tone,
            label,
            number,
        }
    }
    fn parts(self) -> (Vec<u16>, Vec<u16>) {
        let title = self.title();
        let (text, badge) = if self.tone == "attention" {
            title.rsplit_once(' ').unwrap_or((&title, ""))
        } else {
            (title.as_str(), "")
        };
        (
            text.encode_utf16().collect(),
            badge.encode_utf16().collect(),
        )
    }
    pub(super) fn frame(self) -> Frame {
        // Measure at 2x with the drawing font. Round outwards to an even
        // logical width so the centre stays on a pixel as the count changes.
        thread_local! {
            static LAST: Cell<Option<(Indicator, Frame)>> = const { Cell::new(None) };
        }
        LAST.with(|cache| {
            if let Some((previous, frame)) = cache.get() {
                if self == previous {
                    return frame;
                }
            }
            let (text, badge) = self.parts();
            let mut width = 0.;
            unsafe {
                let dc = CreateCompatibleDC(None);
                if !dc.is_invalid() {
                    let font = label_font(2.);
                    if !font.is_invalid() {
                        let old = SelectObject(dc, font.into());
                        width = content_width(dc, &text, &badge, 2.).0;
                        SelectObject(dc, old);
                        let _ = DeleteObject(font.into());
                    }
                    let _ = DeleteDC(dc);
                }
            }
            if width == 0. {
                width = 50.
                    + self
                        .title()
                        .chars()
                        .map(|ch| if ch.is_ascii() { 8. } else { 12. })
                        .sum::<f32>();
            }
            let width = (width.ceil() as u32 + 2 * INSET).next_multiple_of(2);
            let frame = Frame {
                width,
                height: STRIP_HEIGHT,
                radius: STRIP_HEIGHT / 2,
            };
            cache.set(Some((self, frame)));
            frame
        })
    }
    pub(super) fn title(self) -> String {
        match self.number {
            0 => self.label.into(),
            1000.. => format!("{} 999+", self.label),
            n => format!("{} {n}", self.label),
        }
    }
}

#[test]
fn compact_prioritises_human_actions_and_never_echoes_arbitrary_text() {
    let title = |counts: [u32; 4], hint| Indicator::new(counts.iter().sum(), counts, hint).title();
    assert_eq!(title([0; 4], "handoff:2"), "待交接 2");
    assert_eq!(title([0; 4], "draft:3"), "资料草稿 3");
    assert_eq!(
        Indicator::new(1, [1, 0, 0, 0], "handoff:2").action,
        "handoff"
    );
    assert_eq!(Indicator::new(0, [0; 4], "draft:500").action, "");
    assert_eq!(title([0; 4], "offers:3"), "待整理 3");
    assert_eq!(title([0; 4], "review:2"), "待确认提问 2");
    assert_eq!(title([0; 4], "hold:1"), "等待提醒 1");
    assert_eq!(title([0; 4], "answered:2"), "新答复 2");
    assert_eq!(title([0; 4], "online:3"), "在线 3");
    assert_eq!(title([0; 4], "waiting:1"), "等答复 1");
    assert_eq!(title([0; 4], "queued:1"), "待投递 1");
    assert_eq!(title([1, 0, 0, 0], "waiting:1"), "待决策 1");
    assert_eq!(title([0, 0, 1, 0], "online:1"), "等你回复 1");
    assert_eq!(title([0, 0, 1000, 0], "online:1"), "等你回复 999+");
    assert_eq!(title([0, 1, 0, 0], "online:1"), "待审阅 1");
    assert_eq!(title([0, 0, 0, 1], "online:1"), "待审核 1");
    assert_eq!(title([1, 0, 2, 0], ""), "待处理 3");
    assert_eq!(title([0; 4], "online:private title"), "协作");
    assert_eq!(title([0; 4], "online:999999"), "协作");
}

// Use identical metrics when reserving the window and painting the bitmap.
unsafe fn content_width(dc: HDC, text: &[u16], badge: &[u16], scale: f32) -> (f32, f32) {
    let measure = |content: &[u16]| {
        let mut size = SIZE::default();
        let _ = GetTextExtentPoint32W(dc, content, &mut size);
        size.cx as f32 / scale
    };
    let label = measure(text);
    let end = if badge.is_empty() {
        14.
    } else {
        let font = counter_font(scale);
        let old = SelectObject(dc, font.into());
        let width = (measure(badge) + 8.).max(BADGE_HEIGHT);
        SelectObject(dc, old);
        let _ = DeleteObject(font.into());
        width
    };
    (LEADING_AND_GAPS as f32 + label + end, end)
}

// Keep the same silhouettes in the native button and the panel's first frame.
fn signal_pixel(base: u32, tone: &str, x: f32, y: f32, scale: f32) -> u32 {
    if x.abs() > 8. || y.abs() > 8. {
        return base;
    }
    let d = x.hypot(y);
    let alpha = |distance: f32| distance * scale + 0.5;
    match tone {
        "waiting" => {
            let hour = 0.7 - x.hypot(y - y.clamp(-2.9, 0.));
            let t = ((2.3 * x + 1.4 * y) / 7.25).clamp(0., 1.);
            let minute = 0.7 - (x - 2.3 * t).hypot(y - 1.4 * t);
            blend(
                base,
                0xcccbd6,
                alpha(hour.max(minute).max(0.65 - (d - 5.7).abs())),
            )
        }
        "online" => {
            let bar = |dx: f32, half: f32| 1.1 - (x - dx).hypot(y - y.clamp(-half, half));
            blend(
                base,
                0x92d7bc,
                alpha(bar(-4., 1.6).max(bar(0., 4.4)).max(bar(4., 2.6))),
            )
        }
        _ => blend(base, 0x9999a4, alpha(0.8 - (d - 3.1).abs())),
    }
}

// The handle belongs to the Tauri UI thread. Never use it from workers:
// post a closure and re-read the current handle when the closure runs.
fn handle(app: &AppHandle) -> Option<HWND> {
    with(app, |s| s.compact.map(|p| HWND(p as _)))
}

pub(super) fn create(app: &AppHandle) -> Result<(), String> {
    unsafe {
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
            w!("BUTTON"),
            w!("展开协作待办"),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            None,
            None,
        )
        .map_err(|e| e.to_string())?;
        super::configure_surface(hwnd);
        let button = Box::into_raw(Box::new(Button {
            app: app.clone(),
            roll: Cell::new(None),
            indicator: Cell::new(Indicator::default()),
            hover: Cell::new(false),
            drag: Cell::new(None),
        }));
        if !SetWindowSubclass(hwnd, Some(events), ANIMATE, button as usize).as_bool() {
            drop(Box::from_raw(button));
            let _ = DestroyWindow(hwnd);
            return Err("无法创建悬浮窗".into());
        }
        with(app, |s| s.compact = Some(hwnd.0 as isize));
        show(app, true);
        Ok(())
    }
}
pub(super) fn close(app: &AppHandle) {
    if let Some(p) = with(app, |s| s.compact.take()) {
        unsafe {
            let _ = DestroyWindow(HWND(p as _));
        }
    }
}
pub(super) fn hide(app: &AppHandle) {
    if let Some(hwnd) = handle(app) {
        unsafe {
            if IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
    }
}

pub(super) fn check_alignment(app: &AppHandle, area: Area) {
    // With different browser and display scales the two folded silhouettes
    // may not coincide. Do not leave an old edge poking out of the WebView.
    let Some(hwnd) = handle(app) else { return };
    if !aligned(hwnd, area) {
        hide(app);
    }
}
fn aligned(hwnd: HWND, area: Area) -> bool {
    let mut rect = RECT::default();
    let frame = area.target(false, [0; 4]);
    let (x, y) = area.origin(frame);
    !(unsafe { GetWindowRect(hwnd, &mut rect) }.is_err()
        || rect.left != x
        || rect.top != y
        || rect.right - x != super::pixels(frame.width, area.dpi)
        || rect.bottom - y != super::pixels(frame.height, area.dpi))
}
pub(super) fn show(app: &AppHandle, initial: bool) {
    let Some(hwnd) = handle(app) else { return };
    let Some(area) = Area::get(app, 0.) else {
        return;
    };
    let frame = area.target(false, [0; 4]);
    let changed = with(app, |s| {
        let floating = area.top > area.edge;
        std::mem::replace(&mut s.compact_floating, floating) != floating
    });
    // Window focus alone is not a move. Leave the composited bitmap intact.
    if !initial && !changed && aligned(hwnd, area) {
        return;
    }
    shape(hwnd, area, frame, frame);
    place(hwnd, area, frame, false);
    if initial {
        // UpdateLayeredWindow must have a complete bitmap before SWP_SHOWWINDOW.
        // Hidden windows need not receive WM_PAINT until well after first show.
        refresh(app, false);
        place(hwnd, area, frame, true);
    } else {
        unsafe {
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
    }
}
pub(super) fn refresh(app: &AppHandle, animate: bool) {
    if let Some(hwnd) = handle(app) {
        if animate {
            if let Some(area) = Area::get(app, 0.) {
                let frame = area.target(false, [0; 4]);
                if !aligned(hwnd, area) {
                    // Re-centre from the saved anchor, never from the previous left edge.
                    shape(hwnd, area, frame, frame);
                    place(hwnd, area, frame, false);
                }
            }
        }
        let name = format!("展开协作待办 · {}", with(app, |s| s.indicator).title());
        unsafe {
            let _ = SetWindowTextW(hwnd, &HSTRING::from(name));
            // This function is called only on the window's own UI thread.
            SendMessageW(hwnd, COUNT, Some(WPARAM(animate as usize)), None);
        }
    }
}

unsafe extern "system" fn events(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    if msg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(events), id);
        drop(Box::from_raw(data as *mut Button));
        return DefSubclassProc(hwnd, msg, wp, lp);
    }
    let button = &*(data as *const Button);
    match msg {
        // Once WebView2 is topmost, only it may initiate a hover, drag or
        // click. Both windows are owned by this UI thread.
        WM_NCHITTEST if with(&button.app, |s| s.visible) => {
            return LRESULT(HTTRANSPARENT as isize);
        }
        WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_SETCURSOR => {
            if let Ok(cursor) = LoadCursorW(None, IDC_HAND) {
                SetCursor(Some(cursor));
            }
            return LRESULT(1);
        }
        WM_LBUTTONDOWN => {
            let _ = KillTimer(Some(hwnd), PREPARE);
            let mut pt = POINT::default();
            if GetCursorPos(&mut pt).is_ok() {
                button.drag.set(Some((pt.x, pt.y, false)));
                let _ = SetCapture(hwnd);
                super::leave_compact(&button.app);
            }
            return LRESULT(0);
        }
        WM_CAPTURECHANGED => {
            if button.drag.take().is_some_and(|p| p.2) {
                super::slide(&button.app, 0, 0, true, false);
            }
        }
        WM_MOUSEMOVE => {
            if let Some((x, y, moving)) = button.drag.get() {
                let mut pt = POINT::default();
                if GetCursorPos(&mut pt).is_ok()
                    && (moving || (pt.x - x).abs().max((pt.y - y).abs()) >= 5)
                {
                    button.drag.set(Some((pt.x, pt.y, true)));
                    super::slide(&button.app, pt.x - x, pt.y - y, false, false);
                }
                return LRESULT(0);
            }
            if !button.hover.replace(true) {
                SetTimer(Some(hwnd), PREPARE, 48, None);
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            let mut track = TRACKMOUSEEVENT {
                cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                hwndTrack: hwnd,
                dwFlags: TME_QUERY,
                dwHoverTime: 0,
            };
            let _ = TrackMouseEvent(&mut track);
            if !track.dwFlags.contains(TME_LEAVE) || track.hwndTrack != hwnd {
                track.hwndTrack = hwnd;
                track.dwFlags = TME_HOVER | TME_LEAVE;
                track.dwHoverTime = 125;
                let _ = TrackMouseEvent(&mut track);
            }
        }
        HOVER | WM_LBUTTONUP | BM_CLICK => {
            if msg == HOVER && button.drag.get().is_some() {
                return LRESULT(0);
            }
            if msg == WM_LBUTTONUP {
                let drag = button.drag.take();
                let _ = ReleaseCapture();
                if drag.is_some_and(|p| p.2) {
                    super::slide(&button.app, 0, 0, true, false);
                    return LRESULT(0);
                }
            }
            if msg != HOVER || IsWindowVisible(hwnd).as_bool() {
                // Record intent on the UI thread so a subsequent leave cannot
                // race a queued hover. The builder itself runs on a worker.
                super::request_panel(&button.app, msg == HOVER);
            }
        }
        WM_TIMER if wp.0 == PREPARE => {
            let _ = KillTimer(Some(hwnd), PREPARE);
            if button.hover.get() && button.drag.get().is_none() && IsWindowVisible(hwnd).as_bool()
            {
                super::prepare(&button.app, true, true)
            }
        }
        LEAVE => {
            let _ = KillTimer(Some(hwnd), PREPARE);
            button.hover.set(false);
            if !with(&button.app, |s| s.visible) {
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            super::leave_compact(&button.app)
        }
        WM_DISPLAYCHANGE | WM_DPICHANGED | WM_SETTINGCHANGE => super::reposition(&button.app),
        WM_ERASEBKGND | WM_CLOSE => return LRESULT(1),
        COUNT => {
            let mut effects = 0i32;
            let next = with(&button.app, |s| s.indicator);
            let old = button.indicator.replace(next);
            if wp.0 == 0 {
                button.roll.set(None);
                let dc = GetDC(Some(hwnd));
                if !dc.is_invalid() {
                    draw(
                        hwnd,
                        dc,
                        next,
                        0.,
                        button.hover.get(),
                        floating(&button.app),
                        true,
                    );
                    ReleaseDC(Some(hwnd), dc);
                }
                return LRESULT(0);
            }
            if old != next
                && IsWindowVisible(hwnd).as_bool()
                && SystemParametersInfoW(
                    SPI_GETCLIENTAREAANIMATION,
                    0,
                    Some((&mut effects as *mut i32).cast()),
                    SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
                )
                .is_ok()
                && effects != 0
            {
                button.roll.set(Some((
                    Instant::now(),
                    if next.number >= old.number { 1. } else { -1. },
                )));
                SetTimer(Some(hwnd), ANIMATE, 16, None);
            }
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
        WM_TIMER if wp.0 == ANIMATE => {
            if button
                .roll
                .get()
                .is_none_or(|(t, _)| t.elapsed().as_secs_f32() >= ROLL)
                || !IsWindowVisible(hwnd).as_bool()
            {
                let _ = KillTimer(Some(hwnd), ANIMATE);
                button.roll.set(None);
            }
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
        WM_PAINT | WM_PRINTCLIENT => {
            let mut paint = PAINTSTRUCT::default();
            let out = if msg == WM_PAINT {
                BeginPaint(hwnd, &mut paint)
            } else {
                HDC(wp.0 as _)
            };
            let shift = button.roll.get().map_or(0., |(t, direction)| {
                direction
                    * (1. - t.elapsed().as_secs_f32() / ROLL)
                        .clamp(0., 1.)
                        .powi(3)
            });
            draw(
                hwnd,
                out,
                with(&button.app, |s| s.indicator),
                shift,
                button.hover.get(),
                floating(&button.app),
                msg == WM_PAINT,
            );
            if msg == WM_PAINT {
                let _ = EndPaint(hwnd, &paint);
            }
        }
        _ => return DefSubclassProc(hwnd, msg, wp, lp),
    }
    LRESULT(0)
}

fn floating(app: &AppHandle) -> bool {
    with(app, |s| s.compact_floating)
}

// Sample the same 16 logical pixel mark as the web panel. The 4x alpha
// mask is embedded at compile time so a hover never triggers image I/O.
fn mark_alpha(x: f32, y: f32, scale: f32) -> f32 {
    if !(0.0..16.0).contains(&x) || !(0.0..16.0).contains(&y) {
        return 0.;
    }
    let mask = tauri::include_image!("icons/compact.png");
    let mut sum = 0u32;
    for dy in [-1.5, -0.5, 0.5, 1.5] {
        let row = (y * 4. + dy / scale).clamp(0., 63.) as usize;
        for dx in [-1.5, -0.5, 0.5, 1.5] {
            let col = (x * 4. + dx / scale).clamp(0., 63.) as usize;
            sum += mask.rgba()[(row * 64 + col) * 4 + 3] as u32;
        }
    }
    sum as f32 / (16. * 255.)
}

// Render into a small off-screen bitmap to avoid flashes when the count changes.
// CSS logical sizes and the colour palette match the panel's first frame.
unsafe fn draw(
    hwnd: HWND,
    out: HDC,
    indicator: Indicator,
    shift: f32,
    hover: bool,
    floating: bool,
    layered: bool,
) {
    let mut rect = RECT::default();
    if GetClientRect(hwnd, &mut rect).is_err() || out.is_invalid() {
        return;
    }
    let (w, h) = (rect.right, rect.bottom);
    if !(1..=1024).contains(&w) || !(1..=256).contains(&h) {
        return;
    }
    let scale = h as f32 / STRIP_HEIGHT as f32;
    let dc = CreateCompatibleDC(Some(out));
    if dc.is_invalid() {
        return;
    }
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut raw = std::ptr::null_mut();
    let Ok(bitmap) = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut raw, None, 0) else {
        let _ = DeleteDC(dc);
        return;
    };
    let old_bitmap = SelectObject(dc, bitmap.into());
    let font = label_font(scale);
    let old_font = SelectObject(dc, font.into());
    let (mut text, mut badge) = indicator.parts();
    let (content, tail) = content_width(dc, &text, &badge, scale);
    let left = (w as f32 / scale - content) * 0.5;
    let dot = left + content - tail * 0.5;
    let pixels = std::slice::from_raw_parts_mut(raw.cast::<u32>(), (w * h) as usize);
    for (i, px) in pixels.iter_mut().enumerate() {
        let x = ((i as i32 % w) as f32 + 0.5) / scale;
        let y = ((i as i32 / w) as f32 + 0.5) / scale;
        let tint = (8. - 0.09 * x - 0.12 * y).max(0.) as u32;
        let base = (if hover { 0x141416 } else { 0x0b0b0d }) + tint * 0x010101;
        let body = blend(base, 0xf7f7f8, mark_alpha(x - left, y - 7., scale));
        *px = if badge.is_empty() {
            signal_pixel(body, indicator.tone, x - dot, y - 15., scale)
        } else {
            let radius = BADGE_HEIGHT * 0.5;
            let dx = ((x - dot).abs() - (tail * 0.5 - radius)).max(0.);
            blend(body, 0x413224, (radius - dx.hypot(y - 15.)) * scale + 0.5)
        };
    }
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, COLORREF(0xe1dedd));
    rect.left = ((left + 16. + GAP as f32) * scale).round() as i32;
    rect.top = (shift * 4. * scale).round() as i32;
    DrawTextW(
        dc,
        &mut text,
        &mut rect,
        DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX,
    );
    if !badge.is_empty() {
        let counter = counter_font(scale);
        let old = SelectObject(dc, counter.into());
        SetTextColor(dc, COLORREF(0x95d1ff));
        rect.left = ((dot - tail * 0.5) * scale).round() as i32;
        rect.right = ((dot + tail * 0.5) * scale).round() as i32;
        rect.top = 0;
        DrawTextW(
            dc,
            &mut badge,
            &mut rect,
            DT_CENTER | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX,
        );
        SelectObject(dc, old);
        let _ = DeleteObject(counter.into());
    }
    // GDI text clears alpha. Reconstruct it after drawing, premultiplying
    // RGB at the silhouette instead of painting a white approximation.
    let _ = GdiFlush();
    round_edges(pixels, w, h, scale, floating);
    let size = SIZE { cx: w, cy: h };
    let origin = POINT::default();
    let opacity = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: 255,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };
    let failed = layered
        && UpdateLayeredWindow(
            hwnd,
            None,
            None,
            Some(&size),
            Some(dc),
            Some(&origin),
            COLORREF(0),
            Some(&opacity),
            ULW_ALPHA,
        )
        .is_err();
    #[cfg(test)]
    assert!(!failed, "UpdateLayeredWindow failed");
    if !layered || failed {
        let _ = BitBlt(out, 0, 0, w, h, Some(dc), 0, 0, SRCCOPY);
    }
    SelectObject(dc, old_bitmap);
    SelectObject(dc, old_font);
    let _ = DeleteObject(bitmap.into());
    let _ = DeleteObject(font.into());
    let _ = DeleteDC(dc);
}
fn round_edges(bits: &mut [u32], w: i32, h: i32, scale: f32, floating: bool) {
    let radius = ((STRIP_HEIGHT / 2) as f32 * scale).min(h as f32 / 2.);
    for (i, pixel) in bits.iter_mut().enumerate() {
        let x = (i as i32 % w) as f32 + 0.5;
        let y = (i as i32 / w) as f32 + 0.5;
        let side = x.min(w as f32 - x);
        let shoulder = if floating { 0. } else { 7. * scale };
        let dx = (radius + shoulder - side).max(0.);
        let edge = if floating {
            y.min(h as f32 - y)
        } else {
            h as f32 - y
        };
        let dy = (radius - edge).max(0.);
        // Match the top-anchored path in island.js, including fractional DPI.
        let distance = if y < shoulder && side < shoulder {
            side.hypot(shoulder - y) - shoulder
        } else {
            radius - dx.hypot(dy)
        };
        let coverage = (distance + 0.5).clamp(0., 1.);
        *pixel = blend(0, *pixel & 0xffffff, coverage) | ((coverage * 255.).round() as u32) << 24;
    }
}

#[test]
fn silhouette_has_partial_alpha_without_white_halo() {
    for scale in [1., 1.25, 1.5, 2.] {
        let (w, h) = (
            super::pixels(Indicator::default().frame().width, scale),
            super::pixels(30, scale),
        );
        let mut bits = vec![0x181818; (w * h) as usize];
        round_edges(&mut bits, w, h, scale as f32, false);
        assert_eq!(bits[w as usize / 2], 0xff181818);
        assert_eq!(bits[(h / 2 * w) as usize], 0);
        assert!(bits[super::pixels(5, scale) as usize] > 0);
        assert_eq!(bits[bits.len() - 1], 0);
        assert!(bits.iter().any(|p| (1..255).contains(&(p >> 24))));
        assert!(bits.iter().all(|p| p & 255 <= 24 && p & 255 <= p >> 24));
    }
}
fn blend(a: u32, b: u32, t: f32) -> u32 {
    if t <= 0. {
        return a;
    }
    if t >= 1. {
        return b;
    }
    let mix = |n: u32| {
        let (v, w) = (((a >> n) & 255) as f32, ((b >> n) & 255) as f32);
        ((v + (w - v) * t) as u32) << n
    };
    mix(16) | mix(8) | mix(0)
}

// Exercise the production GDI drawing path. The bitmap is memory-backed:
// it never samples the clipboard, desktop or another process's windows.
#[test]
fn folded_button_paints_at_native_scales() {
    unsafe {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            for count in [0, 1, 9, 10, 28, 99, 100, 999, 1000] {
                let indicator = Indicator::new(count, [0, 0, count, 0], "online:2");
                let width = super::pixels(indicator.frame().width, scale);
                let height = super::pixels(STRIP_HEIGHT, scale);
                let hwnd = CreateWindowExW(
                    WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
                    w!("BUTTON"),
                    w!(""),
                    WS_POPUP,
                    0,
                    0,
                    width,
                    height,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap();
                let dc = CreateCompatibleDC(None);
                assert!(!dc.is_invalid());
                let info = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: width,
                        biHeight: -height,
                        biPlanes: 1,
                        biBitCount: 32,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut raw = std::ptr::null_mut();
                let bitmap =
                    CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut raw, None, 0).unwrap();
                let previous = SelectObject(dc, bitmap.into());
                draw(hwnd, dc, indicator, 0., false, false, true);
                draw(hwnd, dc, indicator, 0., false, false, false);
                assert!(GdiFlush().as_bool());
                let bits = std::slice::from_raw_parts(raw.cast::<u32>(), (width * height) as usize);
                let mut white = 0;
                let mut amber = 0;
                let mut text = 0;
                for (i, pixel) in bits.iter().copied().enumerate() {
                    let x = (i as i32 % width) as f64 / scale;
                    let red = (pixel >> 16) & 255;
                    let blue = pixel & 255;
                    if x < 40. && red > 210 && blue > 210 {
                        white += 1
                    }
                    if x > 100. && red > 140 && red > blue + 45 {
                        amber += 1
                    }
                    if (47.0..76.0).contains(&x) && red > 110 {
                        text += 1
                    }
                }
                let margin = (0..width)
                    .find(|x| (0..height).any(|y| bits[(y * width + x) as usize] & 255 > 95))
                    .unwrap();
                assert!(
                    margin as f64 >= 14.0 * scale,
                    "left margin {margin} at {scale} for {count}"
                );
                let tail = (0..width)
                    .find(|x| {
                        (0..height)
                            .any(|y| ((bits[((y + 1) * width - 1 - x) as usize] >> 16) & 255) > 95)
                    })
                    .unwrap();
                assert!(
                    tail as f64 >= 14.0 * scale,
                    "right margin {tail} at {scale} for {count}"
                );
                if let Some(output) = std::env::var_os("ISLAND_TEST_BITMAP_DIR") {
                    let path = std::path::PathBuf::from(output)
                        .join(format!("compact-{width}-{height}-{count}.bgra"));
                    std::fs::write(
                        path,
                        std::slice::from_raw_parts(raw.cast::<u8>(), bits.len() * 4),
                    )
                    .unwrap();
                }
                SelectObject(dc, previous);
                let _ = DeleteObject(bitmap.into());
                let _ = DeleteDC(dc);
                let _ = DestroyWindow(hwnd);

                assert!(
                    white > 10 && text > 8 && (count == 0 || amber > 10),
                    "scale {scale}, count {count}: mark {white}, signal {amber}, label {text}"
                );
            }
        }
    }
}
