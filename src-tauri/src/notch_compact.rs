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
const ROLL: f32 = 0.245;
const CYCLE_MS: u128 = 1560;
const CYCLE: f32 = CYCLE_MS as f32 / 1000.;
// The native button and WebView can swap mid-turn. Share the phase of
// the threefold mark without sending a frame stream across the bridge.
fn cycle_time() -> f32 {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    (ms % CYCLE_MS) as f32 / 1000.
}
const GLINT: f32 = 1.12;
#[derive(Default, Clone, Copy)]
struct Motion {
    elapsed: f32,
    shift: f32,
    turn: f32,
}
impl Motion {
    fn working(time: f32) -> Self {
        Self {
            elapsed: time,
            shift: 0.,
            turn: time / CYCLE,
        }
    }
    fn settle(elapsed: f32, direction: f32, from: f32) -> Self {
        let remaining = 1. - (elapsed / ROLL).clamp(0., 1.);
        Self {
            elapsed,
            shift: direction * remaining.powi(3),
            // One third-turn ends in the same pose. Finish the current
            // turn instead of snapping the logo back when a read completes.
            turn: if from > 0. {
                1. - (1. - from) * remaining.powi(2)
            } else {
                0.
            },
        }
    }
}
struct Button {
    settle_from: Cell<f32>,
    app: AppHandle,
    roll: Cell<Option<(Instant, f32)>>,
    resize: Cell<Option<(Area, u32)>>,
    indicator: Cell<Indicator>,
    hover: Cell<bool>,
    drag: Cell<Option<(i32, i32, bool)>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Indicator {
    pub(super) action: &'static str,
    pub(super) tone: &'static str,
    label: &'static str,
    pub(super) glyph: &'static str,
    document: [u8; 104],
    number: u32,
}
// Includes the two 7 DIP reverse curves at the display edge.
const INSET: u32 = 7 + 10;
const GAP: u32 = 7;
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
    // Only an explicit read event can carry a basename. No path, bidi overrides
    // or control characters may reach the HWND title, even from a stale client.
    pub(super) fn new(count: u32, values: [u32; 4], hint: &str) -> Self {
        let (hint, file) = hint
            .strip_prefix("read:1:")
            .map_or((hint, ""), |file| ("read:1", file));
        let mut document = [0u8; 104];
        let (kind, amount) = hint.split_once(':').unwrap_or((hint, ""));
        let n = amount.parse::<u32>().unwrap_or_default();
        let action = match (kind, n) {
            ("review", 1..=20) => "review",
            ("lookup", 1..=20) => "lookup",
            ("handoff", 1..=100) => "handoff",
            ("draft", 1..=100) => "draft",
            ("offers", 1..=100) => "offers",
            ("hold", 1..=1000) => "hold",
            ("queued", 1..=1000) if count == 0 => "queued",
            ("backlog", 1..=1000) if count == 0 => "backlog",
            ("relay", _) if count == 0 && hint == "relay" => "relay",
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
                glyph: match label {
                    "等你回复" => "question",
                    "待决策" => "decision",
                    "待审阅" => "draft",
                    _ => "offers",
                },
                document,
                label,
                number: count,
            };
        }
        if file.len() <= document.len() && !file.contains(['/', '\\', ':'])
            && !file.chars().any(|ch| ch.is_control() || matches!(ch, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')) {
            document[..file.len()].copy_from_slice(file.as_bytes());
        }
        let (tone, label, number) = match (kind, n) {
            ("reading", _) => ("working", "正在查阅资料", 0),
            ("searching", _) => ("working", "正在搜索资料", 0),
            ("read", 1..=1000) => ("read", "查阅了 1 份资料", 0),
            ("contact", 1..=1000) => ("waiting", "等对方回复", n),
            ("waiting", 1..=1000) => ("waiting", "等对方回复", n),
            ("queued", 1..=1000) => ("waiting", "待投递", n),
            ("backlog", 1..=1000) => ("waiting", "离线待投递", n),
            ("relay", _) if hint == "relay" => ("quiet", "团队服务离线", 0),
            ("answered", 1..=1000) => ("reply", "新答复", n),
            ("lookup", 1..=20) => ("task", "资料请求", n),
            ("review", 1..=20) => ("task", "待确认提问", n),
            ("hold", 1..=1000) => ("waiting", "等待提醒", n),
            ("handoff", 1..=100) => ("task", "待交接", n),
            ("draft", 1..=100) => ("read", "资料草稿", n),
            ("offers", 1..=100) => ("read", "待整理", n),
            ("online", 1..=1000) => ("online", "在线", n),
            ("offline", _) => ("quiet", "会话离线", 0),
            ("empty", _) => ("quiet", "未接入", 0),
            ("disconnected", _) => ("quiet", "连接中断", 0),
            _ => ("quiet", "协作", 0),
        };
        let glyph = match (tone, kind) {
            ("quiet", "disconnected" | "relay") => "disconnected",
            ("quiet", _) => "quiet",
            (_, "reading" | "read") => "file",
            (_, "searching") => "lookup",
            (_, "answered") => "reply",
            (_, "review") => "question",
            (_, "queued" | "backlog") => "queued",
            ("waiting", _) => "waiting",
            (_, "online") => "online",
            _ => action,
        };
        Self {
            action,
            tone,
            glyph,
            document,
            label,
            number,
        }
    }
    // Only availability gets a trailing dot. Other events reserve no empty slot.
    fn activity(self) -> bool {
        !matches!(self.tone, "quiet" | "online")
    }
    fn working(self) -> bool {
        self.tone == "working"
    }
    fn highlight(self) -> bool {
        self.glyph == "file" || self.tone == "reply"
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
                        width = content_width(dc, &text, &badge, 2., self.activity()).0;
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
            let width = (width.ceil() as u32 + 2 * INSET)
                .next_multiple_of(2)
                .min(306);
            let frame = Frame {
                width,
                height: STRIP_HEIGHT,
                radius: STRIP_HEIGHT / 2,
            };
            cache.set(Some((self, frame)));
            frame
        })
    }
    fn accessible(self) -> String {
        if self.document[0] != 0 {
            format!("查阅资料，{}", self.title())
        } else {
            self.title()
        }
    }
    pub(super) fn title(self) -> String {
        if self.document[0] != 0 {
            let name = std::str::from_utf8(&self.document)
                .unwrap_or_default()
                .trim_end_matches('\0');
            return format!("查阅《{name}》");
        }
        match self.number {
            0 => self.label.into(),
            1000.. => format!("{} 999+", self.label),
            n => format!("{} {n}", self.label),
        }
    }
}

#[test]
fn document_titles_are_bounded_and_do_not_compete_with_requests() {
    let i = Indicator::new(0, [0; 4], "read:1:导入失败怎么办");
    assert_eq!(i.glyph, "file");
    assert_eq!(i.title(), "查阅《导入失败怎么办》");
    assert!(i.accessible().contains("查阅资料"));
    assert!(
        Indicator::new(0, [0; 4], &format!("read:1:{}", "W".repeat(100)))
            .frame()
            .width
            <= 306
    );
    for bad in ["私密/客户", "C:\\文档", "abc\n123", "ab\u{202e}cd"] {
        assert_eq!(
            Indicator::new(0, [0; 4], &format!("read:1:{bad}")).title(),
            "查阅了 1 份资料"
        );
    }
    assert_eq!(
        Indicator::new(1, [0, 0, 1, 0], "read:1:导入失败怎么办").title(),
        "等你回复 1"
    );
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
    assert_eq!(title([0; 4], "waiting:1"), "等对方回复 1");
    assert_eq!(title([0; 4], "queued:1"), "待投递 1");
    assert_eq!(title([0; 4], "backlog:12"), "离线待投递 12");
    assert_eq!(title([0; 4], "relay"), "团队服务离线");
    assert_eq!(Indicator::new(0, [0; 4], "queued:1").action, "queued");
    assert_eq!(Indicator::new(0, [0; 4], "backlog:0").action, "");
    assert_eq!(Indicator::new(1, [1, 0, 0, 0], "backlog:2").action, "");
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
unsafe fn content_width(
    dc: HDC,
    text: &[u16],
    badge: &[u16],
    scale: f32,
    activity: bool,
) -> (f32, f32) {
    let measure = |content: &[u16]| {
        let mut size = SIZE::default();
        let _ = GetTextExtentPoint32W(dc, content, &mut size);
        size.cx as f32 / scale
    };
    let label = measure(text);
    if activity && badge.is_empty() {
        return (16. + GAP as f32 + label, 0.);
    }
    let end = if badge.is_empty() {
        7.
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
            w!("展开悬浮窗"),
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
            settle_from: Cell::new(0.),
            roll: Cell::new(None),
            resize: Cell::new(None),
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
        let indicator = with(app, |s| s.indicator);
        let name = format!("展开悬浮窗 · {}", indicator.accessible());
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
            if let Some((area, _)) = button.resize.take() {
                let f = area.target(false, [0; 4]);
                shape(hwnd, area, f, f);
                place(hwnd, area, f, false);
            }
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
        WM_SETTINGCHANGE => {
            super::reposition(&button.app);
            refresh(&button.app, false);
        }
        WM_DISPLAYCHANGE | WM_DPICHANGED => super::reposition(&button.app),
        WM_ERASEBKGND | WM_CLOSE => return LRESULT(1),
        COUNT => {
            let mut effects = 0i32;
            let next = with(&button.app, |s| s.indicator);
            let old = button.indicator.replace(next);
            button.resize.set(None);
            let enabled = SystemParametersInfoW(
                SPI_GETCLIENTAREAANIMATION,
                0,
                Some((&mut effects as *mut i32).cast()),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
            .is_ok()
                && effects != 0;
            button.roll.set(None);
            let _ = KillTimer(Some(hwnd), ANIMATE);
            if wp.0 == 0 {
                if enabled && next.working() {
                    button.roll.set(Some((Instant::now(), 0.)));
                    SetTimer(Some(hwnd), ANIMATE, 32, None);
                }
                let dc = GetDC(Some(hwnd));
                if !dc.is_invalid() {
                    draw(
                        hwnd,
                        dc,
                        next,
                        (enabled && next.working()).then(|| Motion::working(cycle_time())),
                        button.hover.get(),
                        floating(&button.app),
                        true,
                    );
                    ReleaseDC(Some(hwnd), dc);
                }
                return LRESULT(0);
            }
            let animate =
                enabled && (old != next || next.working()) && IsWindowVisible(hwnd).as_bool();
            if let Some(area) = Area::get(&button.app, 0.) {
                if !aligned(hwnd, area) {
                    let mut rect = RECT::default();
                    let frame = area.target(false, [0; 4]);
                    if animate
                        && !button.hover.get()
                        && button.drag.get().is_none()
                        && GetWindowRect(hwnd, &mut rect).is_ok()
                    {
                        let width = ((rect.right - rect.left) as f64 / area.dpi).round() as u32;
                        button.resize.set(Some((area, width)));
                    } else {
                        shape(hwnd, area, frame, frame);
                        place(hwnd, area, frame, false);
                    }
                }
            }
            if animate {
                button.settle_from.set(if old.working() && !next.working() {
                    cycle_time() / CYCLE
                } else {
                    0.
                });
                button.roll.set(Some((
                    Instant::now(),
                    if next.number >= old.number { 1. } else { -1. },
                )));
                SetTimer(Some(hwnd), ANIMATE, 16, None);
            }
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
        WM_TIMER if wp.0 == ANIMATE => {
            if let Some((area, width)) = button.resize.get() {
                if !IsWindowVisible(hwnd).as_bool() || with(&button.app, |s| s.visible) {
                    button.resize.set(None);
                } else {
                    let t = button
                        .roll
                        .get()
                        .map_or(1., |(t, _)| (t.elapsed().as_secs_f32() / ROLL).min(1.));
                    let mut frame = area.target(false, [0; 4]);
                    let left = if button.hover.get() {
                        0.
                    } else {
                        (1. - t).powi(3)
                    };
                    frame.width = (frame.width as f32 + (width as f32 - frame.width as f32) * left)
                        .round() as u32;
                    shape(hwnd, area, frame, frame);
                    place(hwnd, area, frame, false);
                    if left == 0. {
                        button.resize.set(None)
                    }
                }
            }
            let active = button.indicator.get();
            let elapsed = button
                .roll
                .get()
                .map_or(f32::INFINITY, |(t, _)| t.elapsed().as_secs_f32());
            if !IsWindowVisible(hwnd).as_bool()
                || (!active.working() && elapsed >= if active.highlight() { GLINT } else { ROLL })
            {
                let _ = KillTimer(Some(hwnd), ANIMATE);
                button.roll.set(None);
            } else if elapsed >= ROLL && button.roll.get().is_some_and(|(_, d)| d != 0.) {
                // Drop to 30 fps after the width settles.
                button
                    .roll
                    .set(button.roll.get().map(|(start, _)| (start, 0.)));
                SetTimer(Some(hwnd), ANIMATE, 32, None);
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
            let indicator = with(&button.app, |s| s.indicator);
            let motion = button.roll.get().map(|(start, direction)| {
                let elapsed = start.elapsed().as_secs_f32();
                let transition = Motion::settle(elapsed, direction, button.settle_from.get());
                if indicator.working() {
                    Motion {
                        shift: transition.shift,
                        ..Motion::working(cycle_time())
                    }
                } else {
                    transition
                }
            });
            draw(
                hwnd,
                out,
                indicator,
                motion,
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
    motion: Option<Motion>,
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
    let Motion {
        elapsed,
        shift,
        turn,
    } = motion.unwrap_or_default();
    let activity = indicator.activity();
    let spin = turn.fract() * std::f32::consts::TAU / 3.;
    let (sin, cos) = spin.sin_cos();
    let (content, tail) = content_width(dc, &text, &badge, scale, activity);
    let content = content.min((w as f32 / scale - 2. * (INSET as f32 - 1.)).max(0.));
    let mut left = (w as f32 / scale - content) * 0.5;
    if shift.abs() > 0.01 {
        // Follow the left edge instead of jumping to the centre of a
        // shrinking window one frame before the resize starts.
        left = left.min(INSET as f32);
    }
    let dot = left + content - tail * 0.5;
    let pixels = std::slice::from_raw_parts_mut(raw.cast::<u32>(), (w * h) as usize);
    for (i, px) in pixels.iter_mut().enumerate() {
        let x = ((i as i32 % w) as f32 + 0.5) / scale;
        let y = ((i as i32 / w) as f32 + 0.5) / scale;
        let tint = (8. - 0.09 * x - 0.12 * y).max(0.) as u32;
        let base = (if hover { 0x141416 } else { 0x0b0b0d }) + tint * 0x010101;
        let (dx, dy) = (x - left - 8., y - 15.);
        let body = blend(
            base,
            0xf7f7f8,
            mark_alpha(dx * cos + dy * sin + 8., dy * cos - dx * sin + 8., scale),
        );
        *px = if tail == 0. {
            body
        } else if badge.is_empty() {
            let distance = (x - dot).hypot(y - 15.);
            let (color, edge) = match indicator.glyph {
                "online" => (0x85d4b3, 3.5 - distance),
                "disconnected" => (0xf2a18b, 3.5 - distance),
                _ => (0x9999a4, 0.75 - (distance - 2.75).abs()),
            };
            blend(body, color, edge * scale + 0.5)
        } else {
            let radius = BADGE_HEIGHT * 0.5;
            let dx = ((x - dot).abs() - (tail * 0.5 - radius)).max(0.);
            blend(body, 0x413224, (radius - dx.hypot(y - 15.)) * scale + 0.5)
        };
    }
    SetBkMode(dc, TRANSPARENT);
    let ink = blend(0xdddee1, 0x777a82, shift.abs());
    SetTextColor(dc, COLORREF(ink.swap_bytes() >> 8));
    rect.left = ((left + 16. + GAP as f32) * scale).round() as i32;
    rect.top = (shift * 4. * scale).round() as i32;
    rect.right = ((dot - tail * 0.5
        + if tail == 0. {
            if shift.abs() > 0.01 {
                0.
            } else {
                5.
            }
        } else {
            -2.
        })
        * scale)
        .round() as i32;
    let text_range = rect.left..rect.right;
    DrawTextW(
        dc,
        &mut text,
        &mut rect,
        // During growth clip to the moving edge. Recomputing an ellipsis
        // at every width makes the last character flicker.
        DT_SINGLELINE
            | DT_VCENTER
            | DT_NOPREFIX
            | if shift.abs() > 0.01 {
                DRAW_TEXT_FORMAT(0)
            } else {
                DT_END_ELLIPSIS
            },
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
    // Sweep only through ink. The surface, counter and brand keep their contrast.
    if motion.is_some() && (indicator.working() || indicator.highlight()) {
        let p = if indicator.working() {
            (elapsed % CYCLE) / CYCLE
        } else {
            elapsed / GLINT
        };
        let span = (text_range.end - text_range.start) as f32;
        let radius = 28. * scale;
        let center = (span + radius * 2.) * p - radius;
        for x in text_range.start.max(0)..text_range.end.min(w) {
            let t = ((x - text_range.start) as f32 - center).abs() / radius;
            let beam = (1. - t * t).max(0.).powi(2);
            let edge = if indicator.working() {
                1.
            } else {
                ((1. - p) * 5.).clamp(0., 1.)
            };
            let gain = 1. + edge * (0.51 * beam - 0.23);
            for row in pixels.chunks_exact_mut(w as usize) {
                let px = &mut row[x as usize];
                if (*px & 255) > 38 {
                    let v = |shift: u32| {
                        ((((*px >> shift) & 255) as f32 * gain).min(255.) as u32) << shift
                    };
                    *px = v(0) | v(8) | v(16);
                }
            }
        }
    }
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
        // Match the top-anchored path in notch.js, including fractional DPI.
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
fn mark_finishes_without_reversing() {
    for start in [0.01, 0.24, 0.68, 0.99] {
        let at = |t| Motion::settle(ROLL * t, 1., start).turn;
        assert!((at(0.) - start).abs() < 0.0001);
        assert!(at(0.) < at(0.5) && at(0.5) < at(1.));
        assert_eq!(at(1.), 1.);
    }
}

#[test]
fn folded_button_paints_at_native_scales() {
    unsafe {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            for (count, hint) in [0, 1, 9, 10, 28, 99, 100, 999, 1000]
                .into_iter()
                .map(|n| (n, "online:2"))
                .chain([
                    (0, "read:1:导入失败怎么办"),
                    (0, "read:1:通讯录批量导入失…（终稿）"),
                    (0, "read:1:通讯录批量导入失败…（终稿版）"),
                    (0, "disconnected"),
                    (0, "empty"),
                    (0, "searching"),
                    (0, "reading"),
                    (0, "waiting:1"),
                    (0, "answered:1"),
                ])
            {
                let indicator = Indicator::new(count, [0, 0, count, 0], hint);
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
                draw(hwnd, dc, indicator, None, false, false, true);
                if indicator.working() && scale == 2. {
                    let mut phases = vec![];
                    for t in [0.18, 0.78, 1.26] {
                        draw(
                            hwnd,
                            dc,
                            indicator,
                            Some(Motion::working(t)),
                            false,
                            false,
                            false,
                        );
                        assert!(GdiFlush().as_bool());
                        phases.push(
                            std::slice::from_raw_parts(
                                raw.cast::<u32>(),
                                (width * height) as usize,
                            )
                            .to_vec(),
                        );
                    }
                    for pair in phases.windows(2) {
                        for (start, end) in [(34, 66), (80, width - 34)] {
                            let changes = pair[0]
                                .iter()
                                .zip(&pair[1])
                                .enumerate()
                                .filter(|(i, (a, b))| {
                                    (start..end).contains(&((*i as i32) % width)) && a != b
                                })
                                .count();
                            assert!(changes > 20, "logo and title should both move: {changes}");
                        }
                    }
                }
                draw(hwnd, dc, indicator, None, false, false, false);
                assert!(GdiFlush().as_bool());
                let bits = std::slice::from_raw_parts(raw.cast::<u32>(), (width * height) as usize);
                let mut white = 0;
                let mut amber = 0;
                let mut text = 0;
                for (i, pixel) in bits.iter().copied().enumerate() {
                    let x = (i as i32 % width) as f64 / scale;
                    let red = (pixel >> 16) & 255;
                    let blue = pixel & 255;
                    if x < 35. && red.max(blue) > 145 {
                        assert!(
                            red.abs_diff(blue) < 4,
                            "the brand must stay monochrome: {hint}"
                        );
                        white += 1
                    }
                    if x > 79. && red > 140 && red > blue + 45 {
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
                    (15.0 * scale..=20.0 * scale).contains(&(margin as f64)),
                    "left margin {margin} at {scale} for {count}"
                );
                let tail = (0..width)
                    .find(|x| {
                        (0..height)
                            .any(|y| ((bits[((y + 1) * width - 1 - x) as usize] >> 16) & 255) > 95)
                    })
                    .unwrap();
                assert!(
                    (13.0 * scale..=24.0 * scale).contains(&(tail as f64)),
                    "right margin {tail} at {scale} for {count} {hint}"
                );
                if let Some(output) = std::env::var_os("NOTCH_TEST_BITMAP_DIR") {
                    let path = std::path::PathBuf::from(output).join(format!(
                        "compact-{width}-{height}-{count}-{}.bgra",
                        indicator.glyph
                    ));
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
