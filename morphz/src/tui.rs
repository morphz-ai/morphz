//! Full-screen terminal frontend for Morphz.
//!
//! The TUI consumes the same Runtime event stream as the classic CLI. Model
//! deltas are deliberately transient presentation state; only durable Runtime
//! facts such as user messages, tool receipts and terminal responses enter the transcript.

mod markdown;
mod shell;

use crate::approval::{ApprovalAction, ApprovalDecision, ApprovalScope, CapabilityDelta};
use crate::config::TuiTheme;
use crate::event::Event as RuntimeEvent;
use crate::i18n::Locale;
use crate::llm::{ModelStreamEvent, ReasoningEffort};
use crate::memory::{
    ApprovalDecisionAuthority, ApprovalPageRequest, CapabilityLeaseScope, DelegationFilter,
    DelegationRecord, DelegationStatus, ExecutionJobStatus, MessageDispatchMode, ObjectiveRecord,
    ObjectiveStatus, ObjectiveWaitCondition, SessionRecord, SessionStatus, SessionUpdate,
};
use crate::orchestrator::context::ContextView;
use crate::permission::{PermissionMode, SandboxMode};
use crate::runtime::{
    InferenceModelOption, MorphzRuntime, RuntimeError, SessionApprovalView, SessionHandle,
};
use crate::sdk::{ExecutionJobQuery, MorphzSdk, SendMessageCommand};
use crate::sexpr::SExpr;
use crate::sexpr_vm_contract::{MORPHZ_MACHINE_NAME_EN, MORPHZ_MACHINE_NAME_ZH};
use chrono::Utc;
use crossterm::cursor::Show;
use crossterm::event::{
    poll as poll_input_event, read as read_input_event, DisableBracketedPaste, DisableMouseCapture,
    EnableBracketedPaste, EnableMouseCapture, Event, EventStream, KeyCode, KeyEvent, KeyEventKind,
    KeyModifiers, KeyboardEnhancementFlags, MouseEvent, MouseEventKind,
    PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, supports_keyboard_enhancement, EnterAlternateScreen,
    LeaveAlternateScreen,
};
use futures_util::StreamExt;
use icu_segmenter::GraphemeClusterSegmenter;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Clear, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState,
    Wrap,
};
use ratatui::{Frame, Terminal};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::{self, IsTerminal, Stdout};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Once;
use unicode_width::UnicodeWidthStr;

type TuiError = Box<dyn std::error::Error + Send + Sync>;

pub(crate) const BRAND_MARK: &str = "◆";
pub(crate) const USER_MESSAGE_PREFIX: &str = "┃ ";
const COMPOSER_PREFIX: &str = "❯ ";
const MAX_CONTENT_WIDTH: u16 = 116;
const THEME_CYCLE_KEY_LABEL: &str = if cfg!(target_os = "macos") {
    "Opt+T"
} else {
    "Alt+T"
};
const PARALLEL_ENTER_KEY_LABEL: &str = if cfg!(target_os = "macos") {
    "Opt+Enter"
} else {
    "Alt+Enter"
};
const FOLLOWUP_ENTER_KEY_LABEL: &str = if cfg!(target_os = "macos") {
    "Ctrl/Cmd+Enter"
} else {
    "Ctrl+Enter"
};
const THEME_COLOR_MORPH_TICKS: usize = 8;
const COGNITIVE_PULSE_TICKS_PER_FRAME: usize = 2;
const COGNITIVE_SPINNER_FRAMES: [&str; 20] = [
    "⡲⢖", "⡲⢖", // 0.00-0.32s 静栖平展
    "⠱⠎", // 0.32-0.48s 轻快合翼
    "⠸⠇", "⠸⠇", // 0.48-0.80s 合翼竖停定格
    "⠱⠎", "⠱⠎", // 0.80-1.12s 慢速舒展
    "⡳⢞", "⡳⢞", // 1.12-1.44s 全展泛亮峰值与余韵
    "⡲⢖", "⡲⢖", "⡲⢖", "⡲⢖", // 1.44-2.08s 回落静栖
    "⠱⠎", "⠱⠎", // 2.08-2.40s 单次轻柔半抬微振
    "⡳⢞", // 2.40-2.56s 轻盈吐气展开
    "⡲⢖", "⡲⢖", "⡲⢖", "⡲⢖", // 2.56-3.20s 平静收尾
];
/// Per-frame `(target_palette_index, mix_pct)` blended from `motion_palette[0]`
/// via `interpolate_color`, darkening folded wings and catching light on unfurl.
const COGNITIVE_SPINNER_SHADES: [(usize, usize); 20] = [
    (0, 0),
    (0, 0),
    (2, 48),
    (2, 96),
    (2, 96),
    (1, 72),
    (1, 86),
    (1, 95),
    (1, 60),
    (0, 12),
    (0, 0),
    (0, 0),
    (0, 0),
    (2, 42),
    (2, 24),
    (1, 55),
    (0, 15),
    (0, 0),
    (0, 0),
    (0, 0),
];
const REASONING_PREVIEW_LINES: usize = 2;
const TUI_RECENT_EVENT_ID_CAPACITY: usize = 16_384;
const TUI_DURABLE_EVENT_PAGE_LIMIT: usize = 1_000;

fn interpolate_color(start: Color, end: Color, step: usize, last_step: usize) -> Color {
    let (Color::Rgb(start_r, start_g, start_b), Color::Rgb(end_r, end_g, end_b)) = (start, end)
    else {
        return start;
    };
    if last_step == 0 {
        return start;
    }
    let mix = |from: u8, to: u8| {
        let from = i32::from(from);
        let delta = i32::from(to) - from;
        (from + delta * step as i32 / last_step as i32) as u8
    };
    Color::Rgb(
        mix(start_r, end_r),
        mix(start_g, end_g),
        mix(start_b, end_b),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TerminalAppearance {
    Light,
    Dark,
}

fn parse_appearance_hint(value: &str) -> Option<TerminalAppearance> {
    match value.trim().to_ascii_lowercase().as_str() {
        "light" | "day" => Some(TerminalAppearance::Light),
        "dark" | "night" => Some(TerminalAppearance::Dark),
        _ => None,
    }
}

fn appearance_from_colorfgbg(value: &str) -> Option<TerminalAppearance> {
    let background = value.rsplit([';', ':']).next()?.trim().parse::<u8>().ok()?;
    match background {
        // COLORFGBG normally uses the ANSI 16-color palette. Black through
        // cyan and bright-black are conventionally dark backgrounds.
        0..=6 | 8 => Some(TerminalAppearance::Dark),
        7 | 9..=15 => Some(TerminalAppearance::Light),
        _ => None,
    }
}

#[cfg(any(unix, test))]
fn appearance_from_background_response(response: &[u8]) -> Option<TerminalAppearance> {
    let response = String::from_utf8_lossy(response);
    let payload = response.rsplit_once("]11;")?.1;
    let payload = payload
        .split(['\u{7}', '\u{1b}'])
        .next()?
        .strip_prefix("rgb:")?;
    let mut components = payload.split('/').map(parse_terminal_rgb_component);
    let red = components.next()??;
    let green = components.next()??;
    let blue = components.next()??;
    let luminance = 299 * u32::from(red) + 587 * u32::from(green) + 114 * u32::from(blue);
    Some(if luminance >= 128_000 {
        TerminalAppearance::Light
    } else {
        TerminalAppearance::Dark
    })
}

#[cfg(any(unix, test))]
fn parse_terminal_rgb_component(component: &str) -> Option<u8> {
    if component.is_empty() || component.len() > 4 {
        return None;
    }
    let value = u32::from_str_radix(component, 16).ok()?;
    let maximum = (1_u32 << (component.len() * 4)) - 1;
    Some(((value * 255 + maximum / 2) / maximum) as u8)
}

#[cfg(unix)]
pub(crate) fn query_terminal_appearance() -> Option<TerminalAppearance> {
    use nix::poll::{poll, PollFd, PollFlags};
    use std::fs::OpenOptions;
    use std::io::{Read, Write};
    use std::os::fd::AsFd;
    use std::time::{Duration, Instant};

    if std::env::var("MORPHZ_TUI_APPEARANCE")
        .ok()
        .as_deref()
        .and_then(parse_appearance_hint)
        .is_some()
    {
        return None;
    }

    let mut tty = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .ok()?;
    tty.write_all(b"\x1b]11;?\x07").ok()?;
    tty.flush().ok()?;

    let deadline = Instant::now() + Duration::from_millis(250);
    let mut response = Vec::with_capacity(96);
    while Instant::now() < deadline && response.len() < 512 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let timeout_ms = remaining.as_millis().clamp(1, u128::from(u16::MAX)) as u16;
        let readable = {
            let mut descriptors = [PollFd::new(tty.as_fd(), PollFlags::POLLIN)];
            match poll(&mut descriptors, timeout_ms) {
                Ok(ready) => {
                    ready > 0
                        && descriptors[0]
                            .revents()
                            .is_some_and(|events| events.contains(PollFlags::POLLIN))
                }
                Err(nix::errno::Errno::EINTR) => continue,
                Err(_) => return None,
            }
        };
        if !readable {
            break;
        }
        let mut chunk = [0_u8; 128];
        let count = match tty.read(&mut chunk) {
            Ok(count) => count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        };
        if count == 0 {
            break;
        }
        response.extend_from_slice(&chunk[..count]);
        if let Some(osc_pos) = response.windows(4).position(|window| window == b"\x1b]11") {
            let tail = &response[osc_pos..];
            if tail.contains(&b'\x07') || tail.windows(2).any(|window| window == b"\x1b\\") {
                break;
            }
        }
    }
    appearance_from_background_response(&response)
}

#[cfg(not(unix))]
pub(crate) fn query_terminal_appearance() -> Option<TerminalAppearance> {
    None
}

pub(crate) fn drain_terminal_probe_events() {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(40);
    for idx in 0..64 {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let wait = if idx == 0 {
            std::time::Duration::from_millis(15)
        } else {
            std::time::Duration::from_millis(5)
        }
        .min(deadline.saturating_duration_since(now));
        match poll_input_event(wait) {
            Ok(true) => {
                if read_input_event().is_err() {
                    break;
                }
            }
            Ok(false) => break,
            Err(_) => continue,
        }
    }
}

pub(crate) fn detect_terminal_appearance() -> TerminalAppearance {
    std::env::var("MORPHZ_TUI_APPEARANCE")
        .ok()
        .as_deref()
        .and_then(parse_appearance_hint)
        .or_else(|| {
            std::env::var("COLORFGBG")
                .ok()
                .as_deref()
                .and_then(appearance_from_colorfgbg)
        })
        .or_else(system_appearance)
        .unwrap_or(TerminalAppearance::Dark)
}

#[cfg(target_os = "macos")]
fn system_appearance() -> Option<TerminalAppearance> {
    let output = std::process::Command::new("defaults")
        .args(["read", "-g", "AppleInterfaceStyle"])
        .output()
        .ok()?;
    if output.status.success()
        && String::from_utf8_lossy(&output.stdout)
            .trim()
            .eq_ignore_ascii_case("dark")
    {
        Some(TerminalAppearance::Dark)
    } else {
        // On macOS the key is absent while Light appearance is active.
        Some(TerminalAppearance::Light)
    }
}

#[cfg(not(target_os = "macos"))]
fn system_appearance() -> Option<TerminalAppearance> {
    None
}

/// Semantic colors for the terminal UI. Components consume roles instead of
/// choosing their own accents, which keeps the interface coherent as it grows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Theme {
    pub(crate) border_subtle: Color,
    pub(crate) border_strong: Color,
    pub(crate) text_primary: Color,
    pub(crate) text_secondary: Color,
    pub(crate) text_muted: Color,
    pub(crate) brand: Color,
    pub(crate) brand_soft: Color,
    motion_palette: [Color; 3],
    pub(crate) focus: Color,
    pub(crate) tool: Color,
    pub(crate) success: Color,
    pub(crate) warning: Color,
    pub(crate) error: Color,
    pub(crate) surface_subtle: Color,
    pub(crate) surface_elevated: Color,
    pub(crate) surface_code: Color,
    pub(crate) surface_selection: Color,
    pub(crate) surface_diff_add: Color,
    pub(crate) surface_diff_del: Color,
    pub(crate) keycap_bg: Color,
}

impl Theme {
    pub(crate) fn uses_surfaces(&self) -> bool {
        self.surface_subtle != Color::Reset
    }

    pub(crate) fn for_appearance(kind: TuiTheme, appearance: TerminalAppearance) -> Self {
        let terminal_native = Self {
            // Named ANSI colors are resolved by the user's terminal theme.
            // System and NoColor keep all surfaces transparent.
            border_subtle: Color::DarkGray,
            border_strong: Color::Gray,
            text_primary: Color::Reset,
            text_secondary: Color::Reset,
            text_muted: Color::DarkGray,
            brand: Color::Reset,
            brand_soft: Color::Cyan,
            motion_palette: [Color::Cyan, Color::Reset, Color::DarkGray],
            focus: Color::Reset,
            tool: Color::Cyan,
            success: Color::Green,
            warning: Color::Yellow,
            error: Color::Red,
            surface_subtle: Color::Reset,
            surface_elevated: Color::Reset,
            surface_code: Color::Reset,
            surface_selection: Color::Reset,
            surface_diff_add: Color::Reset,
            surface_diff_del: Color::Reset,
            keycap_bg: Color::Reset,
        };
        // Text uses the terminal's default foreground so it remains readable
        // even when a terminal theme differs from the OS appearance. The
        // neutral graphite-slate surfaces and accents mirror Morphz Studio.
        let dashboard = match appearance {
            TerminalAppearance::Dark => Self {
                border_subtle: Color::Rgb(50, 52, 60),
                border_strong: Color::Rgb(78, 82, 94),
                text_primary: Color::Reset,
                text_secondary: Color::Rgb(198, 200, 208),
                text_muted: Color::Rgb(138, 142, 154),
                brand: Color::Rgb(165, 140, 255),
                brand_soft: Color::Rgb(186, 168, 246),
                motion_palette: [
                    Color::Rgb(165, 140, 255),
                    Color::Rgb(208, 194, 255),
                    Color::Rgb(116, 94, 198),
                ],
                focus: Color::Rgb(165, 140, 255),
                tool: Color::Rgb(110, 198, 210),
                success: Color::Rgb(106, 212, 142),
                warning: Color::Rgb(240, 184, 109),
                error: Color::Rgb(244, 126, 134),
                surface_subtle: Color::Rgb(30, 31, 36),
                surface_elevated: Color::Rgb(35, 37, 43),
                surface_code: Color::Rgb(27, 29, 34),
                surface_selection: Color::Rgb(42, 38, 58),
                surface_diff_add: Color::Rgb(26, 42, 33),
                surface_diff_del: Color::Rgb(48, 28, 32),
                keycap_bg: Color::Rgb(42, 44, 52),
            },
            TerminalAppearance::Light => Self {
                border_subtle: Color::Rgb(214, 216, 222),
                border_strong: Color::Rgb(164, 168, 178),
                text_primary: Color::Reset,
                text_secondary: Color::Rgb(74, 74, 82),
                text_muted: Color::Rgb(116, 118, 128),
                brand: Color::Rgb(103, 72, 194),
                brand_soft: Color::Rgb(124, 96, 204),
                motion_palette: [
                    Color::Rgb(103, 72, 194),
                    Color::Rgb(138, 110, 222),
                    Color::Rgb(80, 56, 154),
                ],
                focus: Color::Rgb(103, 72, 194),
                tool: Color::Rgb(15, 123, 136),
                success: Color::Rgb(24, 125, 61),
                warning: Color::Rgb(148, 86, 18),
                error: Color::Rgb(192, 54, 66),
                surface_subtle: Color::Rgb(243, 244, 247),
                surface_elevated: Color::Rgb(248, 248, 251),
                surface_code: Color::Rgb(239, 241, 245),
                surface_selection: Color::Rgb(235, 232, 248),
                surface_diff_add: Color::Rgb(228, 246, 234),
                surface_diff_del: Color::Rgb(250, 232, 234),
                keycap_bg: Color::Rgb(232, 234, 240),
            },
        };
        match kind {
            // "system" intentionally resolves to the conservative terminal-
            // native palette. It remains stable across light/dark themes.
            TuiTheme::System => terminal_native,
            TuiTheme::Iris => dashboard,
            TuiTheme::Cyan => match appearance {
                TerminalAppearance::Dark => Self {
                    brand: Color::Rgb(86, 208, 222),
                    brand_soft: Color::Rgb(126, 212, 222),
                    motion_palette: [
                        Color::Rgb(86, 208, 222),
                        Color::Rgb(156, 234, 242),
                        Color::Rgb(48, 146, 160),
                    ],
                    focus: Color::Rgb(86, 208, 222),
                    surface_selection: Color::Rgb(32, 49, 54),
                    ..dashboard
                },
                TerminalAppearance::Light => Self {
                    brand: Color::Rgb(8, 124, 138),
                    brand_soft: Color::Rgb(26, 138, 150),
                    motion_palette: [
                        Color::Rgb(8, 124, 138),
                        Color::Rgb(34, 158, 172),
                        Color::Rgb(62, 124, 134),
                    ],
                    focus: Color::Rgb(8, 124, 138),
                    surface_selection: Color::Rgb(226, 241, 244),
                    ..dashboard
                },
            },
            TuiTheme::Coral => match appearance {
                TerminalAppearance::Dark => Self {
                    brand: Color::Rgb(240, 138, 126),
                    brand_soft: Color::Rgb(242, 164, 154),
                    motion_palette: [
                        Color::Rgb(240, 138, 126),
                        Color::Rgb(255, 186, 178),
                        Color::Rgb(184, 96, 88),
                    ],
                    focus: Color::Rgb(240, 138, 126),
                    surface_selection: Color::Rgb(54, 38, 40),
                    ..dashboard
                },
                TerminalAppearance::Light => Self {
                    brand: Color::Rgb(184, 71, 61),
                    brand_soft: Color::Rgb(196, 94, 84),
                    motion_palette: [
                        Color::Rgb(184, 71, 61),
                        Color::Rgb(212, 102, 92),
                        Color::Rgb(144, 54, 46),
                    ],
                    focus: Color::Rgb(184, 71, 61),
                    surface_selection: Color::Rgb(248, 234, 232),
                    ..dashboard
                },
            },
            TuiTheme::Mono => match appearance {
                TerminalAppearance::Dark => Self {
                    brand: Color::Rgb(210, 211, 218),
                    brand_soft: Color::Rgb(182, 184, 194),
                    motion_palette: [
                        Color::Rgb(210, 211, 218),
                        Color::Rgb(244, 244, 248),
                        Color::Rgb(138, 140, 152),
                    ],
                    focus: Color::Rgb(210, 211, 218),
                    surface_selection: Color::Rgb(44, 46, 52),
                    ..dashboard
                },
                TerminalAppearance::Light => Self {
                    brand: Color::Rgb(57, 55, 64),
                    brand_soft: Color::Rgb(90, 88, 98),
                    motion_palette: [
                        Color::Rgb(57, 55, 64),
                        Color::Rgb(24, 24, 28),
                        Color::Rgb(114, 112, 124),
                    ],
                    focus: Color::Rgb(57, 55, 64),
                    surface_selection: Color::Rgb(234, 235, 240),
                    ..dashboard
                },
            },
            TuiTheme::NoColor => Self {
                border_subtle: Color::Reset,
                border_strong: Color::Reset,
                text_muted: Color::Reset,
                brand_soft: Color::Reset,
                motion_palette: [Color::Reset; 3],
                tool: Color::Reset,
                success: Color::Reset,
                warning: Color::Reset,
                error: Color::Reset,
                ..terminal_native
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    User,
    Reasoning,
    Assistant,
    Coordination,
    Progress,
    Tool,
    System,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UiView {
    Conversation,
    Tasks,
    Mind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UiFocus {
    Content,
    Composer,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ControlAction {
    ShowHelp,
    ShowConversation,
    ShowTasks,
    ShowMind,
    ShowSessions,
    ShowObjectives,
    ShowTools,
    ShowExecutionJobs,
    ShowDelegations,
    InspectContext,
    OpenShell,
    SetToolDetails(bool),
    SetReasoningDetails(bool),
    CycleTheme,
    SetTheme(TuiTheme),
    SetModel(String),
    SetReasoningEffort(Option<ReasoningEffort>),
    SetPermissionMode(PermissionMode),
    CancelEvaluation,
    ClearView,
    Quit,
}

#[derive(Debug, Clone)]
struct ControlItem {
    action: ControlAction,
    command: String,
    label: String,
    description: String,
    shortcut: Option<&'static str>,
    enabled: bool,
    disabled_reason: Option<String>,
}

#[derive(Debug, Clone)]
struct InfoPanel {
    title: String,
    body: String,
    formatted_sexpr: bool,
}

impl ControlItem {
    fn new(
        action: ControlAction,
        command: impl Into<String>,
        label: impl Into<String>,
        description: impl Into<String>,
        shortcut: Option<&'static str>,
    ) -> Self {
        Self {
            action,
            command: command.into(),
            label: label.into(),
            description: description.into(),
            shortcut,
            enabled: true,
            disabled_reason: None,
        }
    }

    fn enabled_if(mut self, enabled: bool, disabled_reason: impl Into<String>) -> Self {
        self.enabled = enabled;
        if !enabled {
            self.disabled_reason = Some(disabled_reason.into());
        }
        self
    }

    fn searchable_text(&self) -> String {
        format!("{} {} {}", self.command, self.label, self.description).to_lowercase()
    }
}

fn control_item_matches(item: &ControlItem, query: &str) -> bool {
    let searchable = item.searchable_text();
    query
        .to_lowercase()
        .split_whitespace()
        .all(|term| searchable.contains(term) || is_subsequence(term, &searchable))
}

fn control_match_rank(item: &ControlItem, query: &str) -> u8 {
    let query = query.to_lowercase();
    let command = item.command.to_lowercase();
    let label = item.label.to_lowercase();
    if command == query || label == query {
        0
    } else if command.starts_with(&query) || label.starts_with(&query) {
        1
    } else if command.contains(&query) || label.contains(&query) {
        2
    } else {
        3
    }
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut chars = needle.chars();
    let mut next = chars.next();
    for character in haystack.chars() {
        if next == Some(character) {
            next = chars.next();
            if next.is_none() {
                return true;
            }
        }
    }
    next.is_none()
}

#[derive(Debug, Clone)]
struct TranscriptEntry {
    kind: EntryKind,
    body: String,
    detail: Option<String>,
    source_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct LiveToolCall {
    name: String,
    arguments: String,
    completed: bool,
}

#[derive(Debug, Clone)]
struct LiveAttempt {
    activation_id: String,
    thread_id: Option<String>,
    thread_kind: String,
    reasoning_summary: String,
    text: String,
    tools: BTreeMap<usize, LiveToolCall>,
    reasoning_summary_persisted: bool,
    completed: bool,
}

impl LiveAttempt {
    fn new(activation_id: String, thread_kind: String) -> Self {
        Self {
            activation_id,
            thread_id: None,
            thread_kind,
            reasoning_summary: String::new(),
            text: String::new(),
            tools: BTreeMap::new(),
            reasoning_summary_persisted: false,
            completed: false,
        }
    }

    fn is_conversation(&self) -> bool {
        is_conversation_thread_kind(&self.thread_kind)
    }
}

fn is_conversation_thread_kind(thread_kind: &str) -> bool {
    matches!(thread_kind, "dialogue_turn" | "delivery")
}

#[derive(Debug)]
struct Composer {
    chars: Vec<char>,
    cursor: usize,
}

impl Composer {
    fn new() -> Self {
        Self {
            chars: Vec::new(),
            cursor: 0,
        }
    }

    fn text(&self) -> String {
        self.chars.iter().collect()
    }

    fn insert(&mut self, value: char) {
        self.chars.insert(self.cursor, value);
        self.cursor += 1;
    }

    fn insert_str(&mut self, value: &str) {
        let normalized = value.replace("\r\n", "\n").replace('\r', "\n");
        for character in normalized.chars() {
            if character == '\t' {
                for _ in 0..4 {
                    self.insert(' ');
                }
            } else if character == '\n' || !character.is_control() {
                self.insert(character);
            }
        }
    }

    fn prev_grapheme_cursor(&self) -> usize {
        if self.cursor == 0 {
            return 0;
        }
        let prefix: String = self.chars[..self.cursor].iter().collect();
        let last_len = grapheme_clusters(&prefix)
            .into_iter()
            .last()
            .map(|cluster| cluster.chars().count())
            .unwrap_or(1);
        self.cursor.saturating_sub(last_len)
    }

    fn next_grapheme_cursor(&self) -> usize {
        if self.cursor >= self.chars.len() {
            return self.chars.len();
        }
        let suffix: String = self.chars[self.cursor..].iter().collect();
        let next_len = grapheme_clusters(&suffix)
            .into_iter()
            .next()
            .map(|cluster| cluster.chars().count())
            .unwrap_or(1);
        (self.cursor + next_len).min(self.chars.len())
    }

    fn move_left(&mut self) {
        self.cursor = self.prev_grapheme_cursor();
    }

    fn move_right(&mut self) {
        self.cursor = self.next_grapheme_cursor();
    }

    fn move_home(&mut self) {
        self.cursor = 0;
    }

    fn move_end(&mut self) {
        self.cursor = self.chars.len();
    }

    fn backspace(&mut self) {
        if self.cursor > 0 {
            let prev = self.prev_grapheme_cursor();
            self.chars.drain(prev..self.cursor);
            self.cursor = prev;
        }
    }

    fn delete(&mut self) {
        if self.cursor < self.chars.len() {
            let next = self.next_grapheme_cursor();
            self.chars.drain(self.cursor..next);
        }
    }

    fn take_trimmed(&mut self) -> String {
        let value = self.text().trim().to_string();
        self.chars.clear();
        self.cursor = 0;
        value
    }

    fn clear(&mut self) {
        self.chars.clear();
        self.cursor = 0;
    }

    fn row_col(&self) -> (usize, usize) {
        let mut row = 0usize;
        let mut line_start = 0usize;
        for (idx, character) in self.chars.iter().take(self.cursor).enumerate() {
            if *character == '\n' {
                row += 1;
                line_start = idx + 1;
            }
        }
        let line: String = self.chars[line_start..self.cursor].iter().collect();
        (row, display_width(&line))
    }

    fn move_vertical(&mut self, delta: isize) {
        if delta == 0 || self.chars.is_empty() {
            return;
        }
        let mut line_starts = vec![0usize];
        for (idx, ch) in self.chars.iter().enumerate() {
            if *ch == '\n' {
                line_starts.push(idx + 1);
            }
        }
        let (row, target_col) = self.row_col();
        let next_row = if delta.is_negative() {
            row.saturating_sub(delta.unsigned_abs())
        } else {
            row.saturating_add(delta as usize)
                .min(line_starts.len() - 1)
        };
        if next_row == row {
            return;
        }
        let line_start = line_starts[next_row];
        let line_end = line_starts
            .get(next_row + 1)
            .map(|next| next - 1)
            .unwrap_or(self.chars.len());
        let line_str: String = self.chars[line_start..line_end].iter().collect();
        let mut col = 0usize;
        let mut new_cursor = line_start;
        for cluster in grapheme_clusters(&line_str) {
            let w = display_width(cluster);
            if col + w > target_col {
                break;
            }
            col += w;
            new_cursor += cluster.chars().count();
        }
        self.cursor = new_cursor;
    }
}

#[derive(Debug, Clone)]
struct PendingApproval {
    id: String,
    thread_id: Option<String>,
    activation_id: Option<String>,
    text: String,
    requested_scope: String,
    available_scopes: Vec<ApprovalScope>,
    tool_label: Option<String>,
    command_preview: Option<String>,
    capabilities: Vec<String>,
    escalated_note: Option<String>,
    error_notice: Option<String>,
}

impl PendingApproval {
    #[cfg(test)]
    fn simple(
        id: impl Into<String>,
        text: impl Into<String>,
        requested_scope: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            thread_id: None,
            activation_id: None,
            text: text.into(),
            requested_scope: requested_scope.into(),
            available_scopes: vec![
                ApprovalScope::Once,
                ApprovalScope::Thread,
                ApprovalScope::Objective,
                ApprovalScope::Session,
            ],
            tool_label: None,
            command_preview: None,
            capabilities: Vec::new(),
            escalated_note: None,
            error_notice: None,
        }
    }

    fn allows_scope(&self, scope: ApprovalScope) -> bool {
        scope == ApprovalScope::Once || self.available_scopes.contains(&scope)
    }

    fn from_payload(payload: &serde_json::Map<String, Value>, locale: Locale) -> Self {
        let id = payload
            .get("approval_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let justification = payload
            .get("justification")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);
        let text = justification.unwrap_or_else(|| {
            let raw = payload
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| {
                    locale.text(
                        "This permission request needs your decision",
                        "这项权限请求需要你做出决定",
                    )
                });
            strip_approval_request_prefix(raw, &id)
        });
        let requested_scope = payload
            .get("approval_scope")
            .and_then(Value::as_str)
            .unwrap_or("thread")
            .to_string();
        let available_scopes = payload
            .get("available_scopes")
            .and_then(|value| serde_json::from_value::<Vec<ApprovalScope>>(value.clone()).ok())
            .filter(|scopes| !scopes.is_empty())
            .unwrap_or_else(|| {
                vec![
                    ApprovalScope::Once,
                    ApprovalScope::Thread,
                    ApprovalScope::Objective,
                    ApprovalScope::Session,
                ]
            });
        let tool_label = payload
            .get("tool_name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .map(|name| tool_title(name, locale).to_string());
        let command_preview = payload.get("action").and_then(|action| {
            action
                .get("command")
                .and_then(Value::as_str)
                .map(compact_command_preview)
                .filter(|preview| !preview.is_empty())
                .or_else(|| {
                    let operation = action.get("operation").and_then(Value::as_str);
                    let target = action.get("target").and_then(Value::as_str);
                    match (operation, target) {
                        (Some(op), Some(target)) => {
                            Some(truncate_display_width(&format!("{op} · {target}"), 64))
                        }
                        (Some(op), None) => Some(truncate_display_width(op, 64)),
                        _ => None,
                    }
                })
        });
        let capabilities = payload
            .get("requested")
            .and_then(|value| serde_json::from_value::<CapabilityDelta>(value.clone()).ok())
            .map(|delta| format_capability_delta_summary(&delta, locale))
            .unwrap_or_default();
        let thread_id = payload
            .get("thread_id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);
        let activation_id = payload
            .get("activation_id")
            .and_then(Value::as_str)
            .or_else(|| payload.get("attempt_id").and_then(Value::as_str))
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);
        Self {
            id,
            thread_id,
            activation_id,
            text,
            requested_scope,
            available_scopes,
            tool_label,
            command_preview,
            capabilities,
            escalated_note: None,
            error_notice: None,
        }
    }

    fn from_session_view(view: &SessionApprovalView, locale: Locale) -> Self {
        let text = {
            let trimmed = view.justification.trim();
            if trimmed.is_empty() {
                locale
                    .text(
                        "This permission request needs your decision",
                        "这项权限请求需要你做出决定",
                    )
                    .to_string()
            } else {
                trimmed.to_string()
            }
        };
        let (tool_label, command_preview) = match &view.action {
            ApprovalAction::Shell { command, .. } => {
                let preview = compact_command_preview(command);
                (
                    Some(tool_title("exec", locale).to_string()),
                    (!preview.is_empty()).then_some(preview),
                )
            }
            ApprovalAction::ToolOperation {
                tool,
                operation,
                target,
            } => {
                let preview = match target {
                    Some(path) => {
                        truncate_display_width(&format!("{operation} · {}", path.display()), 64)
                    }
                    None => truncate_display_width(operation, 64),
                };
                (Some(tool_title(tool, locale).to_string()), Some(preview))
            }
        };
        Self {
            id: view.id.clone(),
            thread_id: None,
            activation_id: None,
            text,
            requested_scope: view.requested_scope.as_str().to_string(),
            available_scopes: view.available_scopes.clone(),
            tool_label,
            command_preview,
            capabilities: format_capability_delta_summary(&view.requested, locale),
            escalated_note: None,
            error_notice: None,
        }
    }
}

fn strip_approval_request_prefix(raw: &str, approval_id: &str) -> String {
    let trimmed = raw.trim();
    if !approval_id.is_empty() {
        let exact = format!("Approval request {approval_id} is awaiting a decision:");
        if let Some(rest) = trimmed.strip_prefix(&exact) {
            let rest = rest.trim();
            if !rest.is_empty() {
                return rest.to_string();
            }
        }
    }
    if let Some(after_prefix) = trimmed.strip_prefix("Approval request ") {
        if let Some((_, rest)) = after_prefix.split_once("is awaiting a decision:") {
            let rest = rest.trim();
            if !rest.is_empty() {
                return rest.to_string();
            }
        }
    }
    trimmed.to_string()
}

fn compact_command_preview(command: &str) -> String {
    let non_empty: Vec<&str> = command
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let Some(first) = non_empty.first() else {
        return String::new();
    };
    let preview = truncate_display_width(first, 60);
    if non_empty.len() > 1 && !preview.ends_with('…') {
        format!("{preview} …")
    } else {
        preview
    }
}

fn format_capability_delta_summary(delta: &CapabilityDelta, locale: Locale) -> Vec<String> {
    let mut items = Vec::new();
    for root in &delta.write_roots {
        items.push(if locale.is_chinese() {
            format!("写入 {}", root.display())
        } else {
            format!("write {}", root.display())
        });
    }
    for root in &delta.read_roots {
        items.push(if locale.is_chinese() {
            format!("读取 {}", root.display())
        } else {
            format!("read {}", root.display())
        });
    }
    if delta.network {
        items.push(locale.text("network", "访问网络").to_string());
    }
    for env_key in &delta.secret_env {
        items.push(if locale.is_chinese() {
            format!("环境变量 {env_key}")
        } else {
            format!("env {env_key}")
        });
    }
    items
}

#[derive(Debug)]
struct UiState {
    locale: Locale,
    agent_id: String,
    context_id: String,
    session_id: String,
    session_title: Option<String>,
    model: String,
    permission_mode: PermissionMode,
    working_directory: String,
    entries: Vec<TranscriptEntry>,
    composer: Composer,
    live_attempts: BTreeMap<String, LiveAttempt>,
    settled_attempt_ids: RecentTuiEventIds,
    settled_activation_ids: RecentTuiEventIds,
    retryable_attempt_ids: RecentTuiEventIds,
    status: String,
    context_status: String,
    objectives: Vec<ObjectiveRecord>,
    context_view: Option<ContextView>,
    delegations: Vec<DelegationRecord>,
    sessions: Vec<SessionRecord>,
    session_selection: usize,
    session_next_cursor: Option<String>,
    session_drafts: BTreeMap<String, String>,
    model_options: Vec<InferenceModelOption>,
    tool_names: Vec<String>,
    active_view: UiView,
    focus: UiFocus,
    selected_objective_id: Option<String>,
    selected_frame_id: Option<String>,
    view_scroll: u16,
    busy: bool,
    follow_tail: bool,
    scroll: u16,
    max_scroll: u16,
    last_transcript_width: u16,
    spinner: usize,
    pending_approval: Option<PendingApproval>,
    approval_scroll: u16,
    auto_reviewing_approvals: BTreeMap<String, PendingApproval>,
    show_help: bool,
    help_scroll: u16,
    show_tool_details: bool,
    show_reasoning_details: bool,
    show_task_diagnostics: bool,
    show_objectives: bool,
    show_sessions: bool,
    show_control: bool,
    control_input: Composer,
    control_selection: usize,
    control_feedback: Option<String>,
    info_panel: Option<InfoPanel>,
    info_scroll: u16,
    objective_scroll: u16,
    last_split_left_area: Option<Rect>,
    keyboard_enhancement_enabled: bool,
    cancel_confirmation_armed: bool,
    appearance: TerminalAppearance,
    theme_kind: TuiTheme,
    theme: Theme,
}

impl UiState {
    fn tr(&self, english: &'static str, chinese: &'static str) -> &'static str {
        self.locale.text(english, chinese)
    }

    fn tagline(&self) -> &'static str {
        self.locale
            .text(MORPHZ_MACHINE_NAME_EN, MORPHZ_MACHINE_NAME_ZH)
    }

    fn new(runtime: &MorphzRuntime, session: &SessionHandle) -> Self {
        let configured_theme = runtime.config().tui.theme;
        let theme_kind = if std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty()) {
            TuiTheme::NoColor
        } else {
            configured_theme
        };
        let appearance = detect_terminal_appearance();
        let locale = runtime.config().ui.language.resolve();
        Self {
            locale,
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: session.id().to_string(),
            session_title: None,
            model: runtime.model(),
            permission_mode: runtime.config().permissions.effective_mode(),
            working_directory: display_working_directory(),
            entries: Vec::new(),
            composer: Composer::new(),
            live_attempts: BTreeMap::new(),
            settled_attempt_ids: RecentTuiEventIds::default(),
            settled_activation_ids: RecentTuiEventIds::default(),
            retryable_attempt_ids: RecentTuiEventIds::default(),
            status: locale.text("ready", "就绪").to_string(),
            context_status: locale.text("Context loading", "上下文正在加载").to_string(),
            objectives: Vec::new(),
            context_view: None,
            delegations: Vec::new(),
            sessions: Vec::new(),
            session_selection: 0,
            session_next_cursor: None,
            session_drafts: BTreeMap::new(),
            model_options: Vec::new(),
            tool_names: runtime.tool_names(),
            active_view: UiView::Conversation,
            focus: UiFocus::Composer,
            selected_objective_id: None,
            selected_frame_id: None,
            view_scroll: 0,
            busy: false,
            follow_tail: true,
            scroll: 0,
            max_scroll: 0,
            last_transcript_width: 80,
            spinner: 0,
            pending_approval: None,
            approval_scroll: 0,
            auto_reviewing_approvals: BTreeMap::new(),
            show_help: false,
            help_scroll: 0,
            show_tool_details: false,
            show_reasoning_details: false,
            show_task_diagnostics: false,
            show_objectives: false,
            show_sessions: false,
            show_control: false,
            control_input: Composer::new(),
            control_selection: 0,
            control_feedback: None,
            info_panel: None,
            info_scroll: 0,
            objective_scroll: 0,
            last_split_left_area: None,
            keyboard_enhancement_enabled: false,
            cancel_confirmation_armed: false,
            appearance,
            theme_kind,
            theme: Theme::for_appearance(theme_kind, appearance),
        }
    }

    fn set_theme(&mut self, theme_kind: TuiTheme) {
        self.theme_kind = theme_kind;
        self.theme = Theme::for_appearance(theme_kind, self.appearance);
    }

    fn set_appearance(&mut self, appearance: TerminalAppearance) {
        self.appearance = appearance;
        self.theme = Theme::for_appearance(self.theme_kind, appearance);
    }

    fn cycle_theme(&mut self) -> TuiTheme {
        let next = self.next_theme();
        self.set_theme(next);
        next
    }

    fn next_theme(&self) -> TuiTheme {
        match self.theme_kind {
            TuiTheme::Cyan => TuiTheme::Iris,
            TuiTheme::Iris => TuiTheme::Coral,
            TuiTheme::Coral => TuiTheme::Mono,
            TuiTheme::Mono => TuiTheme::Cyan,
            TuiTheme::System | TuiTheme::NoColor => TuiTheme::Cyan,
        }
    }

    fn close_nonapproval_overlays(&mut self) {
        self.show_help = false;
        self.help_scroll = 0;
        self.show_objectives = false;
        self.show_sessions = false;
        self.show_control = false;
        self.info_panel = None;
    }

    fn open_control(&mut self) {
        self.close_nonapproval_overlays();
        self.show_control = true;
        self.control_input.clear();
        self.control_selection = 0;
        self.control_feedback = None;
    }

    fn close_control(&mut self) {
        self.show_control = false;
        self.control_input.clear();
        self.control_selection = 0;
        self.control_feedback = None;
    }

    fn show_info_panel(&mut self, title: impl Into<String>, body: impl Into<String>) {
        self.close_nonapproval_overlays();
        self.info_panel = Some(InfoPanel {
            title: title.into(),
            body: body.into(),
            formatted_sexpr: false,
        });
        self.info_scroll = 0;
    }

    fn show_sexpr_panel(&mut self, title: impl Into<String>, body: impl Into<String>) {
        self.close_nonapproval_overlays();
        self.info_panel = Some(InfoPanel {
            title: title.into(),
            body: body.into(),
            formatted_sexpr: true,
        });
        self.info_scroll = 0;
    }

    fn control_items(&self) -> Vec<ControlItem> {
        let mut items = vec![
            ControlItem::new(
                ControlAction::ShowHelp,
                "help",
                self.tr("Show keyboard help", "查看键盘帮助"),
                self.tr(
                    "Open the localized shortcut and interaction reference.",
                    "打开本地化的快捷键与交互说明。",
                ),
                Some("?"),
            ),
            ControlItem::new(
                ControlAction::ShowConversation,
                "view conversation",
                self.tr("Open Conversation", "打开对话"),
                self.tr("Return to the conversational input and transcript.", "返回对话输入与消息流。"),
                Some("Esc"),
            ),
            ControlItem::new(
                ControlAction::ShowTasks,
                "view tasks",
                self.tr("Open Tasks", "打开任务"),
                self.tr("Inspect active Objectives and Runtime work.", "查看活跃目标与 Runtime 工作。"),
                Some("Ctrl+T"),
            ),
            ControlItem::new(
                ControlAction::ShowMind,
                "view mind",
                self.tr("Open Mind", "打开认知"),
                self.tr("Inspect selectable Mind Frames and provenance.", "查看可选择的认知帧及其来源。"),
                Some("Ctrl+K"),
            ),
            ControlItem::new(
                ControlAction::ShowSessions,
                "session list",
                self.tr("Switch Session", "切换会话"),
                self.tr("Open the authorized active Session directory.", "打开已授权的活跃会话目录。"),
                Some("Ctrl+G"),
            ),
            ControlItem::new(
                ControlAction::ShowObjectives,
                "objective list",
                self.tr("Inspect Objectives", "查看目标"),
                self.tr("Open the current Context Objective lifecycle view.", "打开当前 Context 的目标生命周期视图。"),
                Some("Ctrl+O"),
            ),
            ControlItem::new(
                ControlAction::ShowTools,
                "tool list",
                self.tr("List available tools", "列出可用工具"),
                self.tr("Show every tool currently exposed by Runtime.", "显示 Runtime 当前暴露的全部工具。"),
                None,
            )
            .enabled_if(
                !self.tool_names.is_empty(),
                self.tr("Runtime currently exposes no tools.", "Runtime 当前没有暴露工具。"),
            ),
            ControlItem::new(
                ControlAction::ShowDelegations,
                "delegation list",
                self.tr("List delegations", "列出委派"),
                self.tr("Show subagent delegations without mixing them with Execution Jobs.", "显示子代理委派，不与 Execution Job 混用。"),
                None,
            ),
            ControlItem::new(
                ControlAction::ShowExecutionJobs,
                "execution job list",
                self.tr("List Execution Jobs", "列出执行任务"),
                self.tr(
                    "Show Runtime-managed background process jobs for the current Context.",
                    "显示当前 Context 中由 Runtime 托管的后台进程任务。",
                ),
                None,
            ),
            ControlItem::new(
                ControlAction::InspectContext,
                "context inspect",
                self.tr("Inspect Context", "检查 Context"),
                self.tr("Open the formatted current Context encoding outside the dialogue stream.", "在对话流之外打开格式化的当前 Context 编码。"),
                None,
            ),
            ControlItem::new(
                ControlAction::OpenShell,
                "shell open",
                self.tr("Open embedded Shell", "打开内嵌终端"),
                self.tr("Enter the persistent PTY. Ctrl+] returns to Morphz.", "进入持久 PTY；按 Ctrl+] 返回 Morphz。"),
                None,
            ),
            ControlItem::new(
                ControlAction::SetToolDetails(!self.show_tool_details),
                if self.show_tool_details {
                    "tool details off"
                } else {
                    "tool details on"
                },
                if self.show_tool_details {
                    self.tr("Hide raw tool details", "收起工具原始详情")
                } else {
                    self.tr("Show raw tool details", "展开工具原始详情")
                },
                self.tr("Change presentation only; no dialogue Event is created.", "仅改变显示，不创建对话 Event。"),
                None,
            ),
            ControlItem::new(
                ControlAction::SetReasoningDetails(!self.show_reasoning_details),
                if self.show_reasoning_details {
                    "reasoning details off"
                } else {
                    "reasoning details on"
                },
                if self.show_reasoning_details {
                    self.tr("Hide reasoning summaries", "收起推理摘要")
                } else {
                    self.tr("Show reasoning summaries", "展开推理摘要")
                },
                self.tr("Change presentation only; no dialogue Event is created.", "仅改变显示，不创建对话 Event。"),
                Some("Ctrl+R"),
            ),
            ControlItem::new(
                ControlAction::CancelEvaluation,
                "runtime cancel",
                self.tr("Cancel current evaluation", "取消当前求值"),
                self.tr("Cancel only the active Session evaluation; background work keeps its lifecycle.", "只取消当前 Session 求值；后台工作保持自身生命周期。"),
                Some("Ctrl+C"),
            )
            .enabled_if(
                self.busy,
                self.tr("There is no active evaluation to cancel.", "当前没有可取消的求值。"),
            ),
            ControlItem::new(
                ControlAction::ClearView,
                "view clear",
                self.tr("Clear local transcript view", "清空本地对话显示"),
                self.tr("Clear transient presentation only; durable Session history is unchanged.", "只清空临时显示；持久化 Session 历史不变。"),
                None,
            ),
            ControlItem::new(
                ControlAction::Quit,
                "app quit",
                self.tr("Quit Morphz TUI", "退出 Morphz TUI"),
                self.tr("Leave the terminal client without cancelling durable background work.", "退出终端客户端，不取消持久后台工作。"),
                Some("Ctrl+D"),
            ),
            ControlItem::new(
                ControlAction::CycleTheme,
                "theme cycle",
                self.tr("Cycle terminal theme", "循环切换终端主题"),
                self.tr(
                    "Advance to the next terminal theme without creating a dialogue Event.",
                    "切换到下一个终端主题，不创建对话 Event。",
                ),
                Some(THEME_CYCLE_KEY_LABEL),
            ),
        ];

        for theme in [
            TuiTheme::System,
            TuiTheme::Cyan,
            TuiTheme::Iris,
            TuiTheme::Coral,
            TuiTheme::Mono,
            TuiTheme::NoColor,
        ] {
            items.push(ControlItem::new(
                ControlAction::SetTheme(theme),
                format!("theme set {}", theme.as_str()),
                if self.locale.is_chinese() {
                    format!("切换主题 · {}", theme.as_str())
                } else {
                    format!("Set theme · {}", theme.as_str())
                },
                if theme == self.theme_kind {
                    self.tr("Current terminal theme.", "当前终端主题。")
                } else {
                    self.tr(
                        "Apply this theme for the current terminal session.",
                        "为当前终端会话应用此主题。",
                    )
                },
                None,
            ));
        }

        if self.model_options.is_empty() {
            items.push(
                ControlItem::new(
                    ControlAction::SetModel(String::new()),
                    "model select",
                    self.tr("Select model", "选择模型"),
                    self.tr(
                        "Select an enabled inference model route.",
                        "选择已启用的推理模型路由。",
                    ),
                    None,
                )
                .enabled_if(
                    false,
                    self.tr(
                        "No enabled model is currently available.",
                        "当前没有已启用的可用模型。",
                    ),
                ),
            );
        } else {
            for option in &self.model_options {
                items.push(ControlItem::new(
                    ControlAction::SetModel(option.id.clone()),
                    format!("model select {}", option.id),
                    if self.locale.is_chinese() {
                        format!("选择模型 · {}", option.label)
                    } else {
                        format!("Select model · {}", option.label)
                    },
                    if option.id == self.model {
                        self.tr("Current model route.", "当前模型路由。")
                    } else {
                        self.tr(
                            "Bind this model route to subsequent evaluations in the current Session.",
                            "当前会话的后续求值使用此模型路由。",
                        )
                    },
                    None,
                ));
            }
        }

        items.push(ControlItem::new(
            ControlAction::SetReasoningEffort(None),
            "reasoning effort default",
            self.tr("Use provider-default reasoning", "使用服务默认推理强度"),
            self.tr(
                "Omit the reasoning field and preserve the provider default.",
                "省略推理字段并保留服务默认值。",
            ),
            None,
        ));
        for permission_mode in [
            PermissionMode::AutoReview,
            PermissionMode::RequestApproval,
            PermissionMode::FullAccess,
        ] {
            let (label_en, label_zh, description_en, description_zh) = match permission_mode {
                PermissionMode::AutoReview => (
                    "Permissions · Auto Approval",
                    "权限 · 自动审批",
                    "Use the native Workspace sandbox and automatically review requests for capabilities outside it.",
                    "使用原生工作区沙箱，并自动评审超出边界的能力请求。",
                ),
                PermissionMode::RequestApproval => (
                    "Permissions · Request Approval",
                    "权限 · 请求审批",
                    "Use the native Workspace sandbox and ask you before granting capabilities outside it.",
                    "使用原生工作区沙箱，并在授予超出边界的能力前请求人工审批。",
                ),
                PermissionMode::FullAccess => (
                    "Permissions · Full Access",
                    "权限 · 完全访问",
                    "Allow subsequent tool work beyond Workspace and operating-system sandbox boundaries without approval.",
                    "允许随后开始的工具工作无需审批即可越过工作区和操作系统沙箱边界。",
                ),
                PermissionMode::Custom => unreachable!("custom is not a Session permission preset"),
            };
            items.push(ControlItem::new(
                ControlAction::SetPermissionMode(permission_mode),
                format!("permissions set {}", permission_mode.as_str()),
                self.tr(label_en, label_zh),
                if permission_mode == self.permission_mode {
                    self.tr("Current Session permission preset.", "当前会话的权限预设。")
                } else {
                    self.tr(description_en, description_zh)
                },
                Some("Shift+Tab"),
            ));
        }
        let supported_efforts = self
            .model_options
            .iter()
            .find(|option| option.id == self.model)
            .and_then(|option| option.supported_reasoning_efforts.as_ref());
        for effort in [
            ReasoningEffort::Off,
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
            ReasoningEffort::XHigh,
            ReasoningEffort::Max,
        ] {
            let native = supported_efforts.map_or(effort != ReasoningEffort::XHigh, |supported| {
                supported.iter().any(|value| value == effort.as_str())
            });
            items.push(
                ControlItem::new(
                    ControlAction::SetReasoningEffort(Some(effort)),
                    format!("reasoning effort {}", effort.as_str()),
                    if self.locale.is_chinese() {
                        format!("设置推理强度 · {}", effort.as_str())
                    } else {
                        format!("Set reasoning effort · {}", effort.as_str())
                    },
                    self.tr(
                        "Apply this native effort to subsequent evaluations.",
                        "后续求值使用此原生推理强度。",
                    ),
                    None,
                )
                .enabled_if(
                    native,
                    self.tr(
                        "The selected model does not expose this native effort.",
                        "当前模型不提供这一原生推理强度。",
                    ),
                ),
            );
        }
        items
    }

    fn filtered_control_items(&self) -> Vec<ControlItem> {
        let query = self.control_input.text();
        let query = query.trim();
        let mut items = self.control_items();
        if query.is_empty() {
            return items;
        }
        items.retain(|item| control_item_matches(item, query));
        items.sort_by_key(|item| control_match_rank(item, query));
        items
    }

    fn reconcile_control_selection(&mut self) {
        let len = self.filtered_control_items().len();
        self.control_selection = self.control_selection.min(len.saturating_sub(1));
    }

    fn set_active_view(&mut self, active_view: UiView) {
        self.active_view = active_view;
        self.focus = if active_view == UiView::Conversation {
            self.last_split_left_area = None;
            UiFocus::Composer
        } else {
            UiFocus::Content
        };
        self.view_scroll = 0;
    }

    fn toggle_secondary_focus(&mut self) {
        if self.active_view == UiView::Conversation {
            self.focus = UiFocus::Composer;
        } else {
            self.focus = match self.focus {
                UiFocus::Content => UiFocus::Composer,
                UiFocus::Composer => UiFocus::Content,
            };
        }
    }

    fn set_sessions(&mut self, mut sessions: Vec<SessionRecord>) {
        sessions.retain(|session| session.status == SessionStatus::Active);
        sessions.sort_by(|left, right| {
            right
                .last_activity_at
                .cmp(&left.last_activity_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        let selected_id = self
            .sessions
            .get(self.session_selection)
            .map(|session| session.id.clone())
            .unwrap_or_else(|| self.session_id.clone());
        self.session_selection = sessions
            .iter()
            .position(|session| session.id == selected_id)
            .or_else(|| {
                sessions
                    .iter()
                    .position(|session| session.id == self.session_id)
            })
            .unwrap_or_default();
        self.sessions = sessions;
    }

    fn selected_session_id(&self) -> Option<&str> {
        self.sessions
            .get(self.session_selection)
            .map(|session| session.id.as_str())
    }

    fn move_session_selection(&mut self, amount: isize) {
        self.session_selection =
            move_selection(self.session_selection, self.sessions.len(), amount);
    }

    fn reconcile_content_selections(&mut self) {
        let active_objective_ids = self
            .objectives
            .iter()
            .filter(|objective| !objective.status.is_terminal())
            .map(|objective| objective.id.as_str())
            .collect::<Vec<_>>();
        if self
            .selected_objective_id
            .as_deref()
            .is_none_or(|id| !active_objective_ids.contains(&id))
        {
            self.selected_objective_id = active_objective_ids.first().map(|id| (*id).to_string());
        }

        let frame_ids = self
            .context_view
            .as_ref()
            .map(|view| {
                view.state
                    .frames
                    .iter()
                    .map(|frame| frame.id.as_str())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if self
            .selected_frame_id
            .as_deref()
            .is_none_or(|id| !frame_ids.contains(&id))
        {
            self.selected_frame_id = frame_ids.first().map(|id| (*id).to_string());
        }
    }

    fn move_objective_selection(&mut self, amount: isize) {
        let ids = self
            .objectives
            .iter()
            .filter(|objective| !objective.status.is_terminal())
            .map(|objective| objective.id.clone())
            .collect::<Vec<_>>();
        let next = moved_selection_id(self.selected_objective_id.as_deref(), &ids, amount);
        if next != self.selected_objective_id {
            self.selected_objective_id = next;
            if self.last_split_left_area.is_some() {
                self.view_scroll = 0;
            }
        }
    }

    fn move_frame_selection(&mut self, amount: isize) {
        let ids = self
            .context_view
            .as_ref()
            .map(|view| {
                view.state
                    .frames
                    .iter()
                    .map(|frame| frame.id.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let next = moved_selection_id(self.selected_frame_id.as_deref(), &ids, amount);
        if next != self.selected_frame_id {
            self.selected_frame_id = next;
            if self.last_split_left_area.is_some() {
                self.view_scroll = 0;
            }
        }
    }

    fn select_first_content_item(&mut self) {
        match self.active_view {
            UiView::Tasks => self.move_objective_selection(isize::MIN),
            UiView::Mind => self.move_frame_selection(isize::MIN),
            UiView::Conversation => {}
        }
        self.view_scroll = 0;
    }

    fn select_last_content_item(&mut self) {
        match self.active_view {
            UiView::Tasks => self.move_objective_selection(isize::MAX),
            UiView::Mind => self.move_frame_selection(isize::MAX),
            UiView::Conversation => {}
        }
    }

    fn push(&mut self, kind: EntryKind, body: impl Into<String>) {
        let body = body.into();
        if body.trim().is_empty() {
            return;
        }
        self.entries.push(TranscriptEntry {
            kind,
            body,
            detail: None,
            source_id: None,
        });
        self.trim_entries_if_needed();
    }

    fn push_user_message(&mut self, body: impl Into<String>, source_id: Option<String>) -> bool {
        let body = body.into();
        if body.trim().is_empty() {
            return false;
        }
        if let Some(id) = source_id.as_deref() {
            if self.entries.iter().any(|entry| {
                entry.kind == EntryKind::User && entry.source_id.as_deref() == Some(id)
            }) {
                return false;
            }
        }
        self.entries.push(TranscriptEntry {
            kind: EntryKind::User,
            body,
            detail: None,
            source_id,
        });
        self.trim_entries_if_needed();
        true
    }

    fn push_tool(&mut self, body: impl Into<String>, detail: impl Into<String>) {
        let body = body.into();
        if body.trim().is_empty() {
            return;
        }
        self.entries.push(TranscriptEntry {
            kind: EntryKind::Tool,
            body,
            detail: Some(detail.into()),
            source_id: None,
        });
        self.trim_entries_if_needed();
    }

    fn trim_entries_if_needed(&mut self) {
        if self.entries.len() <= 500 {
            return;
        }
        let drop_count = 100.min(self.entries.len());
        if !self.follow_tail {
            let width = self.last_transcript_width.max(1);
            let mut dropped_lines = Vec::new();
            for entry in self.entries.iter().take(drop_count) {
                dropped_lines.extend(self.entry_lines(entry, width, false));
            }
            let visual_dropped = Paragraph::new(dropped_lines)
                .wrap(Wrap { trim: false })
                .line_count(width)
                .min(u16::MAX as usize) as u16;
            self.scroll = self.scroll.saturating_sub(visual_dropped);
        }
        self.entries.drain(..drop_count);
    }

    #[cfg(test)]
    fn begin_request(&mut self, prompt: &str) {
        self.begin_request_with_source(prompt, None);
    }

    fn begin_request_with_source(&mut self, prompt: &str, source_id: Option<String>) {
        self.follow_tail = true;
        self.cancel_confirmation_armed = false;
        self.push_user_message(prompt.to_string(), source_id);
        self.busy = true;
        self.status = self.tr("queued", "已排队").to_string();
    }

    fn update_context(&mut self, view: &ContextView) {
        self.context_id.clone_from(&view.context_id);
        self.objectives = view.objectives.clone();
        let active_objectives = view
            .objectives
            .iter()
            .filter(|objective| objective.status == ObjectiveStatus::Active)
            .count();
        self.context_status = if self.locale.is_chinese() {
            format!(
                "{} · {}/{} · {} 个认知帧 · {}+{} 个会话 · {} 项求值 · {} 个线程组 · {} 个目标",
                localized_pressure(self.locale, &view.pressure.level),
                compact_count(view.pressure.estimated_tokens),
                compact_count(view.pressure.hard_limit),
                view.pressure.active_frames,
                view.session_working_set.full_session_ids.len(),
                view.session_working_set.metadata_only_session_ids.len(),
                view.active_activations.len(),
                view.thread_groups.len(),
                active_objectives
            )
        } else {
            format!(
                "{} · {}/{} · {} frames · {}+{} sessions · {} evaluations · {} thread groups · {} objectives",
                localized_pressure(self.locale, &view.pressure.level),
                compact_count(view.pressure.estimated_tokens),
                compact_count(view.pressure.hard_limit),
                view.pressure.active_frames,
                view.session_working_set.full_session_ids.len(),
                view.session_working_set.metadata_only_session_ids.len(),
                view.active_activations.len(),
                view.thread_groups.len(),
                active_objectives
            )
        };
        self.context_view = Some(view.clone());
        self.reconcile_content_selections();
    }

    fn clear_live_attempt(&mut self, causal_id: &str) -> bool {
        let previous_len = self.live_attempts.len();
        self.live_attempts.retain(|attempt_id, attempt| {
            attempt_id != causal_id && attempt.activation_id != causal_id
        });
        previous_len != self.live_attempts.len()
    }

    fn refresh_busy_from_live_attempts(&mut self) {
        self.busy = !self.live_attempts.is_empty()
            || self.pending_approval.is_some()
            || !self.auto_reviewing_approvals.is_empty();
        if !self.busy {
            self.cancel_confirmation_armed = false;
        }
    }

    fn record_settled_attempt_id(&mut self, event: &RuntimeEvent) {
        if let Some(attempt_id) = exact_attempt_id(&event.payload) {
            self.retryable_attempt_ids.remove(attempt_id);
            self.settled_attempt_ids.insert(attempt_id.to_string());
        }
    }

    fn record_retryable_settled_attempt_id(&mut self, event: &RuntimeEvent) {
        if let Some(attempt_id) = exact_attempt_id(&event.payload) {
            self.settled_attempt_ids.insert(attempt_id.to_string());
            self.retryable_attempt_ids.insert(attempt_id.to_string());
        }
    }

    fn reopen_retryable_attempt_id(&mut self, event: &RuntimeEvent) -> bool {
        let Some(attempt_id) = exact_attempt_id(&event.payload) else {
            return false;
        };
        if self.retryable_attempt_ids.remove(attempt_id) {
            self.settled_attempt_ids.remove(attempt_id);
            return true;
        }
        false
    }

    fn record_settled_activation_id(&mut self, event: &RuntimeEvent) {
        self.record_settled_attempt_id(event);
        if let Some(activation_id) = event
            .payload
            .get("activation_id")
            .and_then(Value::as_str)
            .or_else(|| event.payload.get("attempt_id").and_then(Value::as_str))
            .filter(|value| !value.is_empty())
        {
            self.settled_activation_ids
                .insert(activation_id.to_string());
        }
    }

    fn clear_causal_live_attempt(&mut self, event: &RuntimeEvent) -> bool {
        self.record_settled_activation_id(event);
        event_causal_id(&event.payload).is_some_and(|causal_id| self.clear_live_attempt(causal_id))
    }

    fn clear_causal_live_attempt_for_retry(&mut self, event: &RuntimeEvent) -> bool {
        self.record_retryable_settled_attempt_id(event);
        let Some(causal_id) = event_causal_id(&event.payload) else {
            return false;
        };
        let matching = self
            .live_attempts
            .iter()
            .filter(|(attempt_id, attempt)| {
                attempt_id.as_str() == causal_id || attempt.activation_id == causal_id
            })
            .map(|(attempt_id, _)| attempt_id.clone())
            .collect::<Vec<_>>();
        for attempt_id in &matching {
            self.settled_attempt_ids.insert(attempt_id.clone());
            self.retryable_attempt_ids.insert(attempt_id.clone());
            self.live_attempts.remove(attempt_id);
        }
        !matching.is_empty()
    }

    fn clear_retryable_exact_live_attempt(&mut self, event: &RuntimeEvent) -> bool {
        self.record_retryable_settled_attempt_id(event);
        exact_attempt_id(&event.payload)
            .is_some_and(|attempt_id| self.live_attempts.remove(attempt_id).is_some())
    }

    fn resolve_completed_attempts_for(
        &mut self,
        activation_id: &str,
        thread_id: Option<&str>,
        current_attempt_id: &str,
    ) {
        let matching = self
            .live_attempts
            .iter()
            .filter(|(attempt_id, attempt)| {
                attempt_id.as_str() != current_attempt_id
                    && attempt.completed
                    && (attempt.activation_id == activation_id
                        || thread_id
                            .filter(|tid| !tid.is_empty())
                            .is_some_and(|tid| attempt.thread_id.as_deref() == Some(tid)))
            })
            .map(|(attempt_id, _)| attempt_id.clone())
            .collect::<Vec<_>>();
        for attempt_id in matching {
            if let Some(attempt) = self.live_attempts.remove(&attempt_id) {
                self.retryable_attempt_ids.remove(&attempt_id);
                self.settled_attempt_ids.insert(attempt_id.clone());
                self.upsert_reasoning_summary(
                    &attempt_id,
                    &attempt.reasoning_summary,
                    &attempt.thread_kind,
                );
            }
        }
    }

    fn clear_exact_live_attempt(&mut self, event: &RuntimeEvent) -> bool {
        self.record_settled_attempt_id(event);
        exact_attempt_id(&event.payload)
            .is_some_and(|attempt_id| self.live_attempts.remove(attempt_id).is_some())
    }

    fn clear_thread_live_attempts(&mut self, thread_id: &str) -> bool {
        let matching = self
            .live_attempts
            .iter()
            .filter(|(_, attempt)| attempt.thread_id.as_deref() == Some(thread_id))
            .map(|(attempt_id, _)| attempt_id.clone())
            .collect::<Vec<_>>();
        for attempt_id in &matching {
            self.retryable_attempt_ids.remove(attempt_id);
            self.settled_attempt_ids.insert(attempt_id.clone());
            self.live_attempts.remove(attempt_id);
        }
        !matching.is_empty()
    }

    fn resolve_live_attempt(&mut self, causal_id: &str) -> bool {
        let matching = self
            .live_attempts
            .iter()
            .filter(|(attempt_id, attempt)| {
                attempt_id.as_str() == causal_id || attempt.activation_id == causal_id
            })
            .map(|(attempt_id, _)| attempt_id.clone())
            .collect::<Vec<_>>();
        for attempt_id in &matching {
            if let Some(attempt) = self.live_attempts.remove(attempt_id) {
                self.upsert_reasoning_summary(
                    attempt_id,
                    &attempt.reasoning_summary,
                    &attempt.thread_kind,
                );
            }
        }
        !matching.is_empty()
    }

    fn resolve_causal_live_attempt(&mut self, event: &RuntimeEvent) -> bool {
        self.record_settled_activation_id(event);
        event_causal_id(&event.payload)
            .is_some_and(|causal_id| self.resolve_live_attempt(causal_id))
    }

    fn resolve_exact_live_attempt(&mut self, event: &RuntimeEvent) -> bool {
        self.record_settled_attempt_id(event);
        let Some(attempt_id) = exact_attempt_id(&event.payload) else {
            return false;
        };
        let Some(attempt) = self.live_attempts.remove(attempt_id) else {
            return false;
        };
        self.upsert_reasoning_summary(attempt_id, &attempt.reasoning_summary, &attempt.thread_kind);
        true
    }

    fn format_provider_wait_status(&self, payload: &serde_json::Map<String, Value>) -> String {
        let secs = payload.get("retry_after_secs").and_then(Value::as_u64);
        match (self.locale.is_chinese(), secs) {
            (true, Some(s)) => format!("服务受限，{s} 秒后重试"),
            (false, Some(s)) => format!("provider wait · retrying in {s}s"),
            (true, None) => "服务受限，等待重试".to_string(),
            (false, None) => "provider wait · waiting to retry".to_string(),
        }
    }

    fn ingest_reasoning_summary(&mut self, event: &RuntimeEvent) {
        if is_internal_model_output(&event.payload) {
            return;
        }
        let attempt_id = exact_attempt_id(&event.payload).unwrap_or(&event.id);
        let text = event
            .payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let thread_kind = event_thread_kind(&event.payload);

        self.upsert_reasoning_summary(attempt_id, text, thread_kind);
        if let Some(attempt) = self.live_attempts.get_mut(attempt_id) {
            attempt.reasoning_summary_persisted = true;
        }
    }

    fn upsert_reasoning_summary(&mut self, attempt_id: &str, text: &str, thread_kind: &str) {
        if !is_conversation_thread_kind(thread_kind) || text.trim().is_empty() {
            return;
        }
        if let Some(entry) = self.entries.iter_mut().find(|entry| {
            entry.kind == EntryKind::Reasoning && entry.source_id.as_deref() == Some(attempt_id)
        }) {
            entry.body = text.to_string();
        } else {
            self.entries.push(TranscriptEntry {
                kind: EntryKind::Reasoning,
                body: text.to_string(),
                detail: None,
                source_id: Some(attempt_id.to_string()),
            });
            self.trim_entries_if_needed();
        }
    }

    fn scroll_transcript_up(&mut self, amount: u16) {
        self.follow_tail = false;
        self.scroll = self.scroll.saturating_sub(amount);
    }

    fn scroll_transcript_down(&mut self, amount: u16) {
        self.scroll = self.scroll.saturating_add(amount).min(self.max_scroll);
        self.follow_tail = self.scroll >= self.max_scroll;
    }

    fn scroll_transcript_to_top(&mut self) {
        self.follow_tail = false;
        self.scroll = 0;
    }

    fn scroll_transcript_to_bottom(&mut self) {
        self.follow_tail = true;
        self.scroll = self.max_scroll;
    }

    fn handle_mouse_event(&mut self, mouse: MouseEvent) -> UiAction {
        let up = match mouse.kind {
            MouseEventKind::ScrollUp => true,
            MouseEventKind::ScrollDown => false,
            _ => return UiAction::None,
        };
        if self.pending_approval.is_some() {
            if up {
                self.approval_scroll = self.approval_scroll.saturating_sub(3);
            } else {
                self.approval_scroll = self.approval_scroll.saturating_add(3);
            }
            return UiAction::None;
        }
        if self.show_help {
            if up {
                self.help_scroll = self.help_scroll.saturating_sub(3);
            } else {
                self.help_scroll = self.help_scroll.saturating_add(3);
            }
            return UiAction::None;
        }
        if self.show_control {
            if up {
                self.control_selection = self.control_selection.saturating_sub(1);
            } else {
                let len = self.filtered_control_items().len();
                self.control_selection = (self.control_selection + 1).min(len.saturating_sub(1));
            }
            self.reconcile_control_selection();
            return UiAction::None;
        }
        if self.info_panel.is_some() {
            if up {
                self.info_scroll = self.info_scroll.saturating_sub(3);
            } else {
                self.info_scroll = self.info_scroll.saturating_add(3);
            }
            return UiAction::None;
        }
        if self.show_sessions {
            if !up
                && self.session_selection + 1 >= self.sessions.len()
                && self.session_next_cursor.is_some()
            {
                return UiAction::LoadMoreSessions(1);
            }
            self.move_session_selection(if up { -1 } else { 1 });
            return UiAction::None;
        }
        if self.show_objectives {
            if up {
                self.objective_scroll = self.objective_scroll.saturating_sub(3);
            } else {
                self.objective_scroll = self.objective_scroll.saturating_add(3);
            }
            return UiAction::None;
        }
        match self.active_view {
            UiView::Conversation => {
                if up {
                    self.scroll_transcript_up(3);
                } else {
                    self.scroll_transcript_down(3);
                }
            }
            UiView::Tasks | UiView::Mind => {
                let in_left_outline = self.last_split_left_area.is_some_and(|rect| {
                    mouse.column >= rect.x
                        && mouse.column < rect.right()
                        && mouse.row >= rect.y
                        && mouse.row < rect.bottom()
                });
                if in_left_outline {
                    let step = if up { -1 } else { 1 };
                    match self.active_view {
                        UiView::Tasks => self.move_objective_selection(step),
                        UiView::Mind => self.move_frame_selection(step),
                        UiView::Conversation => {}
                    }
                } else if up {
                    self.view_scroll = self.view_scroll.saturating_sub(3);
                } else {
                    self.view_scroll = self.view_scroll.saturating_add(3);
                }
            }
        }
        UiAction::None
    }

    fn ingest_history(&mut self, event: &RuntimeEvent) {
        if event.payload.get("session_id").and_then(Value::as_str) != Some(&self.session_id) {
            return;
        }
        if is_ignored_internal_tui_event(event) {
            return;
        }
        let text = event
            .payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match event.topic.as_str() {
            "chat/user_message" | "chat/steering" => {
                let source_id = event_user_source_id(event);
                self.push_user_message(text, Some(source_id));
            }
            "runtime/model_reasoning_summary" => self.ingest_reasoning_summary(event),
            "chat/reply" => {
                self.record_settled_activation_id(event);
                self.push(EntryKind::Assistant, text);
            }
            "chat/outbound_message" => self.push(EntryKind::Assistant, text),
            "chat/session_signal" => self.push_session_signal(event),
            "chat/progress" => {
                if !is_internal_model_output(&event.payload) {
                    if event.payload.get("disposition").and_then(Value::as_str)
                        == Some("provider_wait")
                    {
                        self.record_retryable_settled_attempt_id(event);
                    }
                    self.push(EntryKind::Progress, text);
                }
            }
            "chat/runtime_error" => {
                self.record_settled_activation_id(event);
                let message = event
                    .payload
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| self.tr("Runtime error", "运行时错误"));
                self.push(EntryKind::Error, message);
            }
            "chat/no_reply"
            | "chat/cancelled"
            | "runtime/thread_result"
            | "runtime/thread_waiting" => {
                self.record_settled_activation_id(event);
            }
            "plan/infer_result" => {
                if !is_internal_model_output(&event.payload) {
                    self.record_settled_activation_id(event);
                }
            }
            "runtime/thread_cancelled" => {
                if event_causal_id(&event.payload).is_some() {
                    self.record_settled_activation_id(event);
                }
            }
            "runtime/provider_wait" => {
                self.record_retryable_settled_attempt_id(event);
            }
            "runtime/user_input_requested" => {
                self.record_settled_activation_id(event);
                if let Some(prompt) = format_user_input_request(&event.payload, self.locale) {
                    self.push(EntryKind::Assistant, prompt);
                }
            }
            "session/io_state" => {
                self.record_settled_activation_id(event);
                if let Some(message) = format_io_state_error(&event.payload, self.locale) {
                    self.push(EntryKind::Error, message);
                }
            }
            "runtime/model_attempt_state"
                if event.payload.get("terminal").and_then(Value::as_bool) == Some(false) =>
            {
                let attempt_state = event
                    .payload
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if matches!(attempt_state, "queued" | "streaming") {
                    self.reopen_retryable_attempt_id(event);
                }
            }
            "runtime/model_attempt_state"
                if event.payload.get("terminal").and_then(Value::as_bool) == Some(true) =>
            {
                let attempt_state = event
                    .payload
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if matches!(
                    attempt_state,
                    "context_limit" | "runtime_persistence" | "runtime_internal"
                ) {
                    self.record_retryable_settled_attempt_id(event);
                } else {
                    self.record_settled_attempt_id(event);
                }
            }
            "runtime/tool_calls_selected" => {
                if event_thread_kind(&event.payload) != "execution" {
                    if let Some(activity) = format_tool_activity(&event.payload, self.locale) {
                        self.push_tool(activity.compact, activity.detail);
                    }
                }
            }
            "chat/tool_output" if event_thread_kind(&event.payload) != "execution" => {
                if let Some(activity) = format_tool_result(&event.payload, self.locale) {
                    self.push_tool(activity.compact, activity.detail);
                }
            }
            _ => {}
        }
    }

    fn on_runtime_event(&mut self, event: RuntimeEvent) {
        if event.payload.get("session_id").and_then(Value::as_str) != Some(&self.session_id) {
            return;
        }
        if is_ignored_internal_tui_event(&event) {
            return;
        }
        match event.topic.as_str() {
            "chat/user_message" | "chat/steering" => {
                let text = event
                    .payload
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let source_id = event_user_source_id(&event);
                if self.push_user_message(text, Some(source_id)) && !self.busy {
                    self.busy = true;
                    self.status = self.tr("queued", "已排队").to_string();
                }
            }
            "runtime/model_stream" => {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                let Some(attempt_id) = exact_attempt_id(&event.payload) else {
                    return;
                };
                let activation_id = event
                    .payload
                    .get("activation_id")
                    .and_then(Value::as_str)
                    .unwrap_or(attempt_id);
                let thread_id = event.payload.get("thread_id").and_then(Value::as_str);
                let thread_kind = event
                    .payload
                    .get("thread_kind")
                    .and_then(Value::as_str)
                    .unwrap_or("dialogue_turn");
                if let Some(value) = event.payload.get("stream") {
                    if let Ok(stream_event) =
                        serde_json::from_value::<ModelStreamEvent>(value.clone())
                    {
                        self.on_model_stream_with_thread(
                            attempt_id,
                            activation_id,
                            thread_id,
                            thread_kind,
                            stream_event,
                        );
                    }
                }
            }
            "runtime/tool_calls_selected" => {
                self.record_settled_attempt_id(&event);
                if let Some(causal_id) = event_causal_id(&event.payload) {
                    self.resolve_live_attempt(causal_id);
                }
                if event_thread_kind(&event.payload) != "execution" {
                    if let Some(activity) = format_tool_activity(&event.payload, self.locale) {
                        self.push_tool(activity.compact, activity.detail);
                    }
                    self.busy = true;
                    self.status = self.tr("running tools", "正在执行工具").to_string();
                }
            }
            "chat/tool_output" => {
                if event_thread_kind(&event.payload) != "execution" {
                    if let Some(activity) = format_tool_result(&event.payload, self.locale) {
                        self.push_tool(activity.compact, activity.detail);
                    }
                    self.busy = true;
                    self.status = self.tr("processing results", "正在处理结果").to_string();
                }
            }
            "chat/progress" => {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                let text = event
                    .payload
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if event.payload.get("disposition").and_then(Value::as_str) == Some("provider_wait")
                {
                    self.clear_causal_live_attempt_for_retry(&event);
                    if !text.trim().is_empty() {
                        self.push(EntryKind::Progress, text);
                    }
                    self.refresh_busy_from_live_attempts();
                    if !self.busy {
                        self.status = self.format_provider_wait_status(&event.payload);
                    }
                } else {
                    // The durable progress fact commits the text just streamed by
                    // this exact model Attempt. Do not clear by Activation here: a
                    // later protocol-retry Attempt may already share that route.
                    self.resolve_exact_live_attempt(&event);
                    self.push(EntryKind::Progress, text);
                    if event.payload.get("disposition").and_then(Value::as_str)
                        == Some("steering_draft")
                    {
                        self.refresh_busy_from_live_attempts();
                    }
                }
            }
            "runtime/response_protocol_error" => {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                self.clear_exact_live_attempt(&event);
                self.refresh_busy_from_live_attempts();
                self.status = self
                    .tr("correcting model response", "正在纠正模型响应")
                    .to_string();
            }
            "runtime/response_protocol_fused" => {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                self.clear_exact_live_attempt(&event);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr(
                        "response protocol error · other work continues",
                        "响应协议错误 · 其他工作仍在继续",
                    )
                } else {
                    self.tr("response protocol error", "响应协议错误")
                }
                .to_string();
            }
            "chat/assistant_call"
                if event
                    .payload
                    .get("terminal_outcome")
                    .and_then(Value::as_bool)
                    != Some(true) =>
            {
                self.resolve_exact_live_attempt(&event);
                let has_tool_calls = event
                    .payload
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .is_some_and(|calls| !calls.is_empty());
                if has_tool_calls && event_thread_kind(&event.payload) != "execution" {
                    self.busy = true;
                    if self.status != self.tr("running tools", "正在执行工具") {
                        self.status = self.tr("running tools", "正在执行工具").to_string();
                    }
                } else {
                    self.refresh_busy_from_live_attempts();
                }
            }
            "runtime/model_reasoning_summary" => self.ingest_reasoning_summary(&event),
            "chat/reply" => {
                let text = event
                    .payload
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                self.resolve_causal_live_attempt(&event);
                self.push(EntryKind::Assistant, text);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("ready", "就绪")
                }
                .to_string();
            }
            "chat/outbound_message" => {
                let text = event
                    .payload
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                self.push(EntryKind::Assistant, text);
            }
            "chat/session_signal" => self.push_session_signal(&event),
            "chat/no_reply" => {
                self.resolve_causal_live_attempt(&event);
                let background = event
                    .payload
                    .get("active_background_tasks")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if background > 0 {
                    self.refresh_busy_from_live_attempts();
                    self.status = if self.busy {
                        if self.locale.is_chinese() {
                            format!("执行中 · {background} 个后台任务")
                        } else {
                            format!("running · {background} background task(s)")
                        }
                    } else if self.locale.is_chinese() {
                        format!("就绪 · {background} 个后台任务")
                    } else {
                        format!("ready · {background} background task(s)")
                    };
                } else {
                    self.refresh_busy_from_live_attempts();
                    self.status = if self.busy {
                        self.tr("running", "执行中").to_string()
                    } else {
                        self.tr("ready · no reply", "就绪 · 无需回复").to_string()
                    };
                }
            }
            "chat/cancelled" => {
                let causal_id = event_causal_id(&event.payload).map(ToString::to_string);
                if !self.clear_causal_live_attempt(&event) && causal_id.is_none() {
                    // The public Session cancellation endpoint deliberately
                    // cancels the whole Session and therefore has no single
                    // causal Activation. In that one case every local draft is
                    // stale; routed cancellation still removes only its own
                    // Attempt.
                    self.live_attempts.clear();
                }
                if let Some(causal_id) = causal_id.as_deref() {
                    self.auto_reviewing_approvals
                        .retain(|_, pending| pending.activation_id.as_deref() != Some(causal_id));
                } else {
                    self.auto_reviewing_approvals.clear();
                }
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("cancelled", "已取消")
                }
                .to_string();
            }
            "runtime/thread_cancelled" => {
                let causal_id = event_causal_id(&event.payload).map(ToString::to_string);
                let thread_id = event
                    .payload
                    .get("thread_id")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(ToString::to_string);
                if causal_id.is_some() {
                    self.clear_causal_live_attempt(&event);
                } else if let Some(thread_id) = thread_id.as_deref() {
                    self.clear_thread_live_attempts(thread_id);
                } else {
                    self.live_attempts.clear();
                }
                if causal_id.is_some() || thread_id.is_some() {
                    self.auto_reviewing_approvals.retain(|_, pending| {
                        let matches_causal = causal_id
                            .as_deref()
                            .is_some_and(|cid| pending.activation_id.as_deref() == Some(cid));
                        let matches_thread = thread_id
                            .as_deref()
                            .is_some_and(|tid| pending.thread_id.as_deref() == Some(tid));
                        !matches_causal && !matches_thread
                    });
                } else {
                    self.auto_reviewing_approvals.clear();
                }
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("cancelled", "已取消")
                }
                .to_string();
            }
            "runtime/model_attempt_state"
                if event.payload.get("terminal").and_then(Value::as_bool) == Some(false) =>
            {
                let attempt_state = event
                    .payload
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if matches!(attempt_state, "queued" | "streaming")
                    && self.reopen_retryable_attempt_id(&event)
                {
                    self.busy = true;
                    self.status = self
                        .tr("retrying model response", "正在重试模型响应")
                        .to_string();
                }
            }
            "runtime/model_attempt_state"
                if event.payload.get("terminal").and_then(Value::as_bool) == Some(true) =>
            {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                let attempt_state = event
                    .payload
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                match attempt_state {
                    "completed" => {
                        self.record_settled_attempt_id(&event);
                        let yielded_to_input = event
                            .payload
                            .get("detail")
                            .and_then(Value::as_str)
                            .is_some_and(|detail| {
                                detail.contains("yielded to directed input")
                                    || detail.contains("before directed input continuation")
                            });
                        if yielded_to_input {
                            self.resolve_exact_live_attempt(&event);
                            self.refresh_busy_from_live_attempts();
                        } else if let Some(attempt_id) = exact_attempt_id(&event.payload) {
                            if let Some(attempt) = self.live_attempts.get_mut(attempt_id) {
                                attempt.completed = true;
                            }
                        }
                    }
                    "continued" => {
                        self.resolve_exact_live_attempt(&event);
                        self.busy = true;
                        self.status = self.tr("continuing response", "正在续接响应").to_string();
                    }
                    "protocol_invalid" | "safety_refusal" => {
                        self.clear_exact_live_attempt(&event);
                        self.busy = true;
                        self.status = self
                            .tr("retrying model response", "正在重试模型响应")
                            .to_string();
                    }
                    "context_limit" => {
                        self.clear_retryable_exact_live_attempt(&event);
                        self.busy = true;
                        self.status = self
                            .tr("retrying model response", "正在重试模型响应")
                            .to_string();
                    }
                    "cancelled" | "failed" | "aborted" => {
                        self.clear_exact_live_attempt(&event);
                        self.refresh_busy_from_live_attempts();
                        if !self.busy {
                            self.status = if attempt_state == "cancelled" {
                                self.tr("cancelled", "已取消")
                            } else {
                                self.tr("model error", "模型错误")
                            }
                            .to_string();
                        }
                    }
                    "runtime_persistence" | "runtime_internal" => {
                        self.clear_retryable_exact_live_attempt(&event);
                        self.refresh_busy_from_live_attempts();
                        if !self.busy {
                            self.status = self.tr("runtime error", "运行时错误").to_string();
                        }
                    }
                    "input_rejected" => {
                        self.clear_exact_live_attempt(&event);
                        self.refresh_busy_from_live_attempts();
                        if !self.busy {
                            self.status = self.tr("runtime error", "运行时错误").to_string();
                        }
                    }
                    _ => {
                        self.clear_exact_live_attempt(&event);
                        self.refresh_busy_from_live_attempts();
                    }
                }
            }
            "chat/runtime_error" => {
                self.clear_causal_live_attempt(&event);
                let message = event
                    .payload
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| self.tr("Runtime error", "运行时错误"));
                self.push(EntryKind::Error, message);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr(
                        "runtime error · other work continues",
                        "运行时错误 · 其他工作仍在继续",
                    )
                } else {
                    self.tr("runtime error", "运行时错误")
                }
                .to_string();
            }
            "runtime/thread_result" => {
                self.resolve_causal_live_attempt(&event);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("ready", "就绪")
                }
                .to_string();
            }
            "plan/infer_result" => {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                self.resolve_causal_live_attempt(&event);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("ready", "就绪")
                }
                .to_string();
            }
            "runtime/user_input_requested" => {
                self.resolve_causal_live_attempt(&event);
                if let Some(prompt) = format_user_input_request(&event.payload, self.locale) {
                    self.push(EntryKind::Assistant, prompt);
                }
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("waiting for your reply", "等待你的回复")
                }
                .to_string();
            }
            "runtime/thread_waiting" => {
                self.resolve_causal_live_attempt(&event);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr("running", "执行中")
                } else {
                    self.tr("waiting for background work", "正在等待后台工作")
                }
                .to_string();
            }
            "runtime/provider_wait" => {
                if is_internal_model_output(&event.payload) {
                    return;
                }
                self.clear_causal_live_attempt_for_retry(&event);
                self.refresh_busy_from_live_attempts();
                if !self.busy {
                    self.status = self.format_provider_wait_status(&event.payload);
                }
            }
            "session/io_state" => {
                self.clear_causal_live_attempt(&event);
                if let Some(message) = format_io_state_error(&event.payload, self.locale) {
                    self.push(EntryKind::Error, message);
                }
                self.refresh_busy_from_live_attempts();
                if !self.busy {
                    self.status = self.tr("ready", "就绪").to_string();
                }
            }
            "runtime/session_permission_policy_changed" => {
                if let Some(mode) = parse_permission_mode_from_payload(&event.payload) {
                    self.permission_mode = mode;
                    if !self.busy {
                        self.status = if self.locale.is_chinese() {
                            format!("当前会话权限 · {}", mode.as_str())
                        } else {
                            format!("Session permissions · {}", mode.as_str())
                        };
                    }
                }
            }
            "runtime/approval_requested" => {
                let approval = PendingApproval::from_payload(&event.payload, self.locale);
                let is_pending_auto = match event.payload.get("status").and_then(Value::as_str) {
                    Some("pending_auto") => true,
                    Some("pending_human") => false,
                    _ => matches!(
                        self.permission_mode,
                        PermissionMode::AutoReview | PermissionMode::Custom
                    ),
                };
                self.busy = true;
                if is_pending_auto {
                    self.auto_reviewing_approvals
                        .insert(approval.id.clone(), approval);
                    self.status = self
                        .tr("auto-reviewing permission", "正在自动审批权限")
                        .to_string();
                } else {
                    self.pending_approval = Some(approval);
                    self.approval_scroll = 0;
                    self.cancel_confirmation_armed = false;
                    self.status = self.tr("approval required", "等待审批").to_string();
                }
            }
            "runtime/approval_escalated" => {
                let id = event
                    .payload
                    .get("approval_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let escalated_note = self
                    .tr(
                        "Automatic review could not decide; human approval is required.",
                        "自动审批无法完成判断，需要你手动确认。",
                    )
                    .to_string();
                let mut promoted = self.auto_reviewing_approvals.remove(id);
                if promoted.is_none() {
                    if let Some(existing) = self.pending_approval.take() {
                        if existing.id == id || existing.id.is_empty() || id.is_empty() {
                            promoted = Some(existing);
                        } else {
                            self.pending_approval = Some(existing);
                        }
                    }
                }
                let mut pending = promoted
                    .unwrap_or_else(|| PendingApproval::from_payload(&event.payload, self.locale));
                pending.escalated_note = Some(escalated_note);
                self.pending_approval = Some(pending);
                self.approval_scroll = 0;
                self.cancel_confirmation_armed = false;
                self.busy = true;
                self.status = self
                    .tr("human approval required", "需要人工审批")
                    .to_string();
            }
            "runtime/approval_decision" => {
                let id = event
                    .payload
                    .get("approval_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let status = event
                    .payload
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let removed_auto = self.auto_reviewing_approvals.remove(id);
                let was_auto = removed_auto.is_some();
                let matches_pending = self.pending_approval.as_ref().is_some_and(|pending| {
                    pending.id == id || pending.id.is_empty() || id.is_empty()
                });
                if matches_pending {
                    self.pending_approval = None;
                    let note = match status {
                        "allowed" => self.tr("Permission request approved.", "权限请求已通过。"),
                        "denied" => self.tr("Permission request denied.", "权限请求已被拒绝。"),
                        "cancelled" | "expired" => {
                            self.tr("Permission request closed.", "权限请求已关闭。")
                        }
                        _ => self.tr("Permission request resolved.", "权限请求已处理。"),
                    };
                    self.push(EntryKind::System, note);
                    if status == "allowed" {
                        self.busy = true;
                        self.status = self
                            .tr("approval allowed · continuing", "审批已通过 · 继续执行")
                            .to_string();
                    } else {
                        self.refresh_busy_from_live_attempts();
                        self.status = if self.busy {
                            self.tr("running", "执行中")
                        } else {
                            self.tr("ready", "就绪")
                        }
                        .to_string();
                    }
                } else if was_auto {
                    match status {
                        "allowed" => {
                            let already_settled = removed_auto
                                .as_ref()
                                .and_then(|pending| pending.activation_id.as_deref())
                                .is_some_and(|aid| {
                                    self.settled_activation_ids.contains(aid)
                                        || self.settled_attempt_ids.contains(aid)
                                });
                            if already_settled {
                                self.refresh_busy_from_live_attempts();
                                self.status = if self.busy {
                                    self.tr("running", "执行中")
                                } else {
                                    self.tr("ready", "就绪")
                                }
                                .to_string();
                            } else {
                                self.busy = true;
                                self.status = self
                                    .tr(
                                        "auto-review approved · continuing",
                                        "自动审批已通过 · 继续执行",
                                    )
                                    .to_string();
                            }
                        }
                        "denied" => {
                            self.push(
                                EntryKind::System,
                                self.tr(
                                    "Auto-review denied the permission request.",
                                    "自动审批已拒绝该权限请求。",
                                ),
                            );
                            self.refresh_busy_from_live_attempts();
                            self.status = if self.busy {
                                self.tr("running", "执行中")
                            } else {
                                self.tr("ready", "就绪")
                            }
                            .to_string();
                        }
                        _ => {
                            self.refresh_busy_from_live_attempts();
                            self.status = if self.busy {
                                self.tr("running", "执行中")
                            } else {
                                self.tr("ready", "就绪")
                            }
                            .to_string();
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn push_session_signal(&mut self, event: &RuntimeEvent) {
        let text = event
            .payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let source_session_id = event
            .payload
            .get("source_session_id")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        self.push(
            EntryKind::Coordination,
            if self.locale.is_chinese() {
                format!("来自会话 {}\n{}", short_id(source_session_id), text)
            } else {
                format!("from Session {}\n{}", short_id(source_session_id), text)
            },
        );
    }

    fn ensure_live_attempt(
        &mut self,
        attempt_id: &str,
        activation_id: &str,
        thread_id: Option<&str>,
        thread_kind: &str,
    ) -> &mut LiveAttempt {
        self.resolve_completed_attempts_for(activation_id, thread_id, attempt_id);
        self.busy = true;
        let attempt = self
            .live_attempts
            .entry(attempt_id.to_string())
            .or_insert_with(|| {
                LiveAttempt::new(activation_id.to_string(), thread_kind.to_string())
            });
        if attempt.thread_id.is_none() {
            attempt.thread_id = thread_id
                .filter(|value| !value.is_empty())
                .map(ToString::to_string);
        }
        attempt
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn on_model_stream(
        &mut self,
        attempt_id: &str,
        activation_id: &str,
        thread_kind: &str,
        event: ModelStreamEvent,
    ) {
        self.on_model_stream_with_thread(attempt_id, activation_id, None, thread_kind, event);
    }

    fn on_model_stream_with_thread(
        &mut self,
        attempt_id: &str,
        activation_id: &str,
        thread_id: Option<&str>,
        thread_kind: &str,
        event: ModelStreamEvent,
    ) {
        if self.settled_activation_ids.contains(activation_id)
            || self.settled_attempt_ids.contains(attempt_id)
        {
            return;
        }
        match event {
            ModelStreamEvent::Started => {
                self.resolve_completed_attempts_for(activation_id, thread_id, attempt_id);
                self.busy = true;
                let mut attempt =
                    LiveAttempt::new(activation_id.to_string(), thread_kind.to_string());
                attempt.thread_id = thread_id
                    .filter(|value| !value.is_empty())
                    .map(ToString::to_string);
                self.live_attempts.insert(attempt_id.to_string(), attempt);
                self.status = if thread_kind == "execution" {
                    self.tr("execution evaluating", "执行正在求值")
                } else {
                    self.tr("thinking", "正在思考")
                }
                .to_string();
            }
            ModelStreamEvent::TextDelta { text } => {
                let attempt =
                    self.ensure_live_attempt(attempt_id, activation_id, thread_id, thread_kind);
                attempt.text.push_str(&text);
            }
            ModelStreamEvent::TextSnapshot { text } => {
                let attempt =
                    self.ensure_live_attempt(attempt_id, activation_id, thread_id, thread_kind);
                attempt.text = text;
            }
            // This is the provider-authored, presentation-safe summary channel,
            // not hidden chain-of-thought. Deltas drive the live preview; the
            // Runtime later commits one durable model_reasoning_summary fact.
            ModelStreamEvent::ReasoningSummaryDelta { text } => {
                let attempt =
                    self.ensure_live_attempt(attempt_id, activation_id, thread_id, thread_kind);
                attempt.reasoning_summary.push_str(&text);
            }
            ModelStreamEvent::ReasoningStarted => {
                self.ensure_live_attempt(attempt_id, activation_id, thread_id, thread_kind);
                self.status = self.tr("model reasoning", "模型正在思考").to_string();
            }
            ModelStreamEvent::ReasoningSummaryCompleted | ModelStreamEvent::ReasoningCompleted => {
                self.status = self
                    .tr(
                        "reasoning complete · waiting for final output",
                        "推理已完成 · 正在等待最终输出",
                    )
                    .to_string();
            }
            // Consumed inside the Orchestrator before presentation events are
            // broadcast. Keep this defensive arm so a future transport bug
            // still cannot expose opaque reasoning continuation state.
            ModelStreamEvent::ProviderContinuation { .. }
            | ModelStreamEvent::ProviderMessageItem { .. }
            | ModelStreamEvent::ProviderMessageDelta { .. } => {}
            ModelStreamEvent::ToolArgumentSample { .. } => {}
            ModelStreamEvent::ToolCallStarted { index, name, .. } => {
                let attempt =
                    self.ensure_live_attempt(attempt_id, activation_id, thread_id, thread_kind);
                attempt.tools.entry(index).or_default().name = name.clone();
                self.status = if name == "no_reply" {
                    self.tr("finishing silently", "正在静默完成").to_string()
                } else if self.locale.is_chinese() {
                    format!("正在准备 {name}")
                } else {
                    format!("preparing {name}")
                };
            }
            ModelStreamEvent::ToolArgumentsDelta { index, delta } => {
                let attempt =
                    self.ensure_live_attempt(attempt_id, activation_id, thread_id, thread_kind);
                attempt
                    .tools
                    .entry(index)
                    .or_default()
                    .arguments
                    .push_str(&delta);
            }
            ModelStreamEvent::ToolCallCompleted { index } => {
                if let Some(attempt) = self.live_attempts.get_mut(attempt_id) {
                    if let Some(tool) = attempt.tools.get_mut(&index) {
                        tool.completed = true;
                    }
                }
            }
            ModelStreamEvent::Usage { .. } => {}
            ModelStreamEvent::Incomplete { .. } => {
                self.status = self
                    .tr("continuing model response", "正在续接模型响应")
                    .to_string();
            }
            ModelStreamEvent::Completed => {
                if let Some(attempt) = self.live_attempts.get_mut(attempt_id) {
                    attempt.completed = true;
                }
                self.status = self.tr("processing response", "正在处理响应").to_string();
            }
            ModelStreamEvent::Failed { message } => {
                self.live_attempts.remove(attempt_id);
                self.push(EntryKind::Error, message);
                self.refresh_busy_from_live_attempts();
                self.status = if self.busy {
                    self.tr(
                        "model error · other work continues",
                        "模型错误 · 其他工作仍在继续",
                    )
                } else {
                    self.tr("model error", "模型错误")
                }
                .to_string();
            }
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>) {
        self.render_with_composer_cursor(frame, true);
    }

    fn render_with_composer_cursor(&mut self, frame: &mut Frame<'_>, show_cursor: bool) {
        let size = frame.area();
        frame.render_widget(Block::default(), size);
        let input_lines = self.composer.text().split('\n').count().clamp(1, 5) as u16;
        if self.active_view == UiView::Conversation {
            let chunks = Layout::default()
                .direction(Direction::Vertical)
                .constraints([
                    Constraint::Min(3),
                    Constraint::Length(input_lines + 2),
                    Constraint::Length(1),
                ])
                .split(size);
            self.render_transcript(frame, chunks[0]);
            self.render_composer(frame, chunks[1], show_cursor);
            self.render_footer(frame, chunks[2]);
        } else {
            let chunks = Layout::default()
                .direction(Direction::Vertical)
                .constraints([
                    Constraint::Min(4),
                    Constraint::Length(input_lines + 2),
                    Constraint::Length(1),
                ])
                .split(size);
            match self.active_view {
                UiView::Tasks => self.render_tasks_view(frame, chunks[0]),
                UiView::Mind => self.render_mind_view(frame, chunks[0]),
                UiView::Conversation => unreachable!(),
            }
            self.render_composer(frame, chunks[1], show_cursor);
            self.render_footer(frame, chunks[2]);
        }
        if self.show_help {
            self.render_help(frame, modal_rect(size, 88, 22, 90, 92));
        }
        if self.show_objectives {
            self.render_objectives(frame, modal_rect(size, 84, 24, 86, 80));
        }
        if self.show_sessions {
            self.render_sessions(frame, modal_rect(size, 76, 22, 86, 78));
        }
        if self.info_panel.is_some() {
            self.render_info_panel(frame, modal_rect(size, 94, 28, 88, 84));
        }
        if self.show_control {
            self.render_control(
                frame,
                modal_rect(size, 76, 22, 86, 76),
                show_cursor && self.pending_approval.is_none(),
            );
        }
        if let Some(approval) = self.pending_approval.as_ref() {
            let approx_inner_w = usize::from(size.width.saturating_sub(6).min(74)).max(24);
            let text_lines: u16 = approval
                .text
                .lines()
                .map(|line| {
                    let w = UnicodeWidthStr::width(line).max(1);
                    w.div_ceil(approx_inner_w).min(u16::MAX as usize) as u16
                })
                .fold(0u16, |acc, lines| acc.saturating_add(lines))
                .max(1);
            let mut extra_lines = 0u16;
            if approval.escalated_note.is_some() {
                extra_lines += 2;
            }
            if approval.tool_label.is_some() || approval.command_preview.is_some() {
                extra_lines += 1;
            }
            if !approval.capabilities.is_empty() {
                extra_lines += 1;
            }
            if approval.error_notice.is_some() {
                extra_lines += 2;
            }
            let desired_h = text_lines.saturating_add(7 + extra_lines).clamp(10, 22);
            self.render_approval(frame, modal_rect(size, 78, desired_h, 86, 78));
        }
    }

    fn runtime_task_counts(&self) -> (usize, usize, usize, usize) {
        let activations = self
            .context_view
            .as_ref()
            .map(|view| view.active_activations.len())
            .unwrap_or_default();
        let objectives = self
            .objectives
            .iter()
            .filter(|objective| !objective.status.is_terminal())
            .count();
        let background = self.context_background_tasks().len();
        let delegations = self
            .delegations
            .iter()
            .filter(|job| {
                job.parent_context_id == self.context_id
                    && matches!(
                        job.status,
                        DelegationStatus::Queued | DelegationStatus::Running
                    )
            })
            .count();
        (activations, objectives, background, delegations)
    }

    fn thread_group_count(&self) -> usize {
        self.context_view
            .as_ref()
            .map(|view| view.thread_groups.len())
            .unwrap_or_default()
    }

    fn context_background_tasks(&self) -> &[crate::orchestrator::context::BackgroundTaskView] {
        self.context_view
            .as_ref()
            .map(|view| view.background_tasks.as_slice())
            .unwrap_or(&[])
    }

    fn task_overview_lines(&self) -> Vec<Line<'static>> {
        const MAX_ITEMS_PER_SECTION: usize = 4;
        let (activations, objectives, background_count, delegations) = self.runtime_task_counts();
        let total =
            activations + objectives + background_count + delegations + self.thread_group_count();
        let mut lines = vec![
            Line::from(vec![
                Span::styled(
                    self.tr("TASKS & EXECUTION", "任务与执行"),
                    Style::default()
                        .fg(self.theme.focus)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "  {activations} 项求值  ·  {objectives} 个目标  ·  {background_count} 个后台任务  ·  {delegations} 项委派"
                        )
                    } else {
                        format!(
                            "  {activations} evaluations  ·  {objectives} objectives  ·  {background_count} background tasks  ·  {delegations} delegations"
                        )
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]),
            Line::from(Span::styled(
                self.tr(
                    "Only current executable facts are shown; press D for diagnostics.",
                    "仅显示当前可执行事实；按 D 查看诊断详情。",
                ),
                Style::default().fg(self.theme.text_muted),
            )),
            Line::from(""),
        ];
        if total == 0 {
            lines.push(Line::from(vec![
                Span::styled("○  ", Style::default().fg(self.theme.text_muted)),
                Span::styled(
                    self.tr("No active tasks", "当前没有活跃任务"),
                    Style::default().fg(self.theme.text_secondary),
                ),
            ]));
            return lines;
        }

        if let Some(view) = self.context_view.as_ref() {
            if !view.thread_groups.is_empty() {
                lines.push(section_title(
                    self.tr("SUPERVISED THREAD GROUPS", "受监督线程组"),
                    view.thread_groups.len(),
                    self.theme.focus,
                    self.theme.text_muted,
                ));
                lines.extend(self.thread_group_panel_lines(false));
                lines.push(Line::from(""));
            }
            if !view.active_activations.is_empty() {
                lines.push(section_title(
                    self.tr("MODEL EVALUATIONS", "模型求值"),
                    view.active_activations.len(),
                    self.theme.tool,
                    self.theme.text_muted,
                ));
                for item in view.active_activations.iter().take(MAX_ITEMS_PER_SECTION) {
                    let mut spans = vec![Span::raw("  ")];
                    if matches!(item.status.as_str(), "running" | "active") {
                        spans.extend(self.cognitive_activity_spans(true));
                    } else {
                        spans.push(Span::styled(
                            "● ",
                            Style::default()
                                .fg(task_status_color(item.status.as_str(), &self.theme)),
                        ));
                    }
                    spans.extend([
                        Span::styled(
                            localized_runtime_status(self.locale, item.status.as_str()),
                            Style::default()
                                .fg(task_status_color(item.status.as_str(), &self.theme))
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(
                            if self.locale.is_chinese() {
                                format!(
                                    "  {} · 会话/{}",
                                    localized_trigger_kind(self.locale, &item.trigger_kind),
                                    short_id(&item.session_id)
                                )
                            } else {
                                format!(
                                    "  {} · session/{}",
                                    localized_trigger_kind(self.locale, &item.trigger_kind),
                                    short_id(&item.session_id)
                                )
                            },
                            Style::default().fg(self.theme.text_muted),
                        ),
                    ]);
                    lines.push(Line::from(spans));
                }
                push_more_hint(
                    &mut lines,
                    view.active_activations.len(),
                    MAX_ITEMS_PER_SECTION,
                    self.theme.text_muted,
                    self.locale,
                );
                lines.push(Line::from(""));
            }
        }

        let active_objectives = self
            .objectives
            .iter()
            .filter(|objective| !objective.status.is_terminal())
            .collect::<Vec<_>>();
        if !active_objectives.is_empty() {
            lines.push(section_title(
                self.tr("OBJECTIVES", "目标"),
                active_objectives.len(),
                self.theme.warning,
                self.theme.text_muted,
            ));
            for objective in &active_objectives {
                let selected = self.selected_objective_id.as_deref() == Some(objective.id.as_str());
                lines.push(Line::from(vec![
                    Span::styled(
                        if selected { "▌ " } else { "  " },
                        Style::default().fg(if selected {
                            self.theme.focus
                        } else {
                            self.theme.border_subtle
                        }),
                    ),
                    Span::styled(
                        format!("{}  ", objective_status_marker(objective.status)),
                        Style::default().fg(objective_status_color(objective.status, &self.theme)),
                    ),
                    Span::styled(
                        truncate(&objective.stated_objective.replace('\n', " "), 110),
                        Style::default()
                            .fg(self.theme.text_primary)
                            .add_modifier(if selected {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            }),
                    ),
                    Span::styled(
                        format!(
                            "  ·  {}",
                            localized_objective_status(self.locale, objective.status)
                        ),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]));
            }
            lines.push(Line::from(""));
        }

        let background = self.context_background_tasks();
        if !background.is_empty() {
            lines.push(section_title(
                self.tr("BACKGROUND TASKS", "后台任务"),
                background.len(),
                self.theme.success,
                self.theme.text_muted,
            ));
            for task in background.iter().take(MAX_ITEMS_PER_SECTION) {
                lines.push(Line::from(vec![
                    Span::styled("  ●  ", Style::default().fg(self.theme.success)),
                    Span::styled(
                        truncate(&task.command_preview.replace('\n', " "), 110),
                        Style::default().fg(self.theme.text_primary),
                    ),
                    Span::styled(
                        format!(
                            "  ·  {}",
                            localized_runtime_status(self.locale, &task.status)
                        ),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]));
            }
            push_more_hint(
                &mut lines,
                background.len(),
                MAX_ITEMS_PER_SECTION,
                self.theme.text_muted,
                self.locale,
            );
            lines.push(Line::from(""));
        }

        let active_delegations = self
            .delegations
            .iter()
            .filter(|job| {
                job.parent_context_id == self.context_id
                    && matches!(
                        job.status,
                        DelegationStatus::Queued | DelegationStatus::Running
                    )
            })
            .collect::<Vec<_>>();
        if !active_delegations.is_empty() {
            lines.push(section_title(
                self.tr("DELEGATIONS", "委派"),
                active_delegations.len(),
                self.theme.focus,
                self.theme.text_muted,
            ));
            for job in active_delegations.iter().take(MAX_ITEMS_PER_SECTION) {
                lines.push(Line::from(vec![
                    Span::styled("  ◇  ", Style::default().fg(self.theme.focus)),
                    Span::styled(
                        truncate(&job.task.replace('\n', " "), 110),
                        Style::default().fg(self.theme.text_primary),
                    ),
                    Span::styled(
                        format!(
                            "  ·  {}",
                            localized_delegation_status(self.locale, &job.status)
                        ),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]));
            }
            push_more_hint(
                &mut lines,
                active_delegations.len(),
                MAX_ITEMS_PER_SECTION,
                self.theme.text_muted,
                self.locale,
            );
        }
        lines
    }

    fn task_diagnostic_lines(&self) -> Vec<Line<'static>> {
        let mut lines = vec![
            Line::from(vec![
                Span::styled(
                    self.tr("TASK DIAGNOSTICS", "任务诊断"),
                    Style::default()
                        .fg(self.theme.brand)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    format!("  ·  context/{}", short_id(&self.context_id)),
                    Style::default().fg(self.theme.text_muted),
                ),
            ]),
            Line::from(Span::styled(
                self.tr(
                    "Only Runtime-verified objectives, evaluations, background tasks, and delegations are shown.",
                    "仅显示运行时可验证的目标、求值、后台任务与委派。",
                ),
                Style::default().fg(self.theme.text_muted),
            )),
            Line::from(""),
        ];

        let activations = self
            .context_view
            .as_ref()
            .map(|view| view.active_activations.as_slice())
            .unwrap_or_default();
        lines.push(section_title(
            self.tr("EVALUATIONS", "求值"),
            activations.len(),
            self.theme.text_secondary,
            self.theme.text_muted,
        ));
        for item in activations {
            lines.push(Line::from(vec![
                Span::styled("  ◇ ", Style::default().fg(self.theme.tool)),
                Span::styled(
                    localized_runtime_status(self.locale, item.status.as_str()),
                    Style::default()
                        .fg(task_status_color(item.status.as_str(), &self.theme))
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "  {}  ·  会话/{}  ·  {}",
                            short_id(&item.id),
                            short_id(&item.session_id),
                            item.trigger_kind
                        )
                    } else {
                        format!(
                            "  {}  ·  session/{}  ·  {}",
                            short_id(&item.id),
                            short_id(&item.session_id),
                            item.trigger_kind
                        )
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]));
        }
        if activations.is_empty() {
            lines.push(empty_state_line(
                self.tr("No active model evaluations", "没有活跃的模型求值"),
                self.theme.text_muted,
            ));
        }
        lines.push(Line::from(""));

        let objectives = self
            .objectives
            .iter()
            .filter(|objective| !objective.status.is_terminal())
            .collect::<Vec<_>>();
        lines.push(section_title(
            self.tr("OBJECTIVES", "目标"),
            objectives.len(),
            self.theme.text_secondary,
            self.theme.text_muted,
        ));
        for objective in objectives {
            lines.push(Line::from(vec![
                Span::styled(
                    format!("  {} ", objective_status_marker(objective.status)),
                    Style::default().fg(objective_status_color(objective.status, &self.theme)),
                ),
                Span::styled(
                    localized_objective_status(self.locale, objective.status),
                    Style::default()
                        .fg(objective_status_color(objective.status, &self.theme))
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "  {}  ·  修订 {}",
                            short_id(&objective.id),
                            objective.revision
                        )
                    } else {
                        format!(
                            "  {}  ·  revision {}",
                            short_id(&objective.id),
                            objective.revision
                        )
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]));
            lines.push(Line::from(Span::styled(
                format!(
                    "     {}",
                    truncate(&objective.stated_objective.replace('\n', " "), 180)
                ),
                Style::default().fg(self.theme.text_primary),
            )));
            if let Some(wait) = objective.wait_condition.as_ref() {
                lines.push(Line::from(Span::styled(
                    format!(
                        "     {}: {}",
                        self.tr("waiting", "等待"),
                        format_objective_wait(wait, self.locale)
                    ),
                    Style::default().fg(self.theme.text_muted),
                )));
            }
        }
        if self
            .objectives
            .iter()
            .all(|objective| objective.status.is_terminal())
        {
            lines.push(empty_state_line(
                self.tr("No non-terminal objectives", "没有非终态目标"),
                self.theme.text_muted,
            ));
        }
        lines.push(Line::from(""));

        let background = self.context_background_tasks();
        lines.push(section_title(
            self.tr("BACKGROUND TASKS", "后台任务"),
            background.len(),
            self.theme.text_secondary,
            self.theme.text_muted,
        ));
        for task in background {
            lines.push(Line::from(vec![
                Span::styled("  ● ", Style::default().fg(self.theme.warning)),
                Span::styled(
                    localized_runtime_status(self.locale, &task.status),
                    Style::default()
                        .fg(task_status_color(&task.status, &self.theme))
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "  {}  ·  会话/{}  ·  {}秒",
                            short_id(&task.task_id),
                            short_id(&task.session_id),
                            task.elapsed_secs
                        )
                    } else {
                        format!(
                            "  {}  ·  session/{}  ·  {}s",
                            short_id(&task.task_id),
                            short_id(&task.session_id),
                            task.elapsed_secs
                        )
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]));
            lines.push(Line::from(Span::styled(
                format!(
                    "     {}",
                    truncate(&task.command_preview.replace('\n', " "), 180)
                ),
                Style::default().fg(self.theme.text_primary),
            )));
            if let Some(due) = task.checkpoint_due_at.as_deref() {
                lines.push(Line::from(Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "     检查点 g{} · {}",
                            task.checkpoint_generation.unwrap_or(0),
                            due
                        )
                    } else {
                        format!(
                            "     checkpoint g{} · {}",
                            task.checkpoint_generation.unwrap_or(0),
                            due
                        )
                    },
                    Style::default().fg(self.theme.warning),
                )));
            }
        }
        if background.is_empty() {
            lines.push(empty_state_line(
                self.tr("No running background tasks", "没有运行中的后台任务"),
                self.theme.text_muted,
            ));
        }
        lines.push(Line::from(""));

        let delegations = self
            .delegations
            .iter()
            .filter(|job| {
                job.parent_context_id == self.context_id
                    && matches!(
                        job.status,
                        DelegationStatus::Queued | DelegationStatus::Running
                    )
            })
            .collect::<Vec<_>>();
        lines.push(section_title(
            self.tr("DELEGATIONS", "委派"),
            delegations.len(),
            self.theme.text_secondary,
            self.theme.text_muted,
        ));
        for job in delegations {
            lines.push(Line::from(vec![
                Span::styled("  ◇ ", Style::default().fg(self.theme.tool)),
                Span::styled(
                    localized_delegation_status(self.locale, &job.status),
                    Style::default()
                        .fg(task_status_color(job.status.as_str(), &self.theme))
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "  {}  ·  子会话/{}",
                            short_id(&job.id),
                            short_id(&job.child_session_id)
                        )
                    } else {
                        format!(
                            "  {}  ·  child/{}",
                            short_id(&job.id),
                            short_id(&job.child_session_id)
                        )
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]));
            lines.push(Line::from(Span::styled(
                format!("     {}", truncate(&job.task.replace('\n', " "), 180)),
                Style::default().fg(self.theme.text_primary),
            )));
        }
        if self
            .delegations
            .iter()
            .filter(|job| job.parent_context_id == self.context_id)
            .all(|job| {
                !matches!(
                    job.status,
                    DelegationStatus::Queued | DelegationStatus::Running
                )
            })
        {
            lines.push(empty_state_line(
                self.tr("No active subagent delegations", "没有活跃的子代理委派"),
                self.theme.text_muted,
            ));
        }
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            self.tr(
                "Free-form Mind Frames appear only in the cognition view; the Runtime never guesses that they are tasks.",
                "自由认知帧仅在认知视图中呈现；运行时不会猜测它们是任务。",
            ),
            Style::default().fg(self.theme.text_muted),
        )));
        lines
    }

    fn mind_lines(&self) -> Vec<Line<'static>> {
        let Some(view) = self.context_view.as_ref() else {
            return vec![empty_state_line(
                self.tr(
                    "The shared cognition structure is loading",
                    "共享认知结构正在加载",
                ),
                self.theme.text_muted,
            )];
        };
        let mut lines = vec![
            Line::from(vec![
                Span::styled(
                    self.tr("SHARED MIND", "共享认知"),
                    Style::default()
                        .fg(self.theme.brand)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    format!(
                        "  ·  {}/{}  ·  {} {}",
                        self.tr("context", "上下文"),
                        short_id(&view.context_id),
                        self.tr("revision", "修订"),
                        view.state.version,
                    ),
                    Style::default().fg(self.theme.text_muted),
                ),
            ]),
            Line::from(Span::styled(
                if self.locale.is_chinese() {
                    format!(
                        "{} 个词元 / {} 硬上限 · 压力 {} · {} 个完整会话 + {} 个元数据会话",
                        compact_count(view.pressure.estimated_tokens),
                        compact_count(view.pressure.hard_limit),
                        localized_pressure(self.locale, &view.pressure.level),
                        view.session_working_set.full_session_ids.len(),
                        view.session_working_set.metadata_only_session_ids.len()
                    )
                } else {
                    format!(
                        "{} tokens / {} hard limit · pressure {} · {} full + {} metadata sessions",
                        compact_count(view.pressure.estimated_tokens),
                        compact_count(view.pressure.hard_limit),
                        localized_pressure(self.locale, &view.pressure.level),
                        view.session_working_set.full_session_ids.len(),
                        view.session_working_set.metadata_only_session_ids.len()
                    )
                },
                Style::default().fg(self.theme.text_muted),
            )),
            Line::from(""),
            section_title(
                self.tr("MIND FRAMES", "认知帧"),
                view.state.frames.len(),
                self.theme.text_secondary,
                self.theme.text_muted,
            ),
        ];
        for frame in &view.state.frames {
            let protected = if view.state.protected.contains(&frame.id) {
                self.tr(" · protected", " · 已保护")
            } else {
                ""
            };
            let selected = self.selected_frame_id.as_deref() == Some(frame.id.as_str());
            lines.push(Line::from(vec![
                Span::styled(
                    if selected { "▌ " } else { "  " },
                    Style::default().fg(if selected {
                        self.theme.focus
                    } else {
                        self.theme.border_subtle
                    }),
                ),
                Span::styled("◇ ", Style::default().fg(self.theme.focus)),
                Span::styled(
                    frame.id.clone(),
                    Style::default()
                        .fg(self.theme.text_secondary)
                        .add_modifier(if selected {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(
                            "  ·  修订 {}  ·  更新于版本 {}  ·  {} 个来源{protected}",
                            frame.revision,
                            frame.updated_version,
                            frame.sources.len()
                        )
                    } else {
                        format!(
                            "  ·  revision {}  ·  updated v{}  ·  {} source(s){protected}",
                            frame.revision,
                            frame.updated_version,
                            frame.sources.len()
                        )
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]));
            for body_line in truncate(&frame.body, 420).lines() {
                lines.push(Line::from(Span::styled(
                    format!("     {body_line}"),
                    Style::default().fg(self.theme.text_primary),
                )));
            }
            lines.push(Line::from(""));
        }
        if view.state.frames.is_empty() {
            lines.push(empty_state_line(
                self.tr(
                    "The shared cognition has not formed any Mind Frames yet",
                    "共享认知尚未形成任何认知帧",
                ),
                self.theme.text_muted,
            ));
            lines.push(Line::from(""));
        }

        lines.push(section_title(
            self.tr("RELATIONS", "关系"),
            view.state.relations.len(),
            self.theme.text_secondary,
            self.theme.text_muted,
        ));
        for relation in &view.state.relations {
            lines.push(Line::from(Span::styled(
                format!(
                    "  {}  —{}→  {}  ·  v{}",
                    relation.subject, relation.relation, relation.object, relation.created_version
                ),
                Style::default().fg(self.theme.text_secondary),
            )));
        }
        if view.state.relations.is_empty() {
            lines.push(empty_state_line(
                self.tr("No explicit relations", "没有显式关系"),
                self.theme.text_muted,
            ));
        }
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            if self.locale.is_chinese() {
                format!(
                    "已退役 {}  ·  已保护 {}  ·  检查点 {}  ·  按 Ctrl+K 或 Esc 返回对话",
                    view.state.retired.len(),
                    view.state.protected.len(),
                    view.state.checkpoints.len()
                )
            } else {
                format!(
                    "RETIRED {}  ·  PROTECTED {}  ·  CHECKPOINTS {}  ·  Ctrl+K / Esc to return",
                    view.state.retired.len(),
                    view.state.protected.len(),
                    view.state.checkpoints.len()
                )
            },
            Style::default().fg(self.theme.text_muted),
        )));
        lines
    }

    fn render_view_lines(&mut self, frame: &mut Frame<'_>, area: Rect, lines: Vec<Line<'static>>) {
        let centered = centered_content_rect(area, MAX_CONTENT_WIDTH);
        let inner = inset_rect(centered, 0, 1);
        let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false });
        let visual_lines = paragraph.line_count(inner.width);
        let viewport = usize::from(inner.height);
        let max_scroll = visual_lines.saturating_sub(viewport).min(u16::MAX as usize) as u16;
        self.view_scroll = self.view_scroll.min(max_scroll);
        frame.render_widget(paragraph.scroll((self.view_scroll, 0)), inner);
        if max_scroll > 0 && inner.width > 0 && inner.height > 0 {
            let scrollbar_x = if inner.right() < area.right() {
                inner.right()
            } else {
                inner.right().saturating_sub(1)
            };
            render_slim_scrollbar(
                frame,
                Rect::new(scrollbar_x, inner.y, 1, inner.height),
                self.view_scroll,
                max_scroll,
                viewport,
                false,
                &self.theme,
            );
        }
    }

    fn evaluation_panel_lines(&self, detailed: bool) -> Vec<Line<'static>> {
        let Some(view) = self.context_view.as_ref() else {
            return vec![empty_state_line(
                self.tr("Context is loading", "上下文正在加载"),
                self.theme.text_muted,
            )];
        };
        if view.active_activations.is_empty() {
            return vec![empty_state_line(
                self.tr("No active model evaluations", "没有活跃的模型求值"),
                self.theme.text_muted,
            )];
        }
        view.active_activations
            .iter()
            .flat_map(|item| {
                let mut headline = Vec::new();
                if matches!(item.status.as_str(), "running" | "active") {
                    headline.extend(self.cognitive_activity_spans(true));
                } else {
                    headline.push(Span::styled(
                        "● ",
                        Style::default().fg(task_status_color(item.status.as_str(), &self.theme)),
                    ));
                }
                headline.extend([
                    Span::styled(
                        localized_trigger_kind(self.locale, &item.trigger_kind),
                        Style::default()
                            .fg(self.theme.text_primary)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::raw("  "),
                    Span::styled(
                        format!(
                            " {} ",
                            localized_runtime_status(self.locale, item.status.as_str())
                        ),
                        Style::default()
                            .fg(task_status_color(item.status.as_str(), &self.theme))
                            .bg(self.theme.keycap_bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                ]);
                let mut lines = vec![Line::from(headline)];
                let meta = if self.locale.is_chinese() {
                    format!(
                        "  触发源 {}  ·  会话 {}",
                        item.trigger_kind,
                        short_id(&item.session_id)
                    )
                } else {
                    format!(
                        "  trigger {}  ·  session {}",
                        item.trigger_kind,
                        short_id(&item.session_id)
                    )
                };
                lines.push(Line::from(Span::styled(
                    if detailed {
                        format!(
                            "{meta}  ·  {} {}",
                            self.tr("activation", "激活"),
                            short_id(&item.id)
                        )
                    } else {
                        meta
                    },
                    Style::default().fg(self.theme.text_muted),
                )));
                lines
            })
            .collect()
    }

    fn background_panel_lines(&self, detailed: bool) -> Vec<Line<'static>> {
        let tasks = self.context_background_tasks();
        if tasks.is_empty() {
            return vec![empty_state_line(
                self.tr("No running background tasks", "没有运行中的后台任务"),
                self.theme.text_muted,
            )];
        }
        tasks
            .iter()
            .flat_map(|task| {
                let mut lines = vec![Line::from(vec![
                    Span::styled("● ", Style::default().fg(self.theme.success)),
                    Span::styled(
                        truncate(&task.command_preview.replace('\n', " "), 120),
                        Style::default().fg(self.theme.text_primary),
                    ),
                    Span::styled(
                        format!(
                            "  ·  {}",
                            localized_runtime_status(self.locale, &task.status)
                        ),
                        Style::default().fg(task_status_color(&task.status, &self.theme)),
                    ),
                ])];
                if detailed {
                    let mut detail = format!(
                        "  {} · {}/{} · {}{}",
                        short_id(&task.task_id),
                        self.tr("session", "会话"),
                        short_id(&task.session_id),
                        task.elapsed_secs,
                        self.tr("s", "秒"),
                    );
                    if let Some(due) = task.checkpoint_due_at.as_deref() {
                        detail.push_str(&format!(
                            " · {} g{} {}",
                            self.tr("checkpoint", "检查点"),
                            task.checkpoint_generation.unwrap_or(0),
                            due
                        ));
                    }
                    lines.push(Line::from(Span::styled(
                        detail,
                        Style::default().fg(self.theme.text_muted),
                    )));
                }
                lines
            })
            .collect()
    }

    fn execution_panel_lines(&self, detailed: bool) -> Vec<Line<'static>> {
        let activations = self
            .context_view
            .as_ref()
            .map(|view| view.active_activations.len())
            .unwrap_or_default();
        let background = self.context_background_tasks().len();
        if activations + background == 0 {
            return vec![empty_state_line(
                self.tr(
                    "No model evaluations or background tasks are running",
                    "没有正在执行的模型求值或后台任务",
                ),
                self.theme.text_muted,
            )];
        }

        let mut lines = Vec::new();
        if activations > 0 {
            lines.push(section_title(
                self.tr("EVALUATIONS", "求值"),
                activations,
                self.theme.tool,
                self.theme.text_muted,
            ));
            lines.extend(self.evaluation_panel_lines(detailed));
        }
        if background > 0 {
            if !lines.is_empty() {
                lines.push(Line::from(""));
            }
            lines.push(section_title(
                self.tr("BACKGROUND TASKS", "后台任务"),
                background,
                self.theme.success,
                self.theme.text_muted,
            ));
            lines.extend(self.background_panel_lines(detailed));
        }
        lines
    }

    fn thread_group_panel_lines(&self, detailed: bool) -> Vec<Line<'static>> {
        let Some(view) = self.context_view.as_ref() else {
            return Vec::new();
        };
        if view.thread_groups.is_empty() {
            return vec![empty_state_line(
                self.tr("No supervised Thread Groups", "没有受监督线程组"),
                self.theme.text_muted,
            )];
        }

        view.thread_groups
            .iter()
            .flat_map(|group| {
                let members = view
                    .thread_group_members
                    .iter()
                    .filter(|member| member.group_id == group.id)
                    .count();
                let outcomes = view
                    .thread_outcomes
                    .iter()
                    .filter(|outcome| {
                        view.thread_group_members.iter().any(|member| {
                            member.group_id == group.id && member.thread_id == outcome.thread_id
                        })
                    })
                    .count();
                let mut lines = vec![Line::from(vec![
                    Span::styled(
                        if group.status.as_str() == "open" {
                            "◆ "
                        } else {
                            "● "
                        },
                        Style::default().fg(if group.status.as_str() == "open" {
                            self.theme.warning
                        } else {
                            self.theme.success
                        }),
                    ),
                    Span::styled(
                        short_id(&group.id),
                        Style::default()
                            .fg(self.theme.text_primary)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        format!(
                            "  ·  {} / {}  ·  {} {outcomes}/{members}",
                            group.policy.as_str(),
                            group.status.as_str(),
                            self.tr("outcomes", "结果")
                        ),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ])];
                if detailed {
                    lines.push(Line::from(Span::styled(
                        format!(
                            "  {}:{} · generation {}{}",
                            group.supervisor_kind.as_str(),
                            short_id(&group.supervisor_id),
                            group.generation,
                            group
                                .barrier_event_id
                                .as_deref()
                                .map(|id| format!(" · barrier/{}", short_id(id)))
                                .unwrap_or_default()
                        ),
                        Style::default().fg(self.theme.text_muted),
                    )));
                }
                lines
            })
            .collect()
    }

    fn task_outline_lines(&self, row_width: usize) -> Vec<Line<'static>> {
        let objectives = self
            .objectives
            .iter()
            .filter(|objective| !objective.status.is_terminal())
            .collect::<Vec<_>>();
        let activations = self
            .context_view
            .as_ref()
            .map(|view| view.active_activations.as_slice())
            .unwrap_or_default();
        let thread_groups = self
            .context_view
            .as_ref()
            .map(|view| view.thread_groups.as_slice())
            .unwrap_or_default();
        let background = self.context_background_tasks();
        let delegations = self
            .delegations
            .iter()
            .filter(|job| {
                job.parent_context_id == self.context_id
                    && matches!(
                        job.status,
                        DelegationStatus::Queued | DelegationStatus::Running
                    )
            })
            .collect::<Vec<_>>();

        let mut lines = vec![section_title(
            self.tr("OBJECTIVES", "目标"),
            objectives.len(),
            self.theme.focus,
            self.theme.text_muted,
        )];
        if objectives.is_empty() {
            lines.push(empty_state_line(
                self.tr("No active objectives", "没有活跃目标"),
                self.theme.text_muted,
            ));
        }
        let max_title = row_width.saturating_sub(11).max(12);
        for objective in &objectives {
            let selected = self.selected_objective_id.as_deref() == Some(objective.id.as_str());
            let row_bg = if selected {
                self.theme.surface_selection
            } else {
                Color::Reset
            };
            let spans = vec![
                Span::styled(
                    if selected { "▌ " } else { "  " },
                    Style::default().fg(if selected {
                        self.theme.focus
                    } else {
                        self.theme.border_subtle
                    }),
                ),
                Span::styled(
                    objective_status_marker(objective.status),
                    Style::default().fg(objective_status_color(objective.status, &self.theme)),
                ),
                Span::styled(
                    format!(
                        " {}  r{}",
                        truncate_display_width(
                            &objective.stated_objective.replace('\n', " "),
                            max_title,
                        ),
                        objective.revision
                    ),
                    Style::default()
                        .fg(self.theme.text_primary)
                        .add_modifier(if selected {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
            ];
            lines.push(pad_line_to_width(spans, row_width, row_bg));
            if let Some(wait) = objective.wait_condition.as_ref() {
                lines.push(Line::from(Span::styled(
                    format!("      ◷ {}", format_objective_wait(wait, self.locale)),
                    Style::default().fg(self.theme.warning),
                )));
            }
        }

        lines.push(Line::from(""));
        lines.push(section_title(
            self.tr("EXECUTION", "执行"),
            activations.len() + background.len() + thread_groups.len(),
            self.theme.success,
            self.theme.text_muted,
        ));
        let has_active_objectives = !objectives.is_empty();
        for (index, activation) in activations.iter().take(5).enumerate() {
            let highlighted = !has_active_objectives && index == 0;
            let row_bg = if highlighted {
                self.theme.surface_selection
            } else {
                Color::Reset
            };
            let mut spans = vec![Span::styled(
                if highlighted { "▌ " } else { "  " },
                Style::default().fg(if highlighted {
                    self.theme.focus
                } else {
                    self.theme.border_subtle
                }),
            )];
            if matches!(activation.status.as_str(), "running" | "active") {
                spans.extend(self.cognitive_activity_spans(true));
            } else {
                spans.push(Span::styled(
                    "● ",
                    Style::default().fg(task_status_color(activation.status.as_str(), &self.theme)),
                ));
            }
            let status_label = localized_runtime_status(self.locale, activation.status.as_str());
            let trigger_budget = row_width
                .saturating_sub(6 + UnicodeWidthStr::width(status_label.as_str()))
                .max(10);
            spans.extend([
                Span::styled(
                    truncate_display_width(
                        &localized_trigger_kind(self.locale, &activation.trigger_kind),
                        trigger_budget,
                    ),
                    Style::default()
                        .fg(if highlighted {
                            self.theme.text_primary
                        } else {
                            self.theme.text_secondary
                        })
                        .add_modifier(if highlighted {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
                Span::styled(
                    format!("  {status_label}"),
                    Style::default().fg(task_status_color(activation.status.as_str(), &self.theme)),
                ),
            ]);
            lines.push(pad_line_to_width(spans, row_width, row_bg));
        }
        for task in background.iter().take(4) {
            lines.push(Line::from(vec![
                Span::styled("  ● ", Style::default().fg(self.theme.success)),
                Span::styled(
                    truncate(&task.command_preview.replace('\n', " "), 34),
                    Style::default().fg(self.theme.text_secondary),
                ),
                Span::styled(
                    format!("  {}", localized_runtime_status(self.locale, &task.status)),
                    Style::default().fg(task_status_color(&task.status, &self.theme)),
                ),
            ]));
        }
        for group in thread_groups.iter().take(4) {
            lines.push(Line::from(vec![
                Span::styled("  ├ ", Style::default().fg(self.theme.focus)),
                Span::styled(
                    format!("{} · {}", short_id(&group.id), group.status.as_str()),
                    Style::default().fg(self.theme.text_secondary),
                ),
            ]));
        }
        if activations.is_empty() && background.is_empty() && thread_groups.is_empty() {
            lines.push(empty_state_line(
                self.tr("No work in flight", "没有正在执行的工作"),
                self.theme.text_muted,
            ));
        }

        lines.push(Line::from(""));
        lines.push(section_title(
            self.tr("DELEGATIONS", "委派"),
            delegations.len(),
            self.theme.tool,
            self.theme.text_muted,
        ));
        if delegations.is_empty() {
            lines.push(empty_state_line(
                self.tr("No active delegations", "没有活跃委派"),
                self.theme.text_muted,
            ));
        }
        for job in delegations.into_iter().take(4) {
            lines.push(Line::from(vec![
                Span::styled("  ◇ ", Style::default().fg(self.theme.tool)),
                Span::styled(
                    truncate(&job.task.replace('\n', " "), 38),
                    Style::default().fg(self.theme.text_secondary),
                ),
            ]));
        }
        lines
    }

    fn task_detail_lines(&self) -> Vec<Line<'static>> {
        let selected = self
            .objectives
            .iter()
            .find(|objective| {
                !objective.status.is_terminal()
                    && self.selected_objective_id.as_deref() == Some(objective.id.as_str())
            })
            .or_else(|| {
                self.objectives
                    .iter()
                    .find(|objective| !objective.status.is_terminal())
            });
        let mut lines = Vec::new();
        if let Some(objective) = selected {
            lines.extend([
                Line::from(Span::styled(
                    format!(
                        "{} · {}",
                        self.tr("OBJECTIVE", "目标"),
                        short_id(&objective.id)
                    ),
                    Style::default().fg(self.theme.focus),
                )),
                Line::from(Span::styled(
                    objective.stated_objective.clone(),
                    Style::default()
                        .fg(self.theme.text_primary)
                        .add_modifier(Modifier::BOLD),
                )),
                Line::from(""),
                Line::from(vec![
                    Span::styled(
                        format!("{}  ", self.tr("Status", "状态")),
                        Style::default().fg(self.theme.text_muted),
                    ),
                    Span::styled(
                        localized_objective_status(self.locale, objective.status),
                        Style::default().fg(objective_status_color(objective.status, &self.theme)),
                    ),
                    Span::styled(
                        format!("  ·  r{}", objective.revision),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]),
            ]);
            if let Some(wait) = objective.wait_condition.as_ref() {
                lines.push(Line::from(Span::styled(
                    format!(
                        "{}  ◷ {}",
                        self.tr("Waiting", "等待"),
                        format_objective_wait(wait, self.locale)
                    ),
                    Style::default().fg(self.theme.warning),
                )));
            }
            if let Some(reason) = objective.status_reason.as_deref() {
                lines.push(Line::from(""));
                lines.push(Line::from(Span::styled(
                    reason.to_string(),
                    Style::default().fg(self.theme.text_secondary),
                )));
            }
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                "─".repeat(44),
                Style::default().fg(self.theme.border_subtle),
            )));
            lines.push(Line::from(""));
        }

        let activity_count = self.runtime_task_counts().0 + self.runtime_task_counts().2;
        lines.push(section_title(
            self.tr("CURRENT ACTIVITY", "当前活动"),
            activity_count,
            self.theme.success,
            self.theme.text_muted,
        ));
        lines.extend(self.execution_panel_lines(selected.is_none() || self.show_task_diagnostics));
        let groups = self.thread_group_panel_lines(self.show_task_diagnostics);
        if self
            .context_view
            .as_ref()
            .is_some_and(|view| !view.thread_groups.is_empty())
        {
            lines.push(Line::from(""));
            lines.push(section_title(
                self.tr("THREAD GROUPS", "线程组"),
                self.context_view
                    .as_ref()
                    .map(|view| view.thread_groups.len())
                    .unwrap_or_default(),
                self.theme.focus,
                self.theme.text_muted,
            ));
            lines.extend(groups);
        }
        if selected.is_none() {
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                self.tr(
                    "No active long-running objective · Press D to toggle diagnostics",
                    "当前无活跃长期目标 · 按 D 切换诊断详情",
                ),
                Style::default().fg(self.theme.text_muted),
            )));
        }
        lines
    }

    fn render_secondary_view_header(&self, frame: &mut Frame<'_>, area: Rect) {
        if area.height < 2 || area.width == 0 {
            return;
        }
        let header_row = Rect::new(area.x, area.y, area.width, 1);
        let divider_row = Rect::new(area.x, area.y.saturating_add(1), area.width, 1);

        let mut left_spans = vec![Span::styled(
            format!("{BRAND_MARK} "),
            Style::default()
                .fg(self.theme.focus)
                .add_modifier(Modifier::BOLD),
        )];
        match self.active_view {
            UiView::Tasks => {
                let (activations, objectives, background, delegations) = self.runtime_task_counts();
                let thread_groups = self
                    .context_view
                    .as_ref()
                    .map(|view| view.thread_groups.len())
                    .unwrap_or_default();
                let running = activations + background + thread_groups;
                left_spans.extend([
                    Span::styled(
                        self.tr("TASKS & EXECUTION", "任务与执行"),
                        Style::default()
                            .fg(self.theme.text_primary)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled("  ·  ", Style::default().fg(self.theme.border_strong)),
                    Span::styled(
                        format!("{objectives} "),
                        Style::default().fg(if objectives > 0 {
                            self.theme.focus
                        } else {
                            self.theme.text_muted
                        }),
                    ),
                    Span::styled(
                        self.tr("objectives", "目标"),
                        Style::default().fg(self.theme.text_muted),
                    ),
                    Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                    Span::styled(
                        format!("{running} "),
                        Style::default().fg(if running > 0 {
                            self.theme.success
                        } else {
                            self.theme.text_muted
                        }),
                    ),
                    Span::styled(
                        self.tr("running", "执行"),
                        Style::default().fg(self.theme.text_muted),
                    ),
                    Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                    Span::styled(
                        format!("{delegations} "),
                        Style::default().fg(if delegations > 0 {
                            self.theme.tool
                        } else {
                            self.theme.text_muted
                        }),
                    ),
                    Span::styled(
                        self.tr("delegations", "委派"),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]);
                if self.show_task_diagnostics {
                    left_spans.push(Span::raw("  "));
                    left_spans.push(Span::styled(
                        self.tr(" Diagnostics ", " 诊断 "),
                        Style::default()
                            .fg(self.theme.brand)
                            .bg(self.theme.keycap_bg)
                            .add_modifier(Modifier::BOLD),
                    ));
                }
            }
            UiView::Mind => {
                left_spans.push(Span::styled(
                    self.tr("SHARED COGNITION", "共享认知"),
                    Style::default()
                        .fg(self.theme.text_primary)
                        .add_modifier(Modifier::BOLD),
                ));
                if let Some(view) = self.context_view.as_ref() {
                    left_spans.extend([
                        Span::styled("  ·  ", Style::default().fg(self.theme.border_strong)),
                        Span::styled(
                            if self.locale.is_chinese() {
                                format!(
                                    "{} 帧 · r{} · ",
                                    view.state.frames.len(),
                                    view.state.version
                                )
                            } else {
                                format!(
                                    "{} frames · r{} · ",
                                    view.state.frames.len(),
                                    view.state.version
                                )
                            },
                            Style::default().fg(self.theme.text_muted),
                        ),
                        Span::styled(
                            localized_pressure(self.locale, &view.pressure.level),
                            Style::default().fg(pressure_color(&view.pressure.level, &self.theme)),
                        ),
                    ]);
                } else {
                    left_spans.push(Span::styled(
                        self.tr("  ·  loading", "  ·  加载中"),
                        Style::default().fg(self.theme.text_muted),
                    ));
                }
            }
            UiView::Conversation => {}
        }

        let nav_spans = match self.active_view {
            UiView::Tasks => vec![
                Span::styled(
                    self.tr(" Ctrl+T Tasks ", " Ctrl+T 任务 "),
                    Style::default()
                        .fg(self.theme.focus)
                        .bg(self.theme.keycap_bg)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                Span::styled(
                    self.tr("Ctrl+K Mind", "Ctrl+K 认知"),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                Span::styled(
                    self.tr("Esc Back", "Esc 返回"),
                    Style::default().fg(self.theme.text_muted),
                ),
            ],
            UiView::Mind => vec![
                Span::styled(
                    self.tr("Ctrl+T Tasks", "Ctrl+T 任务"),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                Span::styled(
                    self.tr(" Ctrl+K Mind ", " Ctrl+K 认知 "),
                    Style::default()
                        .fg(self.theme.focus)
                        .bg(self.theme.keycap_bg)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                Span::styled(
                    self.tr("Esc Back", "Esc 返回"),
                    Style::default().fg(self.theme.text_muted),
                ),
            ],
            UiView::Conversation => Vec::new(),
        };

        let left_w = spans_display_width(&left_spans);
        let nav_w = spans_display_width(&nav_spans);
        if usize::from(area.width) >= left_w + nav_w + 4 && !nav_spans.is_empty() {
            let cols = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Min(1), Constraint::Length(nav_w as u16)])
                .split(header_row);
            frame.render_widget(Paragraph::new(Line::from(left_spans)), cols[0]);
            frame.render_widget(
                Paragraph::new(Line::from(nav_spans)).alignment(Alignment::Right),
                cols[1],
            );
        } else {
            frame.render_widget(Paragraph::new(Line::from(left_spans)), header_row);
        }

        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "─".repeat(usize::from(area.width)),
                Style::default().fg(self.theme.border_subtle),
            ))),
            divider_row,
        );
    }

    fn render_split_cards(
        &mut self,
        frame: &mut Frame<'_>,
        area: Rect,
        left_title: String,
        left_lines: Vec<Line<'static>>,
        right_title: String,
        right_lines: Vec<Line<'static>>,
    ) {
        let panes = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([
                Constraint::Percentage(37),
                Constraint::Length(1),
                Constraint::Min(1),
            ])
            .split(area);
        self.last_split_left_area = Some(panes[0]);
        let left_border = if self.focus == UiFocus::Content {
            self.theme.border_strong
        } else {
            self.theme.border_subtle
        };
        let mut left_block = Block::default()
            .title(Line::from(Span::styled(
                format!(" {left_title} "),
                Style::default()
                    .fg(self.theme.text_secondary)
                    .add_modifier(Modifier::BOLD),
            )))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(left_border))
            .padding(ratatui::widgets::Padding::new(1, 1, 1, 0));
        let mut right_block = Block::default()
            .title(Line::from(Span::styled(
                format!(" {right_title} "),
                Style::default()
                    .fg(self.theme.text_secondary)
                    .add_modifier(Modifier::BOLD),
            )))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(self.theme.border_subtle))
            .padding(ratatui::widgets::Padding::new(2, 2, 1, 0));
        if self.theme.uses_surfaces() {
            left_block = left_block.style(Style::default().bg(self.theme.surface_subtle));
            right_block = right_block.style(Style::default().bg(self.theme.surface_subtle));
        }
        let left_inner = left_block.inner(panes[0]);
        frame.render_widget(left_block, panes[0]);
        if left_inner.width > 0 && left_inner.height > 0 {
            let selected_idx = left_lines
                .iter()
                .position(|line| {
                    line.spans
                        .first()
                        .is_some_and(|span| span.content.as_ref() == "▌ ")
                })
                .unwrap_or(0);
            let selected_visual_start = if selected_idx == 0 {
                0
            } else {
                Paragraph::new(left_lines[..selected_idx].to_vec())
                    .wrap(Wrap { trim: false })
                    .line_count(left_inner.width)
            };
            let selected_visual_end = if left_lines.is_empty() {
                0
            } else {
                Paragraph::new(left_lines[..=selected_idx].to_vec())
                    .wrap(Wrap { trim: false })
                    .line_count(left_inner.width)
            };
            let left_paragraph = Paragraph::new(left_lines).wrap(Wrap { trim: false });
            let total_rows = left_paragraph.line_count(left_inner.width);
            let viewport = usize::from(left_inner.height);
            let max_left_scroll = total_rows.saturating_sub(viewport).min(u16::MAX as usize) as u16;
            let desired_scroll = selected_visual_end
                .saturating_sub(viewport)
                .min(selected_visual_start);
            let left_scroll = (desired_scroll.min(u16::MAX as usize) as u16).min(max_left_scroll);
            frame.render_widget(left_paragraph.scroll((left_scroll, 0)), left_inner);
            if max_left_scroll > 0 {
                let scrollbar_x = left_inner.right().min(panes[0].right().saturating_sub(2));
                render_slim_scrollbar(
                    frame,
                    Rect::new(scrollbar_x, left_inner.y, 1, left_inner.height),
                    left_scroll,
                    max_left_scroll,
                    viewport,
                    false,
                    &self.theme,
                );
            }
        }
        let right_inner = right_block.inner(panes[2]);
        frame.render_widget(right_block, panes[2]);
        if right_inner.width > 0 && right_inner.height > 0 {
            let paragraph = Paragraph::new(right_lines).wrap(Wrap { trim: false });
            let visual_lines = paragraph.line_count(right_inner.width);
            let viewport = usize::from(right_inner.height);
            let max_scroll = visual_lines.saturating_sub(viewport).min(u16::MAX as usize) as u16;
            self.view_scroll = self.view_scroll.min(max_scroll);
            frame.render_widget(paragraph.scroll((self.view_scroll, 0)), right_inner);
            if max_scroll > 0 {
                let scrollbar_x = right_inner.right().min(panes[2].right().saturating_sub(2));
                render_slim_scrollbar(
                    frame,
                    Rect::new(scrollbar_x, right_inner.y, 1, right_inner.height),
                    self.view_scroll,
                    max_scroll,
                    viewport,
                    false,
                    &self.theme,
                );
            }
        }
    }

    fn render_tasks_view(&mut self, frame: &mut Frame<'_>, area: Rect) {
        if area.width < 94 || area.height < 16 {
            self.last_split_left_area = None;
            let lines = if self.show_task_diagnostics {
                self.task_diagnostic_lines()
            } else {
                self.task_overview_lines()
            };
            if area.height >= 6 {
                let centered = centered_content_rect(area, MAX_CONTENT_WIDTH);
                let sections = Layout::default()
                    .direction(Direction::Vertical)
                    .constraints([Constraint::Length(2), Constraint::Min(1)])
                    .split(centered);
                self.render_secondary_view_header(frame, sections[0]);
                self.render_view_lines(frame, sections[1], lines);
            } else {
                self.render_view_lines(frame, area, lines);
            }
            return;
        }

        let inner = centered_content_rect(area, MAX_CONTENT_WIDTH);
        let sections = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(2), Constraint::Min(1)])
            .split(inner);
        self.render_secondary_view_header(frame, sections[0]);
        let body_area = Rect::new(
            sections[1].x,
            sections[1].y.saturating_add(1),
            sections[1].width,
            sections[1].height.saturating_sub(1),
        );

        let (activations, objectives, background, delegations) = self.runtime_task_counts();
        let thread_groups = self
            .context_view
            .as_ref()
            .map(|view| view.thread_groups.len())
            .unwrap_or_default();
        let total = activations + objectives + background + delegations + thread_groups;
        if total == 0 {
            self.last_split_left_area = None;
            self.render_tasks_empty_state(frame, body_area);
            return;
        }

        let outline_width = usize::from(body_area.width * 37 / 100)
            .saturating_sub(4)
            .max(16);
        let left_lines = self.task_outline_lines(outline_width);
        let right_lines = self.task_detail_lines();
        let right_title = if self.show_task_diagnostics {
            self.tr("Detail · Diagnostics", "详情 · 诊断").to_string()
        } else {
            self.tr("Detail", "详情").to_string()
        };
        self.render_split_cards(
            frame,
            body_area,
            self.tr("Outline", "大纲").to_string(),
            left_lines,
            right_title,
            right_lines,
        );
    }

    fn render_tasks_empty_state(&self, frame: &mut Frame<'_>, area: Rect) {
        let card_area = modal_rect(area, 76, 7, 92, 55);
        let mut block = Block::default()
            .title(Line::from(vec![
                Span::raw(" "),
                Span::styled(
                    BRAND_MARK,
                    Style::default()
                        .fg(self.theme.focus)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    format!(" {}  0 ", self.tr("TASKS & EXECUTION", "任务与执行")),
                    Style::default()
                        .fg(self.theme.focus)
                        .add_modifier(Modifier::BOLD),
                ),
            ]))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(self.theme.border_subtle))
            .padding(ratatui::widgets::Padding::new(2, 2, 1, 1));
        if self.theme.uses_surfaces() {
            block = block.style(Style::default().bg(self.theme.surface_subtle));
        }
        frame.render_widget(
            Paragraph::new(vec![
                Line::from(Span::styled(
                    self.tr("○  No tasks are running", "○  当前没有进行中的任务"),
                    Style::default().fg(self.theme.text_secondary),
                )),
                Line::from(Span::styled(
                    self.tr(
                        "New objectives, executions, and delegations will appear here by level.",
                        "新的目标、执行任务和委派会按层级出现在这里。",
                    ),
                    Style::default().fg(self.theme.text_muted),
                )),
            ])
            .wrap(Wrap { trim: false })
            .block(block),
            card_area,
        );
    }

    fn mind_outline_lines(&self, row_width: usize) -> Vec<Line<'static>> {
        let Some(view) = self.context_view.as_ref() else {
            return vec![empty_state_line(
                self.tr("Shared cognition is loading", "共享认知正在加载"),
                self.theme.text_muted,
            )];
        };
        let mut lines = vec![section_title(
            self.tr("MIND FRAMES", "认知帧"),
            view.state.frames.len(),
            self.theme.focus,
            self.theme.text_muted,
        )];
        let max_id = row_width.saturating_sub(11).max(12);
        for context_frame in &view.state.frames {
            let protected = view.state.protected.contains(&context_frame.id);
            let selected = self.selected_frame_id.as_deref() == Some(context_frame.id.as_str());
            let row_bg = if selected {
                self.theme.surface_selection
            } else {
                Color::Reset
            };
            let spans = vec![
                Span::styled(
                    if selected { "▌ " } else { "  " },
                    Style::default().fg(if selected {
                        self.theme.focus
                    } else {
                        self.theme.border_subtle
                    }),
                ),
                Span::styled(
                    if protected { "◆ " } else { "◇ " },
                    Style::default().fg(if protected {
                        self.theme.brand
                    } else {
                        self.theme.text_muted
                    }),
                ),
                Span::styled(
                    truncate_display_width(&context_frame.id, max_id),
                    Style::default()
                        .fg(self.theme.text_primary)
                        .add_modifier(if selected {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
                Span::styled(
                    format!("  r{}", context_frame.revision),
                    Style::default().fg(self.theme.text_muted),
                ),
            ];
            lines.push(pad_line_to_width(spans, row_width, row_bg));
        }
        lines
    }

    fn mind_detail_lines(&self) -> Vec<Line<'static>> {
        let Some(view) = self.context_view.as_ref() else {
            return vec![empty_state_line(
                self.tr("Shared cognition is loading", "共享认知正在加载"),
                self.theme.text_muted,
            )];
        };
        let Some(context_frame) = view
            .state
            .frames
            .iter()
            .find(|frame| self.selected_frame_id.as_deref() == Some(frame.id.as_str()))
            .or_else(|| view.state.frames.first())
        else {
            return Vec::new();
        };
        let protected = view.state.protected.contains(&context_frame.id);
        let mut lines = vec![
            Line::from(Span::styled(
                format!(
                    "{} · {}",
                    self.tr("FRAME", "认知帧"),
                    short_id(&context_frame.id)
                ),
                Style::default().fg(self.theme.focus),
            )),
            Line::from(Span::styled(
                context_frame.id.clone(),
                Style::default()
                    .fg(self.theme.text_primary)
                    .add_modifier(Modifier::BOLD),
            )),
            Line::from(""),
            Line::from(vec![
                Span::styled(
                    format!("{}  ", self.tr("Revision", "修订")),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(
                    format!("r{}", context_frame.revision),
                    Style::default().fg(self.theme.text_secondary),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!("  ·  {} 个来源", context_frame.sources.len())
                    } else {
                        format!("  ·  {} sources", context_frame.sources.len())
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(
                    if protected {
                        self.tr("  ·  protected", "  ·  已保护")
                    } else {
                        ""
                    },
                    Style::default().fg(self.theme.brand),
                ),
            ]),
            Line::from(""),
            Line::from(Span::styled(
                "─".repeat(44),
                Style::default().fg(self.theme.border_subtle),
            )),
            Line::from(""),
        ];
        lines.extend(sexpr_reader_lines(&context_frame.body, &self.theme));
        if !context_frame.sources.is_empty() {
            lines.push(Line::from(""));
            lines.push(section_title(
                self.tr("SOURCES", "来源"),
                context_frame.sources.len(),
                self.theme.text_secondary,
                self.theme.text_muted,
            ));
            for source in context_frame.sources.iter().take(8) {
                lines.push(Line::from(vec![
                    Span::styled("  ↳ ", Style::default().fg(self.theme.text_muted)),
                    Span::styled(
                        source.clone(),
                        Style::default().fg(self.theme.text_secondary),
                    ),
                ]));
            }
        }
        let related = view
            .state
            .relations
            .iter()
            .filter(|relation| {
                relation.subject == context_frame.id || relation.object == context_frame.id
            })
            .collect::<Vec<_>>();
        if !related.is_empty() {
            lines.push(Line::from(""));
            lines.push(section_title(
                self.tr("RELATIONS", "关系"),
                related.len(),
                self.theme.tool,
                self.theme.text_muted,
            ));
            for relation in related.into_iter().take(6) {
                lines.push(Line::from(Span::styled(
                    format!(
                        "  {} —{}→ {}",
                        relation.subject, relation.relation, relation.object
                    ),
                    Style::default().fg(self.theme.text_secondary),
                )));
            }
        }
        let meter_width = 16usize;
        let filled = if view.pressure.hard_limit == 0 {
            0
        } else {
            ((view.pressure.estimated_tokens as u128 * meter_width as u128)
                / view.pressure.hard_limit as u128)
                .min(meter_width as u128) as usize
        };
        let empty = meter_width.saturating_sub(filled);
        lines.push(Line::from(""));
        lines.push(Line::from(vec![
            Span::styled(
                format!("{}  ", self.tr("Pressure", "压力")),
                Style::default().fg(self.theme.text_muted),
            ),
            Span::styled(
                "█".repeat(filled),
                Style::default().fg(pressure_color(&view.pressure.level, &self.theme)),
            ),
            Span::styled(
                "░".repeat(empty),
                Style::default().fg(self.theme.border_subtle),
            ),
            Span::styled(
                format!(
                    "  {}",
                    localized_pressure(self.locale, &view.pressure.level)
                ),
                Style::default()
                    .fg(pressure_color(&view.pressure.level, &self.theme))
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!(
                    "  ·  {} / {}",
                    compact_count(view.pressure.estimated_tokens),
                    compact_count(view.pressure.hard_limit)
                ),
                Style::default().fg(self.theme.text_muted),
            ),
        ]));
        lines
    }

    fn render_mind_view(&mut self, frame: &mut Frame<'_>, area: Rect) {
        if area.width < 94 || area.height < 16 {
            self.last_split_left_area = None;
            let lines = self.mind_lines();
            if area.height >= 6 {
                let centered = centered_content_rect(area, MAX_CONTENT_WIDTH);
                let sections = Layout::default()
                    .direction(Direction::Vertical)
                    .constraints([Constraint::Length(2), Constraint::Min(1)])
                    .split(centered);
                self.render_secondary_view_header(frame, sections[0]);
                self.render_view_lines(frame, sections[1], lines);
            } else {
                self.render_view_lines(frame, area, lines);
            }
            return;
        }
        let Some(view) = self.context_view.as_ref() else {
            self.last_split_left_area = None;
            self.render_view_lines(
                frame,
                area,
                vec![empty_state_line(
                    self.tr(
                        "The shared cognition structure is loading",
                        "共享认知结构正在加载",
                    ),
                    self.theme.text_muted,
                )],
            );
            return;
        };

        let inner = centered_content_rect(area, MAX_CONTENT_WIDTH);
        let sections = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(2), Constraint::Min(1)])
            .split(inner);
        self.render_secondary_view_header(frame, sections[0]);
        let body_area = Rect::new(
            sections[1].x,
            sections[1].y.saturating_add(1),
            sections[1].width,
            sections[1].height.saturating_sub(1),
        );

        if view.state.frames.is_empty() {
            self.last_split_left_area = None;
            self.render_mind_empty_state(frame, body_area, view.state.version);
            return;
        }

        let outline_width = usize::from(body_area.width * 37 / 100)
            .saturating_sub(4)
            .max(16);
        let left_lines = self.mind_outline_lines(outline_width);
        let right_lines = self.mind_detail_lines();
        self.render_split_cards(
            frame,
            body_area,
            self.tr("Frames", "认知帧").to_string(),
            left_lines,
            self.tr("Frame Detail", "帧详情").to_string(),
            right_lines,
        );
    }

    fn render_mind_empty_state(&self, frame: &mut Frame<'_>, area: Rect, version: u64) {
        let card_area = modal_rect(area, 78, 7, 92, 55);
        let mut block = Block::default()
            .title(Line::from(vec![
                Span::raw(" "),
                Span::styled(
                    BRAND_MARK,
                    Style::default()
                        .fg(self.theme.focus)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!(" 认知帧  0  ·  r{version} ")
                    } else {
                        format!(" MIND FRAMES  0  ·  r{version} ")
                    },
                    Style::default()
                        .fg(self.theme.focus)
                        .add_modifier(Modifier::BOLD),
                ),
            ]))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(self.theme.border_subtle))
            .padding(ratatui::widgets::Padding::new(2, 2, 1, 1));
        if self.theme.uses_surfaces() {
            block = block.style(Style::default().bg(self.theme.surface_subtle));
        }
        frame.render_widget(
            Paragraph::new(vec![
                Line::from(Span::styled(
                    self.tr(
                        "○  The shared cognition has not formed any Mind Frames yet",
                        "○  共享认知尚未形成任何认知帧",
                    ),
                    Style::default().fg(self.theme.text_secondary),
                )),
                Line::from(Span::styled(
                    self.tr(
                        "The agent creates them autonomously when goals, constraints, or experience should persist.",
                        "代理会在需要保留目标、约束或经验时自主创建。",
                    ),
                    Style::default().fg(self.theme.text_muted),
                )),
            ])
            .wrap(Wrap { trim: false })
            .block(block),
            card_area,
        );
    }

    fn studio_card_row(
        &self,
        left: Vec<Span<'static>>,
        right: Vec<Span<'static>>,
        card_width: usize,
    ) -> Line<'static> {
        let bg = self.theme.surface_subtle;
        let inner_w = card_width.saturating_sub(4);
        let left_w = spans_display_width(&left);
        let right_w = spans_display_width(&right);
        let mut spans = vec![
            Span::styled("│", Style::default().fg(self.theme.border_subtle)),
            Span::styled(" ", Style::default().bg(bg)),
        ];
        for mut span in left {
            if span.style.bg.is_none() && bg != Color::Reset {
                span.style = span.style.bg(bg);
            }
            spans.push(span);
        }
        if right_w > 0 && left_w.saturating_add(right_w).saturating_add(2) <= inner_w {
            let gap = inner_w - left_w - right_w;
            spans.push(Span::styled(" ".repeat(gap), Style::default().bg(bg)));
            for mut span in right {
                if span.style.bg.is_none() && bg != Color::Reset {
                    span.style = span.style.bg(bg);
                }
                spans.push(span);
            }
        } else if left_w < inner_w {
            spans.push(Span::styled(
                " ".repeat(inner_w - left_w),
                Style::default().bg(bg),
            ));
        }
        spans.push(Span::styled(" ", Style::default().bg(bg)));
        spans.push(Span::styled(
            "│",
            Style::default().fg(self.theme.border_subtle),
        ));
        Line::from(spans)
    }

    fn startup_lines(&self, width: u16) -> Vec<Line<'static>> {
        let card_width = width as usize;
        if card_width < 44 {
            let summary = truncate_display_width(
                &format!("{} · {}", self.working_directory, self.model),
                card_width.saturating_sub(2).max(1),
            );
            return vec![
                Line::from(""),
                Line::from(vec![
                    Span::styled(
                        format!("  {BRAND_MARK} "),
                        Style::default()
                            .fg(self.theme.brand)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        "Morphz",
                        Style::default()
                            .fg(self.theme.text_primary)
                            .add_modifier(Modifier::BOLD),
                    ),
                ]),
                Line::from(Span::styled(
                    format!("  {summary}"),
                    Style::default().fg(self.theme.text_muted),
                )),
                Line::from(""),
            ];
        }

        let mut top_spans = vec![
            Span::styled("╭─ ", Style::default().fg(self.theme.border_subtle)),
            Span::styled(
                format!("{BRAND_MARK} "),
                Style::default()
                    .fg(self.theme.brand)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                "Morphz",
                Style::default()
                    .fg(self.theme.text_primary)
                    .add_modifier(Modifier::BOLD),
            ),
        ];
        let tagline = self.tagline();
        let tagline_w = UnicodeWidthStr::width(tagline);
        if spans_display_width(&top_spans) + 3 + tagline_w + 3 <= card_width {
            top_spans.push(Span::styled(
                " · ",
                Style::default().fg(self.theme.border_strong),
            ));
            top_spans.push(Span::styled(
                tagline.to_string(),
                Style::default().fg(self.theme.text_muted),
            ));
        }
        top_spans.push(Span::raw(" "));
        let fill = card_width
            .saturating_sub(spans_display_width(&top_spans))
            .saturating_sub(1);
        top_spans.push(Span::styled(
            format!("{}╮", "─".repeat(fill)),
            Style::default().fg(self.theme.border_subtle),
        ));

        let inner_w = card_width.saturating_sub(4);
        let (row_one, row_two) = if card_width >= 68 {
            let dir_label = self.tr("Directory", "目录");
            let model_label = self.tr("Model", "模型");
            let max_right_val = (inner_w / 2)
                .saturating_sub(UnicodeWidthStr::width(model_label) + 4)
                .max(8);
            let model_val = truncate_display_width(&self.model, max_right_val);
            let right_one = vec![
                Span::styled(
                    format!("{model_label}  "),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(model_val, Style::default().fg(self.theme.text_primary)),
            ];
            let max_left_val = inner_w
                .saturating_sub(spans_display_width(&right_one) + 2)
                .saturating_sub(UnicodeWidthStr::width(dir_label) + 2)
                .max(8);
            let dir_val = truncate_display_width(&self.working_directory, max_left_val);
            let left_one = vec![
                Span::styled(
                    format!("{dir_label}  "),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(dir_val, Style::default().fg(self.theme.text_secondary)),
            ];

            let session_label = self.tr("Session", "会话");
            let session_name = self
                .session_title
                .as_deref()
                .filter(|title| !title.trim().is_empty())
                .unwrap_or("main");
            let ctx_short = short_id(&self.context_id);
            let hint_pairs = [
                ("Ctrl+P", self.tr("Control", "控制")),
                ("?", self.tr("Help", "帮助")),
            ];
            let right_two = join_key_hints(
                &hint_pairs,
                &self.theme,
                self.theme.surface_subtle,
                false,
                false,
            )
            .spans;
            let right_two_w = spans_display_width(&right_two);
            let reserved_left = UnicodeWidthStr::width(session_label)
                + 2
                + 3
                + UnicodeWidthStr::width(ctx_short.as_str());
            let max_session_w = inner_w
                .saturating_sub(right_two_w + 2 + reserved_left)
                .max(6);
            let left_two = vec![
                Span::styled(
                    format!("{session_label}  "),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(
                    truncate_display_width(session_name, max_session_w),
                    Style::default().fg(self.theme.text_secondary),
                ),
                Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                Span::styled(ctx_short, Style::default().fg(self.theme.text_muted)),
            ];
            (
                self.studio_card_row(left_one, right_one, card_width),
                self.studio_card_row(left_two, right_two, card_width),
            )
        } else {
            let row_one = self.studio_card_row(
                vec![Span::styled(
                    truncate_display_width(tagline, inner_w),
                    Style::default().fg(self.theme.text_muted),
                )],
                Vec::new(),
                card_width,
            );
            let compact_meta = truncate_display_width(
                &format!("{} · {}", self.working_directory, self.model),
                inner_w,
            );
            let row_two = self.studio_card_row(
                vec![Span::styled(
                    compact_meta,
                    Style::default().fg(self.theme.text_secondary),
                )],
                Vec::new(),
                card_width,
            );
            (row_one, row_two)
        };

        let bottom = Line::from(Span::styled(
            format!("╰{}╯", "─".repeat(card_width.saturating_sub(2))),
            Style::default().fg(self.theme.border_subtle),
        ));

        vec![
            Line::from(""),
            Line::from(top_spans),
            row_one,
            row_two,
            bottom,
            Line::from(""),
        ]
    }

    fn motion_color(&self) -> Color {
        let segment = (self.spinner / THEME_COLOR_MORPH_TICKS) % 3;
        let step = self.spinner % THEME_COLOR_MORPH_TICKS;
        let from = self.theme.motion_palette[segment];
        let to = self.theme.motion_palette[(segment + 1) % 3];
        interpolate_color(from, to, step, THEME_COLOR_MORPH_TICKS - 1)
    }

    fn user_message_marker_spans(&self, animated: bool) -> Vec<Span<'static>> {
        let color = if animated {
            self.motion_color()
        } else {
            self.theme.motion_palette[0]
        };
        vec![Span::styled(
            USER_MESSAGE_PREFIX,
            Style::default()
                .fg(color)
                .bg(self.theme.surface_subtle)
                .add_modifier(Modifier::BOLD),
        )]
    }

    fn cognitive_activity_spans(&self, trailing_space: bool) -> Vec<Span<'static>> {
        let idx = (self.spinner / COGNITIVE_PULSE_TICKS_PER_FRAME) % COGNITIVE_SPINNER_FRAMES.len();
        let frame = COGNITIVE_SPINNER_FRAMES[idx];
        let (target_idx, mix_pct) = COGNITIVE_SPINNER_SHADES[idx];
        let base = self.theme.motion_palette[0];
        let target = self.theme.motion_palette[target_idx];
        let color = interpolate_color(base, target, mix_pct, 100);
        let text = if trailing_space {
            format!("{frame} ")
        } else {
            frame.to_string()
        };
        vec![Span::styled(
            text,
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        )]
    }

    fn shows_inline_live_status(&self) -> bool {
        self.active_view == UiView::Conversation && (self.follow_tail || self.max_scroll == 0)
    }

    fn inline_activity_status_text(&self, has_streaming_text: bool) -> String {
        if self.pending_approval.is_some() {
            return self
                .tr("Waiting for approval…", "等待权限审批…")
                .to_string();
        }
        let status = self.status.trim();
        match status {
            "queued" | "已排队" => self.tr("Queued…", "已排队，等待执行…").to_string(),
            "thinking" | "正在思考" => {
                if has_streaming_text {
                    self.tr("Generating response…", "正在生成回复…").to_string()
                } else {
                    self.tr("Thinking…", "正在思考…").to_string()
                }
            }
            "model reasoning" | "模型正在思考" => {
                self.tr("Reasoning…", "模型正在思考…").to_string()
            }
            "running tools" | "正在执行工具" => {
                self.tr("Running tools…", "正在执行工具…").to_string()
            }
            "processing results" | "正在处理结果" => self
                .tr("Processing results…", "正在处理结果，继续推理…")
                .to_string(),
            "processing response" | "正在处理响应" => {
                self.tr("Processing response…", "正在处理响应…").to_string()
            }
            "running" | "执行中" => self.tr("Working…", "仍在执行中…").to_string(),
            "execution evaluating" | "执行正在求值" => self
                .tr("Evaluating execution…", "执行正在求值…")
                .to_string(),
            "" => self.tr("Thinking…", "正在思考…").to_string(),
            other => {
                let mut text = if !self.locale.is_chinese() {
                    let mut chars = other.chars();
                    match chars.next() {
                        Some(first) => {
                            format!("{}{}", first.to_uppercase(), chars.as_str())
                        }
                        None => String::new(),
                    }
                } else {
                    other.to_string()
                };
                if !text.ends_with('…') {
                    text.push('…');
                }
                text
            }
        }
    }

    fn entry_lines(
        &self,
        entry: &TranscriptEntry,
        width: u16,
        rail_animated: bool,
    ) -> Vec<Line<'static>> {
        if entry.kind == EntryKind::Tool {
            return self.tool_activity_lines(&entry.body, entry.detail.as_deref());
        }
        if entry.kind == EntryKind::Reasoning {
            return self.reasoning_summary_lines(&entry.body, width, false);
        }
        if entry.kind == EntryKind::Assistant {
            let mut lines = self.assistant_message_lines(&entry.body, width);
            lines.push(Line::from(""));
            return lines;
        }
        if entry.kind == EntryKind::User {
            let mut lines = Vec::new();
            let wrap_width = width.saturating_sub(3).max(1) as usize;
            for body_line in entry.body.lines() {
                for wrapped in wrap_display_lines(body_line, wrap_width) {
                    let mut spans = self.user_message_marker_spans(rail_animated);
                    spans.push(Span::styled(
                        wrapped,
                        Style::default().fg(self.theme.text_primary),
                    ));
                    lines.push(pad_line_to_width(
                        spans,
                        usize::from(width),
                        self.theme.surface_subtle,
                    ));
                }
            }
            lines.push(Line::from(""));
            return lines;
        }
        let (marker, marker_color, body_color) = match entry.kind {
            EntryKind::Progress => ("✦ ", self.theme.brand_soft, self.theme.text_primary),
            EntryKind::Coordination => ("↔ ", self.theme.brand_soft, self.theme.text_secondary),
            EntryKind::System => ("· ", self.theme.text_muted, self.theme.text_muted),
            EntryKind::Error => ("✗ ", self.theme.error, self.theme.error),
            EntryKind::User | EntryKind::Reasoning | EntryKind::Assistant | EntryKind::Tool => {
                unreachable!()
            }
        };
        let mut lines = Vec::new();
        for (index, body_line) in entry.body.lines().enumerate() {
            let prefix = if index == 0 {
                marker.to_string()
            } else {
                " ".repeat(UnicodeWidthStr::width(marker))
            };
            lines.push(Line::from(vec![
                Span::styled(
                    prefix,
                    Style::default()
                        .fg(marker_color)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(body_line.to_string(), Style::default().fg(body_color)),
            ]));
        }
        lines.push(Line::from(""));
        lines
    }

    fn transcript_lines(&self, width: u16) -> Vec<Line<'static>> {
        let mut lines = self.startup_lines(width);
        let latest_user_entry = self
            .entries
            .iter()
            .rposition(|entry| entry.kind == EntryKind::User);
        for (entry_index, entry) in self.entries.iter().enumerate() {
            let rail_animated = entry.kind == EntryKind::User
                && self.busy
                && latest_user_entry == Some(entry_index);
            lines.extend(self.entry_lines(entry, width, rail_animated));
        }
        let mut has_streaming_text = false;
        let mut tail_already_has_live_spinner = false;
        for attempt in self
            .live_attempts
            .values()
            .filter(|attempt| attempt.is_conversation())
        {
            if !attempt.reasoning_summary.trim().is_empty() && !attempt.reasoning_summary_persisted
            {
                lines.extend(self.reasoning_summary_lines(&attempt.reasoning_summary, width, true));
                tail_already_has_live_spinner = true;
            }
            if !attempt.text.trim().is_empty() {
                lines.extend(self.assistant_message_lines(&attempt.text, width));
                lines.push(Line::from(""));
                has_streaming_text = true;
                tail_already_has_live_spinner = false;
            }
            for tool in attempt.tools.values() {
                let activity = summarize_tool_call(&tool.name, &tool.arguments, None, self.locale);
                let mut body = format!("{} {}", self.tr("Using", "正在使用"), activity.title);
                if !activity.target.is_empty() {
                    body.push('\n');
                    body.push_str("  ");
                    body.push_str(&activity.target);
                }
                lines.extend(self.tool_activity_lines(
                    &body,
                    (!tool.arguments.is_empty()).then_some(tool.arguments.as_str()),
                ));
                tail_already_has_live_spinner = false;
            }
        }
        if self.busy && !tail_already_has_live_spinner {
            let mut spans = self.cognitive_activity_spans(true);
            spans.push(Span::styled(
                self.inline_activity_status_text(has_streaming_text),
                Style::default()
                    .fg(self.theme.text_secondary)
                    .add_modifier(Modifier::ITALIC),
            ));
            lines.push(Line::from(spans));
            lines.push(Line::from(""));
        }
        lines
    }

    fn assistant_message_lines(&self, body: &str, width: u16) -> Vec<Line<'static>> {
        markdown::render(body, self.theme, width)
    }

    fn reasoning_summary_lines(&self, summary: &str, width: u16, live: bool) -> Vec<Line<'static>> {
        let summary = truncate(summary, 4_000);
        let marker_width = if live { 3usize } else { 2usize };
        let wrapped = wrap_display_lines(
            &summary,
            width.saturating_sub(marker_width as u16).max(1) as usize,
        );
        let visible_count = if self.show_reasoning_details {
            wrapped.len()
        } else {
            wrapped.len().min(REASONING_PREVIEW_LINES)
        };
        let hidden_count = wrapped.len().saturating_sub(visible_count);
        let mut lines = wrapped
            .into_iter()
            .take(visible_count)
            .enumerate()
            .map(|(index, line)| {
                let mut spans = if index == 0 && live {
                    self.cognitive_activity_spans(true)
                } else if index == 0 {
                    vec![Span::styled(
                        "◇ ",
                        Style::default().fg(self.theme.text_muted),
                    )]
                } else {
                    vec![Span::raw(" ".repeat(marker_width))]
                };
                spans.push(Span::styled(
                    line,
                    Style::default()
                        .fg(self.theme.text_muted)
                        .add_modifier(Modifier::ITALIC),
                ));
                Line::from(spans)
            })
            .collect::<Vec<_>>();
        if hidden_count > 0 {
            lines.push(Line::from(vec![
                Span::styled("  ⎿ ", Style::default().fg(self.theme.border_strong)),
                Span::styled(
                    if self.locale.is_chinese() {
                        format!("…（还有 {hidden_count} 行 · 按 Ctrl+R 展开）")
                    } else {
                        format!("… ({hidden_count} more lines · Ctrl+R to expand)")
                    },
                    Style::default().fg(self.theme.text_muted),
                ),
            ]));
        }
        lines.push(Line::from(""));
        lines
    }

    fn tool_activity_lines(&self, body: &str, detail: Option<&str>) -> Vec<Line<'static>> {
        let mut lines = Vec::new();
        let mut starts_activity = true;
        let mut sub_index = 0usize;
        for body_line in body.lines() {
            if body_line.trim().is_empty() {
                lines.push(Line::from(""));
                starts_activity = true;
                sub_index = 0;
                continue;
            }
            let trimmed = body_line.trim_start();
            let cleaned = trimmed
                .strip_prefix('◇')
                .or_else(|| trimmed.strip_prefix('✓'))
                .or_else(|| trimmed.strip_prefix('!'))
                .unwrap_or(trimmed)
                .trim_start();
            let failed = cleaned.starts_with("Failed ")
                || cleaned.starts_with("失败 ")
                || cleaned.contains("失败  ·")
                || cleaned.ends_with("失败")
                || trimmed.starts_with('!');
            let completed = !failed
                && (cleaned.starts_with("Used ")
                    || cleaned.starts_with("已使用 ")
                    || cleaned.starts_with("已完成")
                    || trimmed.starts_with('✓'));
            let skipped = trimmed.starts_with('↷');
            let (icon, icon_color) = if failed {
                ("✗ ", self.theme.error)
            } else if completed {
                ("✓ ", self.theme.success)
            } else if skipped {
                ("↷ ", self.theme.text_muted)
            } else {
                ("▸ ", self.theme.tool)
            };
            if starts_activity {
                let (headline, facts) = match cleaned.split_once("  ·  ") {
                    Some((head, tail)) => (head, Some(tail)),
                    None => (cleaned, None),
                };
                let (verb, title, suffix) = if let Some((v, t)) =
                    headline.split_once(' ').filter(|(v, _)| {
                        matches!(
                            *v,
                            "Using" | "Used" | "Failed" | "正在使用" | "已使用" | "调用" | "失败"
                        )
                    }) {
                    (format!("{v} "), t, "")
                } else if let Some(rest) = headline.strip_prefix("已完成") {
                    ("已完成".to_string(), rest, "")
                } else if let Some(rest) = headline.strip_suffix("失败") {
                    (String::new(), rest, "失败")
                } else {
                    (String::new(), headline, "")
                };
                let title_color = if failed {
                    self.theme.error
                } else if completed {
                    self.theme.text_secondary
                } else {
                    self.theme.text_primary
                };
                let mut spans = vec![Span::styled(
                    icon,
                    Style::default().fg(icon_color).add_modifier(Modifier::BOLD),
                )];
                if !verb.is_empty() {
                    spans.push(Span::styled(
                        verb,
                        Style::default().fg(self.theme.text_muted),
                    ));
                }
                spans.push(Span::styled(
                    title.to_string(),
                    Style::default()
                        .fg(title_color)
                        .add_modifier(Modifier::BOLD),
                ));
                if !suffix.is_empty() {
                    spans.push(Span::styled(
                        suffix.to_string(),
                        Style::default()
                            .fg(self.theme.error)
                            .add_modifier(Modifier::BOLD),
                    ));
                }
                if let Some(facts) = facts {
                    spans.push(Span::styled(
                        "  ·  ",
                        Style::default().fg(self.theme.border_strong),
                    ));
                    spans.push(Span::styled(
                        facts.to_string(),
                        Style::default().fg(self.theme.text_muted),
                    ));
                }
                lines.push(Line::from(spans));
                starts_activity = false;
                sub_index = 0;
            } else {
                let mut spans = if sub_index == 0 {
                    vec![Span::styled(
                        "  ⎿ ",
                        Style::default().fg(self.theme.border_strong),
                    )]
                } else {
                    vec![Span::raw("    ")]
                };
                let base_color = if sub_index == 0 {
                    self.theme.text_secondary
                } else {
                    self.theme.text_muted
                };
                if let Some((before, tag, after)) = cleaned
                    .find("approval required")
                    .map(|idx| (&cleaned[..idx], "approval required", &cleaned[idx + 17..]))
                    .or_else(|| {
                        cleaned
                            .find("需要审批")
                            .map(|idx| (&cleaned[..idx], "需要审批", &cleaned[idx + 12..]))
                    })
                {
                    if !before.is_empty() {
                        spans.push(Span::styled(
                            before.to_string(),
                            Style::default().fg(base_color),
                        ));
                    }
                    spans.push(Span::styled(
                        tag.to_string(),
                        Style::default().fg(self.theme.warning),
                    ));
                    if !after.is_empty() {
                        spans.push(Span::styled(
                            after.to_string(),
                            Style::default().fg(base_color),
                        ));
                    }
                } else {
                    spans.push(Span::styled(
                        cleaned.to_string(),
                        Style::default().fg(base_color),
                    ));
                }
                lines.push(Line::from(spans));
                sub_index += 1;
            }
        }
        if self.show_tool_details {
            if let Some(detail) = detail {
                let detail_style = if self.theme.uses_surfaces() {
                    Style::default()
                        .fg(self.theme.text_muted)
                        .bg(self.theme.surface_code)
                } else {
                    Style::default().fg(self.theme.text_muted)
                };
                for detail_line in truncate(detail, 1_600).lines() {
                    lines.push(Line::from(vec![
                        Span::styled("  │ ", Style::default().fg(self.theme.border_subtle)),
                        Span::styled(detail_line.to_string(), detail_style),
                    ]));
                }
            }
        }
        lines.push(Line::from(""));
        lines
    }

    fn render_transcript(&mut self, frame: &mut Frame<'_>, area: Rect) {
        let inner = centered_content_rect(area, MAX_CONTENT_WIDTH);
        self.last_transcript_width = inner.width.max(1);
        let lines = self.transcript_lines(inner.width);
        let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false });
        // Use Ratatui's own word-wrapping implementation. Dividing the display
        // width by the viewport width undercounts lines whenever wrapping leaves
        // unused cells at a word boundary (especially in mixed CJK/Markdown
        // text), which can leave the newest transcript entry behind the composer.
        let visual_lines = paragraph.line_count(inner.width);
        let viewport = inner.height as usize;
        let max_scroll = visual_lines.saturating_sub(viewport).min(u16::MAX as usize) as u16;
        self.max_scroll = max_scroll;
        if self.follow_tail {
            self.scroll = max_scroll;
        } else {
            self.scroll = self.scroll.min(max_scroll);
        }
        let paragraph = paragraph.scroll((self.scroll, 0));
        frame.render_widget(paragraph, inner);
        if max_scroll > 0 && area.height > 0 && area.width > 0 {
            let scrollbar_x = if inner.right() < area.right() {
                inner.right()
            } else {
                inner.right().saturating_sub(1)
            };
            render_slim_scrollbar(
                frame,
                Rect::new(scrollbar_x, area.y, 1, area.height),
                self.scroll,
                max_scroll,
                viewport,
                self.follow_tail,
                &self.theme,
            );
        }
    }

    fn render_composer(&self, frame: &mut Frame<'_>, area: Rect, show_cursor: bool) {
        let prompt_color = if self.focus == UiFocus::Composer {
            self.theme.focus
        } else {
            self.theme.text_muted
        };
        let box_area = centered_content_rect(area, MAX_CONTENT_WIDTH);
        let (perm_dot_color, perm_text_color, perm_label) = match self.permission_mode {
            PermissionMode::AutoReview => (
                self.theme.success,
                self.theme.text_secondary,
                self.tr("Auto Approval", "自动审批"),
            ),
            PermissionMode::RequestApproval => (
                self.theme.warning,
                self.theme.warning,
                self.tr("Request Approval", "请求审批"),
            ),
            PermissionMode::FullAccess => (
                self.theme.error,
                self.theme.error,
                self.tr("Full Access", "完全访问"),
            ),
            PermissionMode::Custom => (
                self.theme.brand,
                self.theme.text_secondary,
                self.tr("Custom Permissions", "自定义权限"),
            ),
        };
        let border_color = if self.busy && self.cancel_confirmation_armed {
            self.theme.warning
        } else if self.focus == UiFocus::Composer {
            self.theme.border_strong
        } else {
            self.theme.border_subtle
        };
        let mut composer_block = Block::default()
            .title_bottom(
                Line::from(vec![
                    Span::raw(" "),
                    Span::styled("● ", Style::default().fg(perm_dot_color)),
                    Span::styled(perm_label, Style::default().fg(perm_text_color)),
                    Span::styled(" · Shift+Tab ", Style::default().fg(self.theme.text_muted)),
                ])
                .right_aligned(),
            )
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(border_color))
            .padding(ratatui::widgets::Padding::horizontal(1));
        if self.focus != UiFocus::Composer {
            composer_block = composer_block.title_top(Line::from(Span::styled(
                self.tr(" Composer · Tab ", " 输入框 · Tab "),
                Style::default().fg(self.theme.text_muted),
            )));
        } else if self.busy && box_area.width >= 76 {
            let busy_dispatch_hint = if self.locale.is_chinese() {
                format!(" {PARALLEL_ENTER_KEY_LABEL} 并发 · {FOLLOWUP_ENTER_KEY_LABEL} 跟进 ")
            } else {
                format!(
                    " {PARALLEL_ENTER_KEY_LABEL} parallel · {FOLLOWUP_ENTER_KEY_LABEL} follow-up "
                )
            };
            composer_block = composer_block.title_bottom(Line::from(Span::styled(
                busy_dispatch_hint,
                Style::default().fg(self.theme.text_muted),
            )));
        }
        if self.active_view == UiView::Conversation && !self.follow_tail && self.max_scroll > 0 {
            composer_block = composer_block.title_top(
                Line::from(Span::styled(
                    self.tr(
                        " ↑ History · Ctrl+End latest ",
                        " ↑ 查看历史 · Ctrl+End 回到底部 ",
                    ),
                    Style::default().fg(self.theme.brand_soft),
                ))
                .right_aligned(),
            );
        }
        if self.theme.uses_surfaces() {
            composer_block = composer_block.style(Style::default().bg(self.theme.surface_subtle));
        }
        let inner = composer_block.inner(box_area);
        let prefix_w = UnicodeWidthStr::width(COMPOSER_PREFIX);
        let text_cols = usize::from(inner.width).saturating_sub(prefix_w).max(1);
        let visible_rows = usize::from(inner.height).max(1);
        let (cursor_row, cursor_col) = self.composer.row_col();
        let scroll_y = cursor_row.saturating_add(1).saturating_sub(visible_rows);
        let scroll_x = if cursor_col >= text_cols {
            cursor_col - text_cols + 1
        } else {
            0
        };
        let mut cursor_line_skipped = 0usize;
        let text = self.composer.text();
        let content = if text.is_empty() {
            vec![Line::from(vec![
                Span::styled(
                    COMPOSER_PREFIX,
                    Style::default()
                        .fg(prompt_color)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    self.tr("Type a message…", "输入消息…"),
                    Style::default().fg(self.theme.text_muted),
                ),
            ])]
        } else {
            text.split('\n')
                .enumerate()
                .skip(scroll_y)
                .take(visible_rows)
                .map(|(index, line)| {
                    let (visible_slice, skipped_cols) =
                        slice_display_window_with_offset(line, scroll_x, text_cols);
                    if index == cursor_row {
                        cursor_line_skipped = skipped_cols;
                    }
                    Line::from(vec![
                        Span::styled(
                            if index == 0 {
                                COMPOSER_PREFIX.to_string()
                            } else {
                                " ".repeat(prefix_w)
                            },
                            Style::default()
                                .fg(prompt_color)
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(visible_slice, Style::default().fg(self.theme.text_primary)),
                    ])
                })
                .collect::<Vec<_>>()
        };
        frame.render_widget(composer_block, box_area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }
        frame.render_widget(Paragraph::new(content), inner);
        if show_cursor
            && self.focus == UiFocus::Composer
            && self.pending_approval.is_none()
            && !self.show_help
            && !self.show_objectives
            && !self.show_sessions
            && !self.show_control
            && self.info_panel.is_none()
        {
            let rel_col = cursor_col.saturating_sub(cursor_line_skipped);
            let rel_row = cursor_row.saturating_sub(scroll_y);
            let x = inner
                .x
                .saturating_add(prefix_w as u16)
                .saturating_add(rel_col as u16)
                .min(inner.right().saturating_sub(1));
            let y = inner
                .y
                .saturating_add(rel_row as u16)
                .min(inner.bottom().saturating_sub(1));
            frame.set_cursor_position((x, y));
        }
    }

    fn render_footer(&self, frame: &mut Frame<'_>, area: Rect) {
        let inner = centered_content_rect(area, MAX_CONTENT_WIDTH);
        if self.busy && self.cancel_confirmation_armed {
            let columns = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Percentage(54), Constraint::Percentage(46)])
                .split(inner);
            frame.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled(
                        "▲ ",
                        Style::default()
                            .fg(self.theme.warning)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        self.tr("Cancel the current session task?", "取消当前会话任务？"),
                        Style::default()
                            .fg(self.theme.warning)
                            .add_modifier(Modifier::BOLD),
                    ),
                ])),
                columns[0],
            );
            let esc_style = Style::default()
                .fg(self.theme.warning)
                .bg(self.theme.keycap_bg)
                .add_modifier(Modifier::BOLD);
            let confirm_line = if self.locale.is_chinese() {
                Line::from(vec![
                    Span::styled("再按 ", Style::default().fg(self.theme.warning)),
                    Span::styled("Esc", esc_style),
                    Span::styled(
                        " 确认  ·  按其他键继续",
                        Style::default().fg(self.theme.warning),
                    ),
                ])
            } else {
                Line::from(vec![
                    Span::styled("Press ", Style::default().fg(self.theme.warning)),
                    Span::styled("Esc", esc_style),
                    Span::styled(
                        " again to confirm  ·  any other key to continue",
                        Style::default().fg(self.theme.warning),
                    ),
                ])
            };
            frame.render_widget(
                Paragraph::new(confirm_line).alignment(Alignment::Right),
                columns[1],
            );
            return;
        }
        let hint_pairs: Vec<(&'static str, &'static str)> = if inner.width < 88 {
            vec![
                ("Ctrl+P", self.tr("Control", "控制")),
                ("?", self.tr("Help", "帮助")),
            ]
        } else if self.active_view == UiView::Tasks && self.focus == UiFocus::Content {
            vec![
                ("↑↓", self.tr("Select", "选择")),
                ("D", self.tr("Diagnostics", "诊断")),
                ("Tab", self.tr("Input", "输入")),
                ("Ctrl+P", self.tr("Control", "控制")),
            ]
        } else if self.active_view == UiView::Mind && self.focus == UiFocus::Content {
            vec![
                ("↑↓", self.tr("Select", "选择")),
                ("Tab", self.tr("Input", "输入")),
                ("Ctrl+P", self.tr("Control", "控制")),
            ]
        } else if self.active_view != UiView::Conversation {
            vec![
                ("Tab", self.tr("Content", "内容")),
                ("Ctrl+P", self.tr("Control", "控制")),
                ("?", self.tr("Help", "帮助")),
            ]
        } else {
            vec![
                ("Ctrl+P", self.tr("Control", "控制")),
                ("Ctrl+T", self.tr("Tasks", "任务")),
                ("Ctrl+K", self.tr("Mind", "认知")),
            ]
        };
        let hints = join_key_hints(&hint_pairs, &self.theme, Color::Reset, false, false);
        let mut state = if self.busy && self.shows_inline_live_status() {
            vec![Span::styled(
                self.model.clone(),
                Style::default().fg(self.theme.text_primary),
            )]
        } else {
            let mut spans = if self.busy {
                self.cognitive_activity_spans(true)
            } else {
                vec![Span::styled("◆ ", Style::default().fg(self.theme.success))]
            };
            spans.extend([
                Span::styled(
                    self.status.clone(),
                    Style::default().fg(if self.busy {
                        self.theme.brand
                    } else {
                        self.theme.text_secondary
                    }),
                ),
                Span::styled(" · ", Style::default().fg(self.theme.border_strong)),
                Span::styled(
                    self.model.clone(),
                    Style::default().fg(self.theme.text_primary),
                ),
            ]);
            spans
        };
        if inner.width >= 94 {
            let (frames, version, tokens, hard_limit) = self
                .context_view
                .as_ref()
                .map(|view| {
                    (
                        view.state.frames.len(),
                        view.state.version,
                        view.pressure.estimated_tokens,
                        view.pressure.hard_limit,
                    )
                })
                .unwrap_or_default();
            state.push(Span::styled(
                if self.locale.is_chinese() {
                    format!(
                        " · {frames} 帧 · {} / {} · r{version}",
                        compact_count(tokens),
                        compact_count(hard_limit)
                    )
                } else {
                    format!(
                        " · {frames} frames · {} / {} · r{version}",
                        compact_count(tokens),
                        compact_count(hard_limit)
                    )
                },
                Style::default().fg(self.theme.text_muted),
            ));
        }

        let left_w = spans_display_width(&state);
        let right_w = spans_display_width(&hints.spans);
        let total_w = usize::from(inner.width);
        if total_w >= left_w + right_w + 18 {
            let middle_avail = total_w - left_w - right_w - 4;
            let columns = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([
                    Constraint::Length(left_w as u16 + 2),
                    Constraint::Min(0),
                    Constraint::Length(right_w as u16 + 2),
                ])
                .split(inner);
            frame.render_widget(Paragraph::new(Line::from(state)), columns[0]);
            let session_label = self
                .session_title
                .as_deref()
                .filter(|title| !title.trim().is_empty())
                .map(|title| truncate(title, 22))
                .unwrap_or_else(|| short_id(&self.session_id));
            let location = if area.width >= 180 && middle_avail >= 48 {
                format!(
                    "{} / {} / {} · {}",
                    short_id(&self.agent_id),
                    short_id(&self.context_id),
                    session_label,
                    self.working_directory
                )
            } else {
                format!("{} / {}", short_id(&self.context_id), session_label)
            };
            let location_budget = usize::from(columns[1].width).saturating_sub(2).max(1);
            frame.render_widget(
                Paragraph::new(truncate_display_width(&location, location_budget))
                    .style(Style::default().fg(self.theme.text_muted))
                    .alignment(Alignment::Center),
                columns[1],
            );
            frame.render_widget(
                Paragraph::new(hints).alignment(Alignment::Right),
                columns[2],
            );
        } else {
            let right_col = (right_w as u16).min(inner.width / 2);
            let columns = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([Constraint::Min(1), Constraint::Length(right_col)])
                .split(inner);
            frame.render_widget(Paragraph::new(Line::from(state)), columns[0]);
            frame.render_widget(
                Paragraph::new(hints).alignment(Alignment::Right),
                columns[1],
            );
        }
    }

    fn render_help(&mut self, frame: &mut Frame<'_>, area: Rect) {
        frame.render_widget(Clear, area);
        let bg = self.theme.surface_elevated;
        let bottom_hints = join_key_hints(
            &[
                ("↑/↓", self.tr("scroll", "滚动")),
                ("Esc", self.tr("close", "关闭")),
                ("?", self.tr("toggle", "切换")),
            ],
            &self.theme,
            bg,
            true,
            true,
        );
        let block = modal_block(
            self.tr("Keyboard shortcuts", "键盘快捷键"),
            None,
            self.theme.brand,
            self.theme.border_strong,
            bottom_hints,
            &self.theme,
        );
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let section = |title: &str, theme: &Theme| -> Line<'static> {
            Line::from(Span::styled(
                title.to_string(),
                Style::default()
                    .fg(theme.brand)
                    .add_modifier(Modifier::BOLD),
            ))
        };
        let pair_line = |pairs: &[(&str, &str)], theme: &Theme| -> Line<'static> {
            let mut spans = vec![Span::raw("  ")];
            for (idx, (key, label)) in pairs.iter().enumerate() {
                if idx > 0 {
                    spans.push(Span::styled(
                        "  ·  ",
                        Style::default().fg(theme.border_strong),
                    ));
                }
                spans.extend(key_hint_spans(key, label, theme));
            }
            Line::from(spans)
        };
        let two_col_line = |left: (&str, &str),
                            right: (&str, &str),
                            col_w: usize,
                            theme: &Theme|
         -> Line<'static> {
            let mut spans = vec![Span::raw("  ")];
            let left_spans = key_hint_spans(left.0, left.1, theme);
            let left_w = spans_display_width(&left_spans);
            spans.extend(left_spans);
            let gap = col_w.saturating_sub(left_w).max(2);
            spans.push(Span::raw(" ".repeat(gap)));
            spans.extend(key_hint_spans(right.0, right.1, theme));
            Line::from(spans)
        };

        let nav_pairs = if self.locale.is_chinese() {
            vec![
                ("?", "帮助"),
                (THEME_CYCLE_KEY_LABEL, "主题"),
                ("Shift+Tab", "权限"),
                ("Ctrl+G", "会话"),
                ("Ctrl+T", "任务"),
                ("Ctrl+K", "认知帧"),
                ("Ctrl+P", "控制"),
                ("Tab", "焦点"),
                ("↑/↓", "选择"),
                ("Home/End", "首项/末项"),
                ("D", "诊断"),
                ("Ctrl+O", "目标"),
                ("Ctrl+R", "推理摘要"),
                ("PgUp/PgDn", "滚动/跨页"),
                ("Ctrl+Home/End", "对话首尾"),
                ("Esc", "返回/确认取消"),
                ("Ctrl+C", "取消/退出"),
                ("Ctrl+D", "退出"),
            ]
        } else {
            vec![
                ("?", "help"),
                (THEME_CYCLE_KEY_LABEL, "theme"),
                ("Shift+Tab", "permissions"),
                ("Ctrl+G", "Sessions"),
                ("Ctrl+T", "Tasks"),
                ("Ctrl+K", "Mind"),
                ("Ctrl+P", "Control"),
                ("Tab", "focus"),
                ("↑/↓", "select"),
                ("Home/End", "first/last"),
                ("D", "diagnostics"),
                ("Ctrl+O", "Objectives"),
                ("Ctrl+R", "reasoning"),
                ("PgUp/PgDn", "scroll/page"),
                ("Ctrl+Home/End", "transcript ends"),
                ("Esc", "back/cancel"),
                ("Ctrl+C", "cancel/quit"),
                ("Ctrl+D", "quit"),
            ]
        };

        let mut help_lines = vec![
            section(self.tr("Input & dispatch", "输入与发送"), &self.theme),
            pair_line(
                &[
                    ("Enter", self.tr("default", "默认发送")),
                    (PARALLEL_ENTER_KEY_LABEL, self.tr("parallel", "并发发送")),
                ],
                &self.theme,
            ),
            pair_line(
                &[
                    (FOLLOWUP_ENTER_KEY_LABEL, self.tr("follow-up", "跟进")),
                    ("Shift+Enter / Ctrl+J", self.tr("newline", "换行")),
                ],
                &self.theme,
            ),
            Line::from(""),
            section(self.tr("Navigation & views", "导航与视图"), &self.theme),
        ];

        if inner.width >= 78 {
            let col_w = usize::from(inner.width.saturating_sub(4)) / 3;
            for row_items in nav_pairs.chunks(3) {
                let mut spans = vec![Span::raw("  ")];
                for (idx, (key, label)) in row_items.iter().enumerate() {
                    let item_spans = key_hint_spans(key, label, &self.theme);
                    let item_w = spans_display_width(&item_spans);
                    spans.extend(item_spans);
                    if idx + 1 < row_items.len() {
                        let gap = col_w.saturating_sub(item_w).max(2);
                        spans.push(Span::raw(" ".repeat(gap)));
                    }
                }
                help_lines.push(Line::from(spans));
            }
        } else if inner.width >= 60 {
            let col_w = usize::from(inner.width.saturating_sub(4)) / 2;
            for pair in nav_pairs.chunks(2) {
                if pair.len() == 2 {
                    help_lines.push(two_col_line(pair[0], pair[1], col_w, &self.theme));
                } else {
                    help_lines.push(pair_line(pair, &self.theme));
                }
            }
        } else {
            for pair in nav_pairs.chunks(2) {
                help_lines.push(pair_line(pair, &self.theme));
            }
        }

        help_lines.extend([
            Line::from(""),
            Line::from(Span::styled(
                self.tr(
                    "  Mouse wheel scrolls history; hold Option/Shift to drag-select & copy.",
                    "  触控板/滚轮直接滚动历史与面板；按住 Option/Shift 拖选即可原生复制。",
                ),
                Style::default().fg(self.theme.text_muted),
            )),
            Line::from(""),
            section(
                self.tr("Control plane & shell", "控制面与终端"),
                &self.theme,
            ),
            Line::from(Span::styled(
                self.tr(
                    "  Ctrl+P searches & runs actions; / in Composer is always message text.",
                    "  Ctrl+P 搜索并执行当前可用操作；Composer 中的 / 始终作为消息发送。",
                ),
                Style::default().fg(self.theme.text_secondary),
            )),
            Line::from(Span::styled(
                self.tr(
                    "  In embedded shell, Ctrl+P keeps shell history; Ctrl+] returns to Morphz.",
                    "  内嵌终端中 Ctrl+P 保持 Shell 历史语义；按 Ctrl+] 返回 Morphz。",
                ),
                Style::default().fg(self.theme.text_secondary),
            )),
            Line::from(""),
            Line::from(Span::styled(
                self.tr("  Press Esc or ? to close.", "  按 Esc 或 ? 关闭。"),
                Style::default().fg(self.theme.text_muted),
            )),
        ]);

        self.help_scroll = render_scrollable_modal_content(
            frame,
            inner,
            help_lines,
            self.help_scroll,
            &self.theme,
        );
    }

    fn render_objectives(&mut self, frame: &mut Frame<'_>, area: Rect) {
        frame.render_widget(Clear, area);
        let bg = self.theme.surface_elevated;
        let badge = Some(if self.locale.is_chinese() {
            format!("{} 个非终态目标", self.objectives.len())
        } else {
            format!("{} non-terminal", self.objectives.len())
        });
        let bottom_hints = join_key_hints(
            &[
                ("PageUp/PageDown", self.tr("scroll", "滚动")),
                ("Ctrl+O / Esc", self.tr("close", "收起")),
            ],
            &self.theme,
            bg,
            true,
            true,
        );
        let block = modal_block(
            self.tr("Context Objectives", "上下文目标"),
            badge,
            self.theme.brand,
            self.theme.border_strong,
            bottom_hints,
            &self.theme,
        );
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let mut lines = Vec::new();
        if self.objectives.is_empty() {
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                self.tr(
                    "The current context has no active, paused, or blocked objectives.",
                    "当前上下文没有进行中、暂停或受阻的目标。",
                ),
                Style::default().fg(self.theme.text_muted),
            )));
        } else {
            let ordered = ordered_objectives(&self.objectives, &self.session_id);
            let total_objectives = ordered.len();
            let divider_w = usize::from(inner.width.saturating_sub(2)).clamp(16, 56);
            for (index, objective) in ordered.into_iter().enumerate() {
                let status = localized_objective_status(self.locale, objective.status);
                let status_color = objective_status_color(objective.status, &self.theme);
                lines.push(Line::from(vec![
                    Span::styled(
                        format!("{} ", objective_status_marker(objective.status)),
                        Style::default()
                            .fg(status_color)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        format!(" {status} "),
                        Style::default()
                            .fg(status_color)
                            .bg(self.theme.keycap_bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        format!("  {}", short_id(&objective.id)),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]));
                for statement_line in objective.stated_objective.lines() {
                    lines.push(Line::from(vec![
                        Span::styled("│ ", Style::default().fg(status_color)),
                        Span::styled(
                            statement_line.to_string(),
                            Style::default().fg(self.theme.text_primary),
                        ),
                    ]));
                }
                if let Some(reason) = objective.status_reason.as_deref() {
                    for reason_line in reason.lines() {
                        lines.push(Line::from(vec![
                            Span::styled("│ ", Style::default().fg(self.theme.border_subtle)),
                            Span::styled(
                                self.tr("Reason  ", "原因  "),
                                Style::default().fg(self.theme.text_muted),
                            ),
                            Span::styled(
                                reason_line.to_string(),
                                Style::default().fg(self.theme.text_secondary),
                            ),
                        ]));
                    }
                }
                let mut facts = vec![if self.locale.is_chinese() {
                    format!("修订 {}", objective.revision)
                } else {
                    format!("revision {}", objective.revision)
                }];
                if objective.coordinator_session_id == self.session_id {
                    facts.push(self.tr("current session", "当前会话").to_string());
                } else {
                    facts.push(if self.locale.is_chinese() {
                        format!("会话 {}", short_id(&objective.coordinator_session_id))
                    } else {
                        format!("session {}", short_id(&objective.coordinator_session_id))
                    });
                }
                if let Some(wait) = objective.wait_condition.as_ref() {
                    facts.push(format!(
                        "{}: {}",
                        self.tr("waiting", "等待"),
                        format_objective_wait(wait, self.locale)
                    ));
                } else if objective.active_evaluation_id.is_some() {
                    facts.push(self.tr("evaluation running", "求值正在进行").to_string());
                }
                if let Some(budget) = objective.token_budget {
                    facts.push(format!("{} / {} tok", objective.tokens_used, budget));
                } else if objective.tokens_used > 0 {
                    facts.push(format!("{} tok", objective.tokens_used));
                }
                if objective.time_used_seconds > 0 {
                    facts.push(format_duration_localized(
                        objective.time_used_seconds,
                        self.locale,
                    ));
                }
                lines.push(Line::from(vec![
                    Span::styled("⎿ ", Style::default().fg(self.theme.border_subtle)),
                    Span::styled(
                        facts.join("  ·  "),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ]));
                if let Some(parent) = objective.parent_objective_id.as_deref() {
                    lines.push(Line::from(Span::styled(
                        if self.locale.is_chinese() {
                            format!("  子目标，父目标为 {}", short_id(parent))
                        } else {
                            format!("  child of {}", short_id(parent))
                        },
                        Style::default().fg(self.theme.text_muted),
                    )));
                }
                if index + 1 < total_objectives {
                    lines.push(Line::from(Span::styled(
                        "─".repeat(divider_w),
                        Style::default().fg(self.theme.border_subtle),
                    )));
                } else {
                    lines.push(Line::from(""));
                }
            }
        }
        self.objective_scroll = render_scrollable_modal_content(
            frame,
            inner,
            lines,
            self.objective_scroll,
            &self.theme,
        );
    }

    fn render_control(&self, frame: &mut Frame<'_>, area: Rect, show_cursor: bool) {
        frame.render_widget(Clear, area);
        let items = self.filtered_control_items();
        let bg = self.theme.surface_elevated;
        let bottom_hints = join_key_hints(
            &[
                ("↑/↓", self.tr("select", "选择")),
                ("Enter", self.tr("run", "执行")),
                ("Esc", self.tr("close", "关闭")),
            ],
            &self.theme,
            bg,
            true,
            true,
        );
        let block = modal_block(
            self.tr("Control", "控制"),
            Some(format!("{}", items.len())),
            self.theme.focus,
            self.theme.border_strong,
            bottom_hints,
            &self.theme,
        );
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let rows = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Min(1),
                Constraint::Length(1),
            ])
            .split(inner);
        let prompt = self.tr("Control › ", "控制 › ");
        let prompt_w = UnicodeWidthStr::width(prompt);
        let input_cols = usize::from(rows[0].width).saturating_sub(prompt_w).max(1);
        let query = self.control_input.text();
        let (_, column) = self.control_input.row_col();
        let control_scroll_x = if column >= input_cols {
            column - input_cols + 1
        } else {
            0
        };
        let (visible_query, control_skipped_cols) =
            slice_display_window_with_offset(&query, control_scroll_x, input_cols);
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(
                    prompt,
                    Style::default()
                        .fg(self.theme.focus)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(visible_query, Style::default().fg(self.theme.text_primary)),
                if query.is_empty() {
                    Span::styled(
                        self.tr("Search actions…", "搜索操作…"),
                        Style::default().fg(self.theme.text_muted),
                    )
                } else {
                    Span::raw("")
                },
            ])),
            rows[0],
        );
        frame.render_widget(
            Paragraph::new("─".repeat(usize::from(rows[1].width)))
                .style(Style::default().fg(self.theme.border_subtle)),
            rows[1],
        );

        let visible_items = usize::from(rows[2].height / 2).max(1);
        let has_scroll = items.len() > visible_items && rows[2].width > 4;
        let row_w = usize::from(if has_scroll {
            rows[2].width.saturating_sub(2)
        } else {
            rows[2].width
        });
        let scroll = self
            .control_selection
            .saturating_add(1)
            .saturating_sub(visible_items);
        let mut lines = Vec::new();
        if items.is_empty() {
            lines.push(Line::from(Span::styled(
                self.tr("No matching actions", "没有匹配的操作"),
                Style::default().fg(self.theme.text_muted),
            )));
        } else {
            for (index, item) in items.iter().enumerate().skip(scroll).take(visible_items) {
                let selected = index == self.control_selection;
                let row_bg = if selected {
                    self.theme.surface_selection
                } else {
                    bg
                };
                let primary = if item.enabled {
                    if selected {
                        self.theme.focus
                    } else {
                        self.theme.text_primary
                    }
                } else {
                    self.theme.text_muted
                };
                let shortcut_w = item
                    .shortcut
                    .map(|s| UnicodeWidthStr::width(s) + 2)
                    .unwrap_or(0);
                let cmd_text = format!("  {}", item.command);
                let cmd_w = UnicodeWidthStr::width(cmd_text.as_str());
                let max_label_w = row_w.saturating_sub(2 + shortcut_w + cmd_w + 1).max(8);
                let label_text = truncate_display_width(&item.label, max_label_w);
                let mut headline = vec![
                    Span::styled(
                        if selected { "▌ " } else { "  " },
                        Style::default().fg(if selected {
                            self.theme.focus
                        } else {
                            self.theme.border_subtle
                        }),
                    ),
                    Span::styled(
                        label_text,
                        Style::default().fg(primary).add_modifier(if selected {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                    ),
                    Span::styled(cmd_text, Style::default().fg(self.theme.text_muted)),
                ];
                if let Some(shortcut) = item.shortcut {
                    let left_w = spans_display_width(&headline);
                    let sc_w = UnicodeWidthStr::width(shortcut);
                    let gap = row_w.saturating_sub(left_w + sc_w + 1).max(2);
                    headline.push(Span::raw(" ".repeat(gap)));
                    headline.push(Span::styled(
                        shortcut.to_string(),
                        Style::default()
                            .fg(self.theme.brand)
                            .bg(self.theme.keycap_bg)
                            .add_modifier(Modifier::BOLD),
                    ));
                }
                lines.push(pad_line_to_width(headline, row_w, row_bg));

                let desc = item
                    .disabled_reason
                    .as_deref()
                    .unwrap_or(item.description.as_str());
                let desc_text = truncate_display_width(desc, row_w.saturating_sub(4).max(8));
                lines.push(pad_line_to_width(
                    vec![
                        Span::raw("  "),
                        Span::styled(
                            desc_text,
                            Style::default().fg(if item.enabled {
                                self.theme.text_secondary
                            } else {
                                self.theme.warning
                            }),
                        ),
                    ],
                    row_w,
                    row_bg,
                ));
            }
        }
        let list_area = Rect::new(rows[2].x, rows[2].y, row_w as u16, rows[2].height);
        frame.render_widget(Paragraph::new(lines), list_area);
        if has_scroll {
            let max_scroll = items
                .len()
                .saturating_sub(visible_items)
                .min(u16::MAX as usize) as u16;
            render_slim_scrollbar(
                frame,
                Rect::new(
                    rows[2].right().saturating_sub(1),
                    rows[2].y,
                    1,
                    rows[2].height,
                ),
                scroll.min(u16::MAX as usize) as u16,
                max_scroll,
                visible_items,
                false,
                &self.theme,
            );
        }
        let feedback = self.control_feedback.as_deref().unwrap_or_else(|| {
            self.tr(
                "Composer draft is preserved; Control actions never enter the dialogue.",
                "Composer 草稿保持不变；控制操作不会进入对话。",
            )
        });
        frame.render_widget(
            Paragraph::new(feedback).style(Style::default().fg(
                if self.control_feedback.is_some() {
                    self.theme.warning
                } else {
                    self.theme.text_muted
                },
            )),
            rows[3],
        );

        if show_cursor {
            frame.set_cursor_position((
                rows[0]
                    .x
                    .saturating_add(prompt_w as u16)
                    .saturating_add(column.saturating_sub(control_skipped_cols) as u16)
                    .min(rows[0].right().saturating_sub(1)),
                rows[0].y,
            ));
        }
    }

    fn styled_info_panel_lines(&self, body: &str) -> Vec<Line<'static>> {
        let generic_tool_label = self.tr("Use tool", "调用工具");
        let mut lines = Vec::new();
        for raw_line in body.lines() {
            let trimmed_start = raw_line.trim_start();
            if raw_line.starts_with("  ") {
                if let Some(dot_idx) = trimmed_start.find(". ") {
                    let prefix_num = &trimmed_start[..dot_idx];
                    if !prefix_num.is_empty() && prefix_num.chars().all(|ch| ch.is_ascii_digit()) {
                        let tool_name = trimmed_start[dot_idx + 2..].trim();
                        let leading_spaces = raw_line.len() - trimmed_start.len();
                        let mut spans = vec![
                            Span::styled(
                                format!("{}{}. ", " ".repeat(leading_spaces), prefix_num),
                                Style::default().fg(self.theme.text_muted),
                            ),
                            Span::styled(
                                tool_name.to_string(),
                                Style::default()
                                    .fg(self.theme.brand)
                                    .add_modifier(Modifier::BOLD),
                            ),
                        ];
                        let title = tool_title(tool_name, self.locale);
                        if title != generic_tool_label {
                            spans.push(Span::styled(
                                "  ·  ",
                                Style::default().fg(self.theme.border_strong),
                            ));
                            spans.push(Span::styled(
                                title.to_string(),
                                Style::default().fg(self.theme.text_secondary),
                            ));
                        }
                        lines.push(Line::from(spans));
                        continue;
                    }
                }
                let detail = trimmed_start;
                let is_meta = detail.starts_with("20")
                    || detail.starts_with("session/")
                    || detail.starts_with("会话/");
                lines.push(Line::from(vec![
                    Span::styled("  ⎿ ", Style::default().fg(self.theme.border_strong)),
                    Span::styled(
                        detail.to_string(),
                        Style::default().fg(if is_meta {
                            self.theme.text_muted
                        } else {
                            self.theme.text_secondary
                        }),
                    ),
                ]));
                continue;
            }
            if let Some(open_idx) = raw_line.find('[') {
                if let Some(rel_close) = raw_line[open_idx + 1..].find(']') {
                    let close_idx = open_idx + 1 + rel_close;
                    let head = raw_line[..open_idx].trim_end();
                    let status = raw_line[open_idx + 1..close_idx].trim();
                    let tail = raw_line[close_idx + 1..].trim();
                    if !head.is_empty() && !status.is_empty() {
                        let status_color = info_status_color(status, &self.theme);
                        let mut spans = vec![
                            Span::styled(
                                "● ",
                                Style::default()
                                    .fg(status_color)
                                    .add_modifier(Modifier::BOLD),
                            ),
                            Span::styled(
                                head.to_string(),
                                Style::default()
                                    .fg(self.theme.text_primary)
                                    .add_modifier(Modifier::BOLD),
                            ),
                            Span::raw("  "),
                            Span::styled(
                                format!(" {status} "),
                                Style::default()
                                    .fg(status_color)
                                    .bg(self.theme.keycap_bg)
                                    .add_modifier(Modifier::BOLD),
                            ),
                        ];
                        if !tail.is_empty() {
                            spans.push(Span::styled(
                                format!("  {tail}"),
                                Style::default().fg(self.theme.text_muted),
                            ));
                        }
                        lines.push(Line::from(spans));
                        continue;
                    }
                }
            }
            lines.push(Line::from(Span::styled(
                raw_line.to_string(),
                Style::default().fg(self.theme.text_primary),
            )));
        }
        lines
    }

    fn render_info_panel(&mut self, frame: &mut Frame<'_>, area: Rect) {
        let Some(panel) = self.info_panel.as_ref() else {
            return;
        };
        frame.render_widget(Clear, area);
        let bg = self.theme.surface_elevated;
        let bottom_hints = join_key_hints(
            &[
                ("PageUp/PageDown", self.tr("scroll", "滚动")),
                ("Esc", self.tr("close", "关闭")),
            ],
            &self.theme,
            bg,
            true,
            true,
        );
        let block = modal_block(
            panel.title.clone(),
            None,
            self.theme.brand,
            self.theme.border_strong,
            bottom_hints,
            &self.theme,
        );
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }
        let content = if panel.formatted_sexpr {
            sexpr_reader_lines(&panel.body, &self.theme)
        } else {
            self.styled_info_panel_lines(&panel.body)
        };
        self.info_scroll =
            render_scrollable_modal_content(frame, inner, content, self.info_scroll, &self.theme);
    }

    fn render_approval(&mut self, frame: &mut Frame<'_>, area: Rect) {
        let Some(approval) = self.pending_approval.clone() else {
            return;
        };
        frame.render_widget(Clear, area);
        let bg = self.theme.surface_elevated;
        let requested_scope = match approval.requested_scope.as_str() {
            "once" => self.tr("Once", "一次"),
            "objective" => self.tr("Objective", "目标"),
            "session" => self.tr("Session", "会话"),
            _ => self.tr("Thread", "线程"),
        };
        let mut approve_keys = vec!["1"];
        if approval.allows_scope(ApprovalScope::Thread) {
            approve_keys.push("t");
        }
        if approval.allows_scope(ApprovalScope::Objective) {
            approve_keys.push("o");
        }
        if approval.allows_scope(ApprovalScope::Session) {
            approve_keys.push("s");
        }
        let approve_hint = approve_keys.join("/");
        let bottom_hints = join_key_hints(
            &[
                (&approve_hint, self.tr("approve", "批准")),
                ("n/Esc", self.tr("deny", "拒绝")),
            ],
            &self.theme,
            bg,
            true,
            true,
        );
        let block = modal_block(
            self.tr("Permission approval", "权限审批"),
            None,
            self.theme.warning,
            self.theme.warning,
            bottom_hints,
            &self.theme,
        );
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let mut lines = Vec::new();
        if let Some(note) = approval.escalated_note.as_deref() {
            lines.push(Line::from(vec![
                Span::styled(
                    "▲ ",
                    Style::default()
                        .fg(self.theme.warning)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(note.to_string(), Style::default().fg(self.theme.warning)),
            ]));
            lines.push(Line::from(""));
        }
        for text_line in approval.text.lines() {
            lines.push(Line::from(Span::styled(
                text_line.to_string(),
                Style::default().fg(self.theme.text_primary),
            )));
        }
        lines.push(Line::from(""));
        if approval.tool_label.is_some() || approval.command_preview.is_some() {
            let mut op_spans = vec![Span::styled(
                self.tr("Action    ", "操作      "),
                Style::default().fg(self.theme.text_muted),
            )];
            if let Some(tool_label) = approval.tool_label.as_deref() {
                op_spans.push(Span::styled(
                    tool_label.to_string(),
                    Style::default()
                        .fg(self.theme.brand)
                        .add_modifier(Modifier::BOLD),
                ));
                if approval.command_preview.is_some() {
                    op_spans.push(Span::styled(
                        " · ",
                        Style::default().fg(self.theme.border_strong),
                    ));
                }
            }
            if let Some(preview) = approval.command_preview.as_deref() {
                op_spans.push(Span::styled(
                    preview.to_string(),
                    Style::default().fg(self.theme.text_secondary),
                ));
            }
            lines.push(Line::from(op_spans));
        }
        lines.push(Line::from(vec![
            Span::styled(
                self.tr("Requested scope  ", "申请范围  "),
                Style::default().fg(self.theme.text_muted),
            ),
            Span::styled(
                format!(" {requested_scope} "),
                Style::default()
                    .fg(self.theme.warning)
                    .bg(self.theme.keycap_bg)
                    .add_modifier(Modifier::BOLD),
            ),
        ]));
        if !approval.capabilities.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(
                    self.tr("Access    ", "权限      "),
                    Style::default().fg(self.theme.text_muted),
                ),
                Span::styled(
                    truncate_display_width(
                        &approval.capabilities.join(" · "),
                        usize::from(inner.width.saturating_sub(10)).max(16),
                    ),
                    Style::default().fg(self.theme.warning),
                ),
            ]));
        }
        if let Some(error) = approval.error_notice.as_deref() {
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                Span::styled(
                    "✗ ",
                    Style::default()
                        .fg(self.theme.error)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(error.to_string(), Style::default().fg(self.theme.error)),
            ]));
        }
        let choice_span = |key: &str, label: &str, color: Color| -> Vec<Span<'static>> {
            vec![
                Span::styled(
                    format!("[{key}]"),
                    Style::default()
                        .fg(color)
                        .bg(self.theme.keycap_bg)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    format!(" {label}"),
                    Style::default().fg(self.theme.text_primary),
                ),
            ]
        };
        let mut action_spans = Vec::new();
        let mut choices = vec![("1", self.tr("Once", "一次"), self.theme.success)];
        if approval.allows_scope(ApprovalScope::Thread) {
            choices.push(("t", self.tr("Thread", "线程"), self.theme.brand));
        }
        if approval.allows_scope(ApprovalScope::Objective) {
            choices.push(("o", self.tr("Objective", "目标"), self.theme.brand));
        }
        if approval.allows_scope(ApprovalScope::Session) {
            choices.push(("s", self.tr("Session", "会话"), self.theme.warning));
        }
        choices.push(("n", self.tr("Deny", "拒绝"), self.theme.error));
        for (idx, (key, label, color)) in choices.iter().enumerate() {
            if idx > 0 {
                action_spans.push(Span::raw("  "));
            }
            action_spans.extend(choice_span(key, label, *color));
        }

        if inner.height >= 3 {
            let sections = Layout::default()
                .direction(Direction::Vertical)
                .constraints([Constraint::Min(1), Constraint::Length(2)])
                .split(inner);
            self.approval_scroll = render_scrollable_modal_content(
                frame,
                sections[0],
                lines,
                self.approval_scroll,
                &self.theme,
            );
            frame.render_widget(
                Paragraph::new(vec![
                    Line::from(Span::styled(
                        "─".repeat(usize::from(sections[1].width)),
                        Style::default().fg(self.theme.border_subtle),
                    )),
                    Line::from(action_spans),
                ]),
                sections[1],
            );
        } else {
            frame.render_widget(Paragraph::new(vec![Line::from(action_spans)]), inner);
        }
    }

    fn render_sessions(&self, frame: &mut Frame<'_>, area: Rect) {
        frame.render_widget(Clear, area);
        let bg = self.theme.surface_elevated;
        let bottom_hints = join_key_hints(
            &[
                ("↑/↓", self.tr("select", "选择")),
                ("Enter", self.tr("switch", "切换")),
                ("Esc", self.tr("close", "关闭")),
            ],
            &self.theme,
            bg,
            true,
            true,
        );
        let block = modal_block(
            self.tr("Sessions", "会话"),
            Some(format!("{}", self.sessions.len())),
            self.theme.focus,
            self.theme.border_strong,
            bottom_hints,
            &self.theme,
        );
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let visible_rows = usize::from(inner.height).max(1);
        let has_more = self.session_next_cursor.is_some();
        let estimated_rows = if self.sessions.is_empty() {
            2
        } else {
            self.sessions.len().saturating_mul(2) + usize::from(has_more)
        };
        let has_scroll = estimated_rows > visible_rows && inner.width > 4;
        let row_w = usize::from(if has_scroll {
            inner.width.saturating_sub(2)
        } else {
            inner.width
        });
        let mut lines = Vec::new();
        if self.sessions.is_empty() {
            lines.extend([
                Line::from(""),
                Line::from(Span::styled(
                    self.tr("No active Sessions are visible", "没有可见的活跃会话"),
                    Style::default().fg(self.theme.text_secondary),
                )),
            ]);
        } else {
            let max_title_w = row_w.saturating_sub(24).max(12);
            for (index, session) in self.sessions.iter().enumerate() {
                let selected = index == self.session_selection;
                let current = session.id == self.session_id;
                let row_bg = if selected {
                    self.theme.surface_selection
                } else {
                    bg
                };
                let mut headline = vec![
                    Span::styled(
                        if selected { "▌ " } else { "  " },
                        Style::default().fg(if selected {
                            self.theme.focus
                        } else {
                            self.theme.border_subtle
                        }),
                    ),
                    Span::styled(
                        if current { "● " } else { "○ " },
                        Style::default().fg(if current {
                            self.theme.success
                        } else {
                            self.theme.text_muted
                        }),
                    ),
                    Span::styled(
                        truncate_display_width(&session.title, max_title_w),
                        Style::default()
                            .fg(self.theme.text_primary)
                            .add_modifier(if selected {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            }),
                    ),
                    Span::styled(
                        format!("  {}", short_id(&session.id)),
                        Style::default().fg(self.theme.text_muted),
                    ),
                ];
                if current {
                    headline.push(Span::styled(
                        self.tr("  current", "  当前"),
                        Style::default().fg(self.theme.success),
                    ));
                }
                lines.push(pad_line_to_width(headline, row_w, row_bg));
                let meta_text = truncate_display_width(
                    &format!(
                        "{}  ·  {}  ·  {}",
                        short_id(&session.context_id),
                        short_id(&session.agent_id),
                        crate::local_time::format_utc_for_local(session.last_activity_at)
                    ),
                    row_w.saturating_sub(4).max(8),
                );
                lines.push(pad_line_to_width(
                    vec![
                        Span::raw("    "),
                        Span::styled(meta_text, Style::default().fg(self.theme.text_muted)),
                    ],
                    row_w,
                    row_bg,
                ));
            }
            if has_more {
                lines.push(Line::from(Span::styled(
                    self.tr(
                        "  ↓ Scroll down to load more sessions…",
                        "  ↓ 继续向下滚动加载更多会话…",
                    ),
                    Style::default().fg(self.theme.brand_soft),
                )));
            }
        }
        let max_scroll = lines
            .len()
            .saturating_sub(visible_rows)
            .min(u16::MAX as usize) as u16;
        let selected_row = self.session_selection.saturating_mul(2);
        let scroll = (selected_row
            .saturating_add(2 + usize::from(has_more))
            .saturating_sub(visible_rows)
            .min(u16::MAX as usize) as u16)
            .min(max_scroll);
        let list_area = Rect::new(inner.x, inner.y, row_w as u16, inner.height);
        frame.render_widget(Paragraph::new(lines).scroll((scroll, 0)), list_area);
        if has_scroll && max_scroll > 0 {
            render_slim_scrollbar(
                frame,
                Rect::new(inner.right().saturating_sub(1), inner.y, 1, inner.height),
                scroll,
                max_scroll,
                visible_rows,
                false,
                &self.theme,
            );
        }
    }
}

enum UiAction {
    None,
    Submit {
        text: String,
        dispatch_mode: Option<MessageDispatchMode>,
    },
    OpenControl,
    ExecuteControl(ControlAction),
    SwitchSession(String),
    LoadMoreSessions(isize),
    Approve(TuiApprovalChoice),
}

#[derive(Debug, Clone, Copy)]
enum TuiApprovalChoice {
    Once,
    Thread,
    Objective,
    Session,
    Deny,
}

enum ControlEffect {
    None,
    OpenShell,
    Quit,
}

struct TerminalSession {
    terminal: Terminal<CrosstermBackend<Stdout>>,
    keyboard_enhancement_enabled: bool,
    detected_appearance: Option<TerminalAppearance>,
}

static TERMINAL_HOOK_ONCE: Once = Once::new();
static ACTIVE_TERMINAL_SESSION: AtomicBool = AtomicBool::new(false);
static ACTIVE_TERMINAL_MOUSE: AtomicBool = AtomicBool::new(false);
static ACTIVE_TERMINAL_KITTY: AtomicBool = AtomicBool::new(false);

fn restore_raw_terminal_direct(mouse: bool, kitty: bool) {
    let _ = disable_raw_mode();
    let mut stdout = io::stdout();
    if kitty {
        let _ = execute!(stdout, PopKeyboardEnhancementFlags);
    }
    if mouse {
        let _ = execute!(stdout, DisableMouseCapture);
    }
    let _ = execute!(stdout, Show, DisableBracketedPaste, LeaveAlternateScreen);
}

fn install_terminal_panic_hook() {
    TERMINAL_HOOK_ONCE.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if ACTIVE_TERMINAL_SESSION.swap(false, Ordering::SeqCst) {
                let mouse = ACTIVE_TERMINAL_MOUSE.swap(false, Ordering::SeqCst);
                let kitty = ACTIVE_TERMINAL_KITTY.swap(false, Ordering::SeqCst);
                restore_raw_terminal_direct(mouse, kitty);
            }
            previous(info);
        }));
    });
}

pub(crate) fn register_active_terminal_session(mouse: bool, kitty: bool) {
    install_terminal_panic_hook();
    ACTIVE_TERMINAL_MOUSE.store(mouse, Ordering::SeqCst);
    ACTIVE_TERMINAL_KITTY.store(kitty, Ordering::SeqCst);
    ACTIVE_TERMINAL_SESSION.store(true, Ordering::SeqCst);
}

pub(crate) fn unregister_active_terminal_session() {
    ACTIVE_TERMINAL_SESSION.store(false, Ordering::SeqCst);
    ACTIVE_TERMINAL_MOUSE.store(false, Ordering::SeqCst);
    ACTIVE_TERMINAL_KITTY.store(false, Ordering::SeqCst);
}

fn restore_tui_terminal(keyboard_enhancement_enabled: bool) {
    unregister_active_terminal_session();
    restore_raw_terminal_direct(true, keyboard_enhancement_enabled);
}

impl TerminalSession {
    fn enter() -> Result<Self, TuiError> {
        if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
            return Err(
                "Morphz TUI requires an interactive terminal (stdin/stdout must be a TTY); use --plain for non-interactive pipes."
                    .into(),
            );
        }
        install_terminal_panic_hook();
        enable_raw_mode()?;
        register_active_terminal_session(false, false);
        let mut stdout = io::stdout();
        let detected_appearance = query_terminal_appearance();
        let keyboard_enhancement_enabled = supports_keyboard_enhancement().unwrap_or(false);
        drain_terminal_probe_events();
        // Capture mouse wheel events so trackpad/scroll wheel scrolls transcript
        // history, modals, and the embedded shell smoothly. Users can hold
        // Option/Shift while dragging for native terminal selection and copy.
        if let Err(error) = execute!(
            stdout,
            EnterAlternateScreen,
            EnableBracketedPaste,
            EnableMouseCapture
        ) {
            restore_tui_terminal(false);
            return Err(error.into());
        }
        register_active_terminal_session(true, false);
        let mut pushed_keyboard_flags = false;
        if keyboard_enhancement_enabled {
            if let Err(error) = execute!(
                stdout,
                PushKeyboardEnhancementFlags(keyboard_enhancement_flags())
            ) {
                restore_tui_terminal(false);
                return Err(error.into());
            }
            pushed_keyboard_flags = true;
            register_active_terminal_session(true, true);
        }
        let mut terminal = match Terminal::new(CrosstermBackend::new(stdout)) {
            Ok(terminal) => terminal,
            Err(error) => {
                restore_tui_terminal(pushed_keyboard_flags);
                return Err(error.into());
            }
        };
        if let Err(error) = terminal.show_cursor() {
            restore_tui_terminal(pushed_keyboard_flags);
            return Err(error.into());
        }
        Ok(Self {
            terminal,
            keyboard_enhancement_enabled: pushed_keyboard_flags,
            detected_appearance,
        })
    }
}

fn keyboard_enhancement_flags() -> KeyboardEnhancementFlags {
    KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES
        | KeyboardEnhancementFlags::REPORT_ALL_KEYS_AS_ESCAPE_CODES
        | KeyboardEnhancementFlags::REPORT_ALTERNATE_KEYS
        | KeyboardEnhancementFlags::REPORT_EVENT_TYPES
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        unregister_active_terminal_session();
        let _ = disable_raw_mode();
        if self.keyboard_enhancement_enabled {
            let _ = execute!(self.terminal.backend_mut(), PopKeyboardEnhancementFlags);
        }
        let _ = execute!(
            self.terminal.backend_mut(),
            Show,
            DisableMouseCapture,
            DisableBracketedPaste,
            LeaveAlternateScreen
        );
        let _ = self.terminal.show_cursor();
    }
}

#[cfg(unix)]
async fn wait_for_tui_termination_signal(
    sigterm: &mut Option<tokio::signal::unix::Signal>,
    sighup: &mut Option<tokio::signal::unix::Signal>,
    sigint: &mut Option<tokio::signal::unix::Signal>,
) {
    let wait_term = async {
        match sigterm.as_mut() {
            Some(signal) => {
                signal.recv().await;
            }
            None => std::future::pending::<()>().await,
        }
    };
    let wait_hup = async {
        match sighup.as_mut() {
            Some(signal) => {
                signal.recv().await;
            }
            None => std::future::pending::<()>().await,
        }
    };
    let wait_int = async {
        match sigint.as_mut() {
            Some(signal) => {
                signal.recv().await;
            }
            None => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        _ = wait_term => {}
        _ = wait_hup => {}
        _ = wait_int => {}
    }
}

#[cfg(not(unix))]
async fn wait_for_tui_termination_signal() {
    std::future::pending::<()>().await;
}

/// Runs the full-screen terminal frontend. Streamed assistant text is transient until the
/// Runtime commits the corresponding `chat/reply` terminal fact.
pub async fn run(
    runtime: MorphzRuntime,
    mut session: SessionHandle,
    initial_prompt: Option<String>,
    initial_harness: Option<crate::harness::ExactHarnessRef>,
) -> Result<(), TuiError> {
    #[cfg(unix)]
    let mut sigterm =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    #[cfg(unix)]
    let mut sighup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).ok();
    #[cfg(unix)]
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok();

    let mut state = UiState::new(&runtime, &session);
    #[cfg(unix)]
    let record_result = tokio::select! {
        biased;
        _ = wait_for_tui_termination_signal(&mut sigterm, &mut sighup, &mut sigint) => return Ok(()),
        result = session.record() => result,
    };
    #[cfg(not(unix))]
    let record_result = tokio::select! {
        biased;
        _ = wait_for_tui_termination_signal() => return Ok(()),
        result = session.record() => result,
    };
    if let Ok(Some(record)) = record_result {
        state.model = effective_tui_session_model(&runtime, &record);
        state.permission_mode = effective_tui_session_permission_mode(&runtime, &record);
        state.context_id = record.context_id;
        state.session_title = Some(record.title);
    }
    let mut terminal = TerminalSession::enter()?;
    state.keyboard_enhancement_enabled = terminal.keyboard_enhancement_enabled;
    let explicit_appearance = std::env::var("MORPHZ_TUI_APPEARANCE")
        .ok()
        .as_deref()
        .and_then(parse_appearance_hint)
        .is_some();
    if !explicit_appearance {
        if let Some(appearance) = terminal.detected_appearance {
            state.set_appearance(appearance);
        }
    }
    let mut durable_event_changes = runtime.subscribe_event_changes()?;
    let mut durable_notifications_live = true;
    let mut runtime_events = runtime.subscribe("*", 2_048);
    let mut runtime_events_live = true;
    let mut durable_event_cursor = 0_u64;
    let mut recent_event_ids = RecentTuiEventIds::default();
    let mut durable_delta_pending = false;
    let mut durable_retry_backoff: Option<DurableRetryBackoff> = None;
    let mut pending_harness = initial_harness;
    {
        let startup = async {
            let history = session.events(None).await.unwrap_or_default();
            for event in &history {
                state.ingest_history(event);
            }
            durable_event_cursor = history
                .iter()
                .filter_map(|event| event.sequence)
                .max()
                .unwrap_or_default();
            for event in &history {
                if event.sequence.is_some() && !is_ignored_internal_tui_event(event) {
                    recent_event_ids.insert(event.id.clone());
                }
            }
            if let Ok(view) = session.inspect_context_view().await {
                let busy = view
                    .active_activations
                    .iter()
                    .any(|activation| activation.session_id == state.session_id);
                state.update_context(&view);
                if busy {
                    state.busy = true;
                    state.status = state.tr("running", "执行中").to_string();
                }
            }
            if let Ok(model_options) = runtime.inference_model_options().await {
                state.model_options = model_options;
            }
            sync_session_pending_approval(&runtime, &mut state).await;
            if let Some(prompt) = initial_prompt.filter(|value| !value.trim().is_empty()) {
                submit_prompt(
                    &runtime,
                    &session,
                    &mut state,
                    prompt,
                    &mut pending_harness,
                    None,
                )
                .await;
            }
        };
        #[cfg(unix)]
        tokio::select! {
            biased;
            _ = wait_for_tui_termination_signal(&mut sigterm, &mut sighup, &mut sigint) => return Ok(()),
            () = startup => {}
        }
        #[cfg(not(unix))]
        tokio::select! {
            biased;
            _ = wait_for_tui_termination_signal() => return Ok(()),
            () = startup => {}
        }
    }

    let mut input_events = EventStream::new();
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(80));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let shell_cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let mut embedded_shell: Option<shell::EmbeddedShell> = None;
    let mut shell_visible = false;

    loop {
        if let Some(shell) = embedded_shell.as_mut() {
            shell.poll();
            if !shell_visible && shell.is_finished() {
                embedded_shell = None;
            }
        }
        terminal.terminal.draw(|frame| {
            if shell_visible && state.pending_approval.is_none() {
                state.render_with_composer_cursor(frame, false);
                if let Some(shell) = embedded_shell.as_mut() {
                    shell.render(frame, state.theme, state.locale);
                }
            } else {
                state.render(frame);
            }
        })?;
        #[cfg(unix)]
        let wait_signal = wait_for_tui_termination_signal(&mut sigterm, &mut sighup, &mut sigint);
        #[cfg(not(unix))]
        let wait_signal = wait_for_tui_termination_signal();
        tokio::select! {
            _ = wait_signal => {
                break;
            }
            maybe_event = input_events.next() => {
                let Some(event) = maybe_event else { break; };
                match event? {
                    Event::Key(key) if matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) => {
                        if shell_visible && state.pending_approval.is_none() {
                            if embedded_shell
                                .as_mut()
                                .is_some_and(shell::EmbeddedShell::is_finished)
                            {
                                if key.kind == KeyEventKind::Press
                                    && (is_shell_escape_key(key)
                                        || matches!(
                                            key.code,
                                            KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q')
                                        ))
                                {
                                    shell_visible = false;
                                    embedded_shell = None;
                                }
                            } else if is_shell_escape_key(key) {
                                if key.kind == KeyEventKind::Press {
                                    shell_visible = false;
                                }
                            } else if let Some(shell) = embedded_shell.as_mut() {
                                shell.send_key(key);
                            }
                            continue;
                        }
                        match key_action(&mut state, key) {
                            UiAction::None => {}
                            UiAction::Approve(choice) => {
                                if let Some(approval) = state.pending_approval.as_ref() {
                                    let approval_id = approval.id.clone();
                                    let result = match choice {
                                        TuiApprovalChoice::Once => runtime.decide_approval(
                                            &approval_id,
                                            ApprovalDecision::AllowOnce {
                                                rationale: state.tr(
                                                    "The user allowed this request once in the Morphz terminal interface",
                                                    "用户已在 Morphz 终端界面中仅批准本次请求",
                                                ).to_string(),
                                                risk_tags: vec!["human-approved".to_string()],
                                            },
                                        ).await,
                                        TuiApprovalChoice::Thread => runtime.allow_approval_capability_scope(
                                            &approval_id,
                                            CapabilityLeaseScope::Thread,
                                            state.tr("The user allowed this capability in the current Thread", "用户允许当前线程复用这项能力").to_string(),
                                        ).await,
                                        TuiApprovalChoice::Objective => runtime.allow_approval_capability_scope(
                                            &approval_id,
                                            CapabilityLeaseScope::Objective,
                                            state.tr("The user allowed this capability in the current Objective", "用户允许当前目标复用这项能力").to_string(),
                                        ).await,
                                        TuiApprovalChoice::Session => runtime.allow_approval_capability_scope(
                                            &approval_id,
                                            CapabilityLeaseScope::Session,
                                            state.tr("The user allowed this capability in the current Session", "用户允许当前会话复用这项能力").to_string(),
                                        ).await,
                                        TuiApprovalChoice::Deny => runtime.decide_approval(
                                            &approval_id,
                                            ApprovalDecision::Deny {
                                                rationale: state.tr(
                                                    "The user denied in the Morphz terminal interface",
                                                    "用户已在 Morphz 终端界面中拒绝",
                                                ).to_string(),
                                                risk_tags: vec!["human-denied".to_string()],
                                            },
                                        ).await,
                                    };
                                    match result {
                                        Ok(()) => {
                                            state.pending_approval = None;
                                            let message = match choice {
                                                TuiApprovalChoice::Once => state.tr("Permission approved once.", "权限请求已批准一次。"),
                                                TuiApprovalChoice::Thread => state.tr("Permission approved for this Thread.", "已为当前线程批准这项权限。"),
                                                TuiApprovalChoice::Objective => state.tr("Permission approved for this Objective.", "已为当前目标批准这项权限。"),
                                                TuiApprovalChoice::Session => state.tr("Permission approved for this Session.", "已为当前会话批准这项权限。"),
                                                TuiApprovalChoice::Deny => state.tr("Permission request denied.", "权限请求已拒绝。"),
                                            };
                                            if matches!(choice, TuiApprovalChoice::Deny) {
                                                state.refresh_busy_from_live_attempts();
                                                state.status = if state.busy {
                                                    state.tr("running", "执行中")
                                                } else {
                                                    state.tr("ready", "就绪")
                                                }
                                                .to_string();
                                            } else {
                                                state.busy = true;
                                                state.status = state
                                                    .tr("approval allowed · continuing", "审批已通过 · 继续执行")
                                                    .to_string();
                                            }
                                            state.push(EntryKind::System, message);
                                            sync_session_pending_approval(&runtime, &mut state).await;
                                        }
                                        Err(error) => {
                                            if matches!(
                                                runtime.get_pending_human_approval(&approval_id).await,
                                                Ok(None)
                                            ) {
                                                state.pending_approval = None;
                                                state.refresh_busy_from_live_attempts();
                                                state.status = if state.busy {
                                                    state.tr("running", "执行中")
                                                } else {
                                                    state.tr("ready", "就绪")
                                                }
                                                .to_string();
                                                state.push(
                                                    EntryKind::System,
                                                    state.tr(
                                                        "This permission request was already resolved.",
                                                        "该权限请求已处理完成，已关闭审批窗口。",
                                                    ),
                                                );
                                                sync_session_pending_approval(&runtime, &mut state).await;
                                            } else {
                                                if let Some(pending) = state.pending_approval.as_mut() {
                                                    pending.error_notice = Some(error.clone());
                                                }
                                                state.push(EntryKind::Error, error);
                                            }
                                        }
                                    }
                                }
                            }
                            UiAction::Submit { text, dispatch_mode } => {
                                submit_prompt(
                                    &runtime,
                                    &session,
                                    &mut state,
                                    text,
                                    &mut pending_harness,
                                    dispatch_mode,
                                )
                                .await;
                            }
                            UiAction::OpenControl => {
                                if let Ok(model_options) = runtime.inference_model_options().await {
                                    state.model_options = model_options;
                                }
                                state.tool_names = runtime.tool_names();
                                state.open_control();
                            }
                            UiAction::ExecuteControl(action) => {
                                match execute_control_action(&runtime, &session, &mut state, action).await {
                                    ControlEffect::None => {}
                                    ControlEffect::Quit => break,
                                    ControlEffect::OpenShell => {
                                        let needs_shell = embedded_shell
                                            .as_mut()
                                            .is_none_or(shell::EmbeddedShell::is_finished);
                                        if needs_shell {
                                            match shell::EmbeddedShell::spawn(&shell_cwd) {
                                                Ok(shell) => embedded_shell = Some(shell),
                                                Err(error) => {
                                                    state.status = if state.locale.is_chinese() {
                                                        format!("无法打开内嵌终端：{error}")
                                                    } else {
                                                        format!("Could not open the embedded shell: {error}")
                                                    };
                                                    embedded_shell = None;
                                                }
                                            }
                                        }
                                        shell_visible = embedded_shell.is_some();
                                    }
                                }
                            }
                            UiAction::LoadMoreSessions(advance) => {
                                load_more_sessions(&runtime, &mut state, advance).await;
                            }
                            UiAction::SwitchSession(session_id) => {
                                match switch_tui_session(
                                    &runtime,
                                    &mut session,
                                    &mut state,
                                    &session_id,
                                ).await {
                                    Ok(Some(history)) => {
                                        recent_event_ids.clear();
                                        pending_harness = None;
                                        durable_event_cursor = history
                                            .iter()
                                            .filter_map(|event| event.sequence)
                                            .max()
                                            .unwrap_or_default();
                                        for event in history {
                                            if event.sequence.is_some()
                                                && !is_ignored_internal_tui_event(&event)
                                            {
                                                recent_event_ids.insert(event.id);
                                            }
                                        }
                                        // Preserve target-session streams and cross-session context
                                        // refreshes that arrived during the async switch window.
                                        let buffered = std::iter::from_fn(|| {
                                            runtime_events.try_recv().ok()
                                        })
                                        .collect::<Vec<_>>();
                                        let buffered_refresh =
                                            replay_buffered_live_events_after_switch(
                                                buffered,
                                                &mut recent_event_ids,
                                                &mut state,
                                            );
                                        reconcile_tui_refresh(
                                            &runtime,
                                            &session,
                                            &mut state,
                                            buffered_refresh,
                                        )
                                        .await;
                                        match drain_durable_event_page(
                                            &runtime,
                                            &session,
                                            &mut state,
                                            &mut durable_event_cursor,
                                            &mut recent_event_ids,
                                        )
                                        .await
                                        {
                                            Ok(has_more) => {
                                                durable_retry_backoff = None;
                                                durable_delta_pending = has_more;
                                            }
                                            Err(()) => {
                                                durable_delta_pending = false;
                                                durable_retry_backoff = Some(
                                                    DurableRetryBackoff::initial_at(
                                                        tokio::time::Instant::now(),
                                                    ),
                                                );
                                            }
                                        }
                                    }
                                    Ok(None) => {}
                                    Err(error) => {
                                        state.push(
                                            EntryKind::Error,
                                            if state.locale.is_chinese() {
                                                format!("切换会话失败：{error}")
                                            } else {
                                                format!("Could not switch Session: {error}")
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                    Event::Paste(text) if shell_visible && state.pending_approval.is_none() => {
                        if let Some(shell) = embedded_shell.as_mut() {
                            shell.send_paste(&text);
                        }
                    }
                    Event::Paste(text) if state.show_control && state.pending_approval.is_none() => {
                        state
                            .control_input
                            .insert_str(&text.replace(['\r', '\n'], " "));
                        state.control_selection = 0;
                        state.control_feedback = None;
                        state.reconcile_control_selection();
                    }
                    Event::Paste(_)
                        if state.pending_approval.is_some()
                            || state.show_help
                            || state.show_objectives
                            || state.show_sessions
                            || state.info_panel.is_some() => {}
                    Event::Paste(text) => {
                        state.focus = UiFocus::Composer;
                        state.composer.insert_str(&text);
                    }
                    Event::Mouse(mouse) => {
                        if shell_visible && state.pending_approval.is_none() {
                            if let Some(shell) = embedded_shell.as_mut() {
                                shell.scroll_wheel(mouse.kind);
                            }
                        } else if let UiAction::LoadMoreSessions(advance) =
                            state.handle_mouse_event(mouse)
                        {
                            load_more_sessions(&runtime, &mut state, advance).await;
                        }
                    }
                    _ => {}
                }
            }
            event = async {
                if runtime_events_live {
                    runtime_events.recv().await
                } else {
                    std::future::pending().await
                }
            } => {
                let Some(event) = event else {
                    runtime_events_live = false;
                    state.push(EntryKind::Error, state.tr(
                        "The Runtime event channel has closed.",
                        "运行时事件通道已关闭。",
                    ));
                    state.busy = false;
                    state.cancel_confirmation_armed = false;
                    continue;
                };
                if accept_live_runtime_event(&mut recent_event_ids, &state, &event) {
                    ingest_tui_runtime_event(&runtime, &session, &mut state, event).await;
                }
            }
            changed = async {
                if durable_notifications_live && durable_retry_backoff.is_none() {
                    durable_event_changes.changed().await
                } else {
                    std::future::pending().await
                }
            } => {
                if changed.is_err() {
                    durable_notifications_live=false;
                    durable_delta_pending = false;
                    state.push(EntryKind::Error,"Durable change notifications closed; retained output is preserved. Reopen the view to reconnect.");
                    continue;
                }
                // A native committed-change hint owns this bounded delta.
                // Local animation ticks perform no data reads.
                match drain_durable_event_page(
                    &runtime,
                    &session,
                    &mut state,
                    &mut durable_event_cursor,
                    &mut recent_event_ids,
                )
                .await
                {
                    Ok(has_more) => {
                        durable_retry_backoff = None;
                        durable_delta_pending = has_more;
                    }
                    Err(()) => {
                        durable_delta_pending = false;
                        durable_retry_backoff =
                            Some(DurableRetryBackoff::initial_at(tokio::time::Instant::now()));
                    }
                }
            }
            _ = async {
                match durable_retry_backoff {
                    Some(backoff) => tokio::time::sleep_until(backoff.deadline).await,
                    None => std::future::pending::<()>().await,
                }
            }, if durable_retry_backoff.is_some() => {
                match drain_durable_event_page(
                    &runtime,
                    &session,
                    &mut state,
                    &mut durable_event_cursor,
                    &mut recent_event_ids,
                )
                .await
                {
                    Ok(has_more) => {
                        durable_retry_backoff = None;
                        durable_delta_pending = has_more;
                    }
                    Err(()) => {
                        durable_delta_pending = false;
                        durable_retry_backoff = Some(DurableRetryBackoff::next_at(
                            durable_retry_backoff,
                            tokio::time::Instant::now(),
                        ));
                    }
                }
            }
            _ = tokio::task::yield_now(), if durable_delta_pending => {
                match drain_durable_event_page(
                    &runtime,
                    &session,
                    &mut state,
                    &mut durable_event_cursor,
                    &mut recent_event_ids,
                )
                .await
                {
                    Ok(has_more) => {
                        durable_retry_backoff = None;
                        durable_delta_pending = has_more;
                    }
                    Err(()) => {
                        durable_delta_pending = false;
                        durable_retry_backoff =
                            Some(DurableRetryBackoff::initial_at(tokio::time::Instant::now()));
                    }
                }
            }
            _ = tick.tick() => {
                state.spinner = state.spinner.wrapping_add(1);
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DurableRetryBackoff {
    deadline: tokio::time::Instant,
    delay: std::time::Duration,
}

impl DurableRetryBackoff {
    fn initial_at(now: tokio::time::Instant) -> Self {
        let delay = std::time::Duration::from_millis(100);
        Self {
            deadline: now + delay,
            delay,
        }
    }

    fn next_at(previous: Option<Self>, now: tokio::time::Instant) -> Self {
        let delay = match previous {
            Some(prev) => prev
                .delay
                .saturating_mul(2)
                .min(std::time::Duration::from_secs(5)),
            None => std::time::Duration::from_millis(100),
        };
        Self {
            deadline: now + delay,
            delay,
        }
    }
}

#[derive(Debug, Default)]
struct RecentTuiEventIds {
    ids: HashSet<String>,
    order: VecDeque<String>,
}

impl RecentTuiEventIds {
    fn contains(&self, event_id: &str) -> bool {
        self.ids.contains(event_id)
    }

    fn clear(&mut self) {
        self.ids.clear();
        self.order.clear();
    }

    fn remove(&mut self, event_id: &str) -> bool {
        if !self.ids.remove(event_id) {
            return false;
        }
        self.order.retain(|existing| existing != event_id);
        true
    }

    fn insert(&mut self, event_id: String) -> bool {
        if !self.ids.insert(event_id.clone()) {
            return false;
        }
        self.order.push_back(event_id);
        while self.order.len() > TUI_RECENT_EVENT_ID_CAPACITY {
            if let Some(expired) = self.order.pop_front() {
                self.ids.remove(&expired);
            }
        }
        true
    }
}

fn is_ephemeral_tui_event(event: &RuntimeEvent) -> bool {
    event.event_type == "runtime_ephemeral" || event.topic == "runtime/model_stream"
}

fn is_ignored_internal_tui_event(event: &RuntimeEvent) -> bool {
    is_internal_model_output(&event.payload)
        && !event.topic.starts_with("runtime/approval_")
        && event.topic != "runtime/session_permission_policy_changed"
}

fn accept_live_runtime_event(
    recent: &mut RecentTuiEventIds,
    state: &UiState,
    event: &RuntimeEvent,
) -> bool {
    if is_ignored_internal_tui_event(event) {
        return false;
    }
    let (matches_session, matches_context) = tui_event_relevance(state, event);
    if !matches_session && !matches_context {
        return false;
    }
    if matches_session && !is_ephemeral_tui_event(event) {
        return recent.insert(event.id.clone());
    }
    true
}

fn durable_delta_has_more(
    fetched: usize,
    previous_cursor: u64,
    next_cursor: u64,
    page_limit: usize,
) -> bool {
    fetched >= page_limit && next_cursor > previous_cursor
}

async fn drain_durable_event_page(
    runtime: &MorphzRuntime,
    session: &SessionHandle,
    state: &mut UiState,
    durable_event_cursor: &mut u64,
    recent_event_ids: &mut RecentTuiEventIds,
) -> Result<bool, ()> {
    let Ok(events) = session.events(Some(*durable_event_cursor)).await else {
        return Err(());
    };
    let fetched = events.len();
    let previous_cursor = *durable_event_cursor;
    let mut refresh = TuiRefreshFlags::default();
    for event in events {
        if let Some(sequence) = event.sequence {
            *durable_event_cursor = (*durable_event_cursor).max(sequence);
        }
        if is_ignored_internal_tui_event(&event) {
            continue;
        }
        if event.id.is_empty() || recent_event_ids.insert(event.id.clone()) {
            refresh.merge(apply_tui_runtime_event(state, event));
        }
    }
    reconcile_tui_refresh(runtime, session, state, refresh).await;
    Ok(durable_delta_has_more(
        fetched,
        previous_cursor,
        *durable_event_cursor,
        TUI_DURABLE_EVENT_PAGE_LIMIT,
    ))
}

async fn query_tui_context_delegations(
    runtime: &MorphzRuntime,
    context_id: &str,
) -> Result<Vec<DelegationRecord>, RuntimeError> {
    runtime
        .query_delegations(DelegationFilter {
            parent_context_id: Some(context_id.to_string()),
            include_terminal: true,
            newest_first: true,
            limit: Some(100),
            ..Default::default()
        })
        .await
}

async fn load_more_sessions(runtime: &MorphzRuntime, state: &mut UiState, advance: isize) {
    let Some(cursor) = state.session_next_cursor.clone() else {
        return;
    };
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    match sdk
        .list_sessions_page(
            &principal.principal_id,
            crate::memory::RuntimeDirectoryQuery {
                cursor: Some(cursor),
                ..Default::default()
            },
        )
        .await
    {
        Ok(page) => {
            state.session_next_cursor = page.next_cursor;
            let selected = state.selected_session_id().map(str::to_owned);
            let mut sessions = std::mem::take(&mut state.sessions);
            let ids = sessions
                .iter()
                .map(|session| session.id.clone())
                .collect::<HashSet<_>>();
            sessions.extend(page.sessions.into_iter().filter(|s| !ids.contains(&s.id)));
            state.set_sessions(sessions);
            if let Some(selected) = selected {
                if let Some(index) = state.sessions.iter().position(|s| s.id == selected) {
                    state.session_selection = index;
                }
            }
            if advance != 0 && !state.sessions.is_empty() {
                state.move_session_selection(advance);
            }
        }
        Err(error) => state.push(EntryKind::Error, error.to_string()),
    }
}

fn tui_event_relevance(state: &UiState, event: &RuntimeEvent) -> (bool, bool) {
    let event_session_id = event.payload.get("session_id").and_then(Value::as_str);
    let event_context_id = event.payload.get("context_id").and_then(Value::as_str);
    let matches_session = event_session_id == Some(state.session_id.as_str());
    let matches_context = matches_session
        || event_context_id == Some(state.context_id.as_str())
        || (event_session_id.is_none()
            && event_context_id.is_none()
            && (event.topic == "chat/context_tx_committed"
                || event.topic == "chat/delegate"
                || event.topic.starts_with("objective/")
                || event.topic.starts_with("delegation/")));
    (matches_session, matches_context)
}

#[derive(Default, Clone, Copy)]
struct TuiRefreshFlags {
    refresh_context: bool,
    refresh_delegations: bool,
    sync_approval: bool,
}

impl TuiRefreshFlags {
    fn merge(&mut self, other: Self) {
        self.refresh_context |= other.refresh_context;
        self.refresh_delegations |= other.refresh_delegations;
        self.sync_approval |= other.sync_approval;
    }
}

fn apply_tui_runtime_event(state: &mut UiState, event: RuntimeEvent) -> TuiRefreshFlags {
    if is_ignored_internal_tui_event(&event) {
        return TuiRefreshFlags::default();
    }
    let (matches_session, matches_context) = tui_event_relevance(state, &event);
    let attempt_terminal = event.topic == "runtime/model_attempt_state"
        && event.payload.get("terminal").and_then(Value::as_bool) == Some(true);
    let progress_provider_wait = event.topic == "chat/progress"
        && event.payload.get("disposition").and_then(Value::as_str) == Some("provider_wait");
    let refresh_session = matches_session
        && (attempt_terminal
            || progress_provider_wait
            || matches!(
                event.topic.as_str(),
                "chat/user_message"
                    | "chat/steering"
                    | "chat/reply"
                    | "chat/no_reply"
                    | "chat/cancelled"
                    | "chat/runtime_error"
                    | "chat/outbound_message"
                    | "chat/session_signal"
                    | "chat/tool_output"
                    | "chat/context_tx_committed"
                    | "chat/delegate"
                    | "runtime/thread_cancelled"
                    | "runtime/tool_calls_selected"
                    | "runtime/session_restored"
                    | "runtime/thread_result"
                    | "runtime/thread_waiting"
                    | "plan/infer_result"
                    | "runtime/user_input_requested"
                    | "runtime/provider_wait"
                    | "runtime/response_protocol_fused"
                    | "runtime/session_permission_policy_changed"
                    | "session/io_state"
                    | "runtime/approval_requested"
                    | "runtime/approval_decision"
                    | "runtime/approval_escalated"
            ));
    let refresh_context = matches_context
        && (event.topic == "chat/context_tx_committed"
            || event.topic == "chat/delegate"
            || event.topic.starts_with("objective/")
            || event.topic.starts_with("delegation/"));
    let refresh_delegations = matches_context
        && (event.topic == "chat/delegate"
            || event.topic == "chat/tool_output"
            || event.topic.starts_with("delegation/"));
    let sync_approval = matches_session
        && matches!(
            event.topic.as_str(),
            "runtime/approval_requested"
                | "runtime/approval_escalated"
                | "runtime/approval_decision"
                | "chat/cancelled"
                | "runtime/thread_cancelled"
        );
    state.on_runtime_event(event);
    TuiRefreshFlags {
        refresh_context: refresh_session || refresh_context,
        refresh_delegations: refresh_delegations
            || (state.active_view == UiView::Tasks && (refresh_session || refresh_context)),
        sync_approval,
    }
}

fn replay_buffered_live_events_after_switch(
    events: impl IntoIterator<Item = RuntimeEvent>,
    recent: &mut RecentTuiEventIds,
    state: &mut UiState,
) -> TuiRefreshFlags {
    let mut refresh = TuiRefreshFlags::default();
    for event in events {
        if accept_live_runtime_event(recent, state, &event) {
            refresh.merge(apply_tui_runtime_event(state, event));
        }
    }
    refresh
}

async fn reconcile_tui_refresh(
    runtime: &MorphzRuntime,
    session: &SessionHandle,
    state: &mut UiState,
    flags: TuiRefreshFlags,
) {
    if flags.sync_approval {
        sync_session_pending_approval(runtime, state).await;
    }
    if flags.refresh_context {
        if let Ok(view) = session.inspect_context_view().await {
            state.update_context(&view);
            let session_active = view
                .active_activations
                .iter()
                .any(|activation| activation.session_id == state.session_id);
            if !session_active
                && state.pending_approval.is_none()
                && !state.auto_reviewing_approvals.is_empty()
            {
                state.auto_reviewing_approvals.clear();
                state.refresh_busy_from_live_attempts();
                if !state.busy {
                    state.status = state.tr("ready", "就绪").to_string();
                }
            }
        }
    }
    if state.active_view == UiView::Tasks && (flags.refresh_context || flags.refresh_delegations) {
        if let Ok(delegations) = query_tui_context_delegations(runtime, &state.context_id).await {
            state.delegations = delegations;
        }
    }
}

async fn ingest_tui_runtime_event(
    runtime: &MorphzRuntime,
    session: &SessionHandle,
    state: &mut UiState,
    event: RuntimeEvent,
) {
    let flags = apply_tui_runtime_event(state, event);
    reconcile_tui_refresh(runtime, session, state, flags).await;
}

fn effective_tui_session_model(runtime: &MorphzRuntime, record: &SessionRecord) -> String {
    record
        .model_alias
        .clone()
        .unwrap_or_else(|| runtime.model())
}

fn effective_tui_session_permission_mode(
    runtime: &MorphzRuntime,
    record: &SessionRecord,
) -> PermissionMode {
    if let Some(mode) = record.permission_mode {
        return mode;
    }
    match record.sandbox_mode {
        Some(SandboxMode::DangerFullAccess) => PermissionMode::FullAccess,
        Some(sandbox_mode) => {
            let (_, approval_policy, reviewer) = runtime.config().permissions.preset();
            PermissionMode::from_effective_controls(sandbox_mode, approval_policy, reviewer)
        }
        None => runtime.config().permissions.effective_mode(),
    }
}

async fn persist_tui_session_model(
    runtime: &MorphzRuntime,
    session_id: &str,
    model: &str,
) -> Result<SessionRecord, RuntimeError> {
    let model = model.trim();
    let options = runtime.inference_model_options().await?;
    if !options.iter().any(|option| option.id == model) {
        return Err(format!(
            "model '{model}' is not present in the discovered and enabled model catalog"
        )
        .into());
    }
    runtime
        .update_session(
            session_id,
            SessionUpdate {
                model_alias: Some(Some(model.to_string())),
                ..SessionUpdate::default()
            },
        )
        .await?
        .ok_or_else(|| format!("Session '{session_id}' does not exist").into())
}

async fn persist_tui_session_reasoning_effort(
    runtime: &MorphzRuntime,
    session_id: &str,
    effort: Option<ReasoningEffort>,
) -> Result<SessionRecord, RuntimeError> {
    runtime
        .update_session(
            session_id,
            SessionUpdate {
                reasoning_effort: Some(effort.map(|value| value.as_str().to_string())),
                ..SessionUpdate::default()
            },
        )
        .await?
        .ok_or_else(|| format!("Session '{session_id}' does not exist").into())
}

async fn persist_tui_session_permission_mode(
    runtime: &MorphzRuntime,
    session_id: &str,
    permission_mode: PermissionMode,
) -> Result<SessionRecord, RuntimeError> {
    runtime
        .update_session(
            session_id,
            SessionUpdate {
                permission_mode: Some(Some(permission_mode)),
                ..SessionUpdate::default()
            },
        )
        .await?
        .ok_or_else(|| format!("Session '{session_id}' does not exist").into())
}

async fn execute_control_action(
    runtime: &MorphzRuntime,
    session: &SessionHandle,
    state: &mut UiState,
    action: ControlAction,
) -> ControlEffect {
    state.close_control();
    match action {
        ControlAction::ShowHelp => {
            state.close_nonapproval_overlays();
            state.show_help = true;
        }
        ControlAction::ShowConversation => state.set_active_view(UiView::Conversation),
        ControlAction::ShowTasks => {
            state.set_active_view(UiView::Tasks);
            if let Ok(delegations) = query_tui_context_delegations(runtime, &state.context_id).await
            {
                state.delegations = delegations;
            }
        }
        ControlAction::ShowMind => state.set_active_view(UiView::Mind),
        ControlAction::ShowSessions => {
            let sdk = MorphzSdk::new(runtime.clone());
            let principal = sdk.default_principal();
            match sdk
                .list_sessions_page(&principal.principal_id, Default::default())
                .await
            {
                Ok(page) => {
                    state.session_next_cursor = page.next_cursor;
                    state.set_sessions(page.sessions);
                    state.close_nonapproval_overlays();
                    state.show_sessions = true;
                }
                Err(error) => {
                    state.status = if state.locale.is_chinese() {
                        format!("读取会话列表失败：{error}")
                    } else {
                        format!("Could not load Sessions: {error}")
                    };
                }
            }
        }
        ControlAction::ShowObjectives => {
            state.close_nonapproval_overlays();
            state.show_objectives = true;
            state.objective_scroll = 0;
        }
        ControlAction::ShowTools => {
            let mut tools = runtime.tool_names();
            tools.sort();
            tools.dedup();
            let body = if tools.is_empty() {
                state
                    .tr(
                        "Runtime currently exposes no tools.",
                        "Runtime 当前没有暴露工具。",
                    )
                    .to_string()
            } else {
                tools
                    .iter()
                    .enumerate()
                    .map(|(index, name)| format!("{:>3}. {name}", index + 1))
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            let title = if state.locale.is_chinese() {
                format!("可用工具 · {}", tools.len())
            } else {
                format!("Available tools · {}", tools.len())
            };
            state.show_info_panel(title, body);
        }
        ControlAction::ShowExecutionJobs => {
            let sdk = MorphzSdk::new(runtime.clone());
            let principal = sdk.default_principal();
            match sdk
                .list_execution_jobs(
                    &principal.principal_id,
                    ExecutionJobQuery {
                        context_id: Some(state.context_id.clone()),
                        include_terminal: true,
                        newest_first: true,
                        limit: Some(50),
                        ..Default::default()
                    },
                )
                .await
            {
                Ok(page) => {
                    let body = if page.items.is_empty() {
                        state
                            .tr(
                                "The current Context has no retained Execution Jobs.",
                                "当前 Context 没有保留的执行任务。",
                            )
                            .to_string()
                    } else {
                        let mut rendered = page
                            .items
                            .iter()
                            .map(|job| {
                                format!(
                                    "{}  [{}]\n  {} · {}  ·  {} @ {}\n  {}",
                                    job.id,
                                    localized_execution_job_status(state.locale, job.status),
                                    state.tr("session", "会话"),
                                    short_id(&job.session_id),
                                    job.tool_name,
                                    job.target_id,
                                    job.created_at,
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n\n");
                        if page.next_cursor.is_some() {
                            rendered.push_str("\n\n");
                            rendered.push_str(state.tr(
                                "… Showing first 50 Execution Jobs; run `morphz execution job list` for earlier pages.",
                                "… 已达当前单页上限 (50 条)，更多记录请运行 `morphz execution job list`。",
                            ));
                        }
                        rendered
                    };
                    let title = if state.locale.is_chinese() {
                        format!(
                            "执行任务 · {}{}",
                            page.items.len(),
                            if page.next_cursor.is_some() { "+" } else { "" }
                        )
                    } else {
                        format!(
                            "Execution Jobs · {}{}",
                            page.items.len(),
                            if page.next_cursor.is_some() { "+" } else { "" }
                        )
                    };
                    state.show_info_panel(title, body);
                }
                Err(error) => {
                    state.status = if state.locale.is_chinese() {
                        format!("读取执行任务失败：{error}")
                    } else {
                        format!("Could not load Execution Jobs: {error}")
                    };
                }
            }
        }
        ControlAction::ShowDelegations => {
            match query_tui_context_delegations(runtime, &state.context_id).await {
                Ok(delegations) => {
                    state.delegations.clone_from(&delegations);
                    let body = if delegations.is_empty() {
                        state
                            .tr("There are no subagent delegations.", "当前没有子代理委派。")
                            .to_string()
                    } else {
                        delegations
                            .iter()
                            .map(|delegation| {
                                format!(
                                    "{}  [{}]\n  {}",
                                    delegation.id,
                                    localized_delegation_status(state.locale, &delegation.status),
                                    delegation.task.replace('\n', " ")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n\n")
                    };
                    let title = if state.locale.is_chinese() {
                        format!("子代理委派 · {}", delegations.len())
                    } else {
                        format!("Delegations · {}", delegations.len())
                    };
                    state.show_info_panel(title, body);
                }
                Err(error) => {
                    state.status = if state.locale.is_chinese() {
                        format!("读取委派失败：{error}")
                    } else {
                        format!("Could not read delegations: {error}")
                    };
                }
            }
        }
        ControlAction::InspectContext => match session.inspect_context_view().await {
            Ok(view) => {
                let body = view.sexpr.clone();
                state.update_context(&view);
                state.show_sexpr_panel(state.tr("Context encoding", "Context 编码"), body);
            }
            Err(error) => {
                state.status = if state.locale.is_chinese() {
                    format!("读取 Context 失败：{error}")
                } else {
                    format!("Could not inspect the Context: {error}")
                };
            }
        },
        ControlAction::OpenShell => return ControlEffect::OpenShell,
        ControlAction::SetToolDetails(show) => {
            state.show_tool_details = show;
            state.status = if show {
                state.tr("tool details shown", "已展开工具详情")
            } else {
                state.tr("tool details hidden", "已收起工具详情")
            }
            .to_string();
        }
        ControlAction::SetReasoningDetails(show) => {
            state.show_reasoning_details = show;
            state.follow_tail = true;
            state.status = if show {
                state.tr("reasoning summaries shown", "已展开推理摘要")
            } else {
                state.tr("reasoning summaries hidden", "已收起推理摘要")
            }
            .to_string();
        }
        ControlAction::CycleTheme => {
            let theme = state.cycle_theme();
            state.status = if state.locale.is_chinese() {
                format!("主题 · {}", theme.as_str())
            } else {
                format!("theme · {}", theme.as_str())
            };
        }
        ControlAction::SetTheme(theme) => {
            state.set_theme(theme);
            state.status = if state.locale.is_chinese() {
                format!("主题 · {}", theme.as_str())
            } else {
                format!("theme · {}", theme.as_str())
            };
        }
        ControlAction::SetModel(model) => {
            match persist_tui_session_model(runtime, session.id(), &model).await {
                Ok(record) => {
                    state.model = effective_tui_session_model(runtime, &record);
                    state.status = if state.locale.is_chinese() {
                        format!("当前会话模型 · {}", state.model)
                    } else {
                        format!("Session model · {}", state.model)
                    };
                }
                Err(error) => {
                    state.status = if state.locale.is_chinese() {
                        format!("切换模型失败：{error}")
                    } else {
                        format!("Could not switch model: {error}")
                    };
                }
            }
        }
        ControlAction::SetReasoningEffort(effort) => {
            match persist_tui_session_reasoning_effort(runtime, session.id(), effort).await {
                Ok(_) => {
                    let value = effort.map(ReasoningEffort::as_str).unwrap_or("default");
                    state.status = if state.locale.is_chinese() {
                        format!("当前会话推理强度 · {value}")
                    } else {
                        format!("Session reasoning effort · {value}")
                    };
                }
                Err(error) => {
                    state.status = if state.locale.is_chinese() {
                        format!("设置推理强度失败：{error}")
                    } else {
                        format!("Could not set reasoning effort: {error}")
                    };
                }
            }
        }
        ControlAction::SetPermissionMode(permission_mode) => {
            match persist_tui_session_permission_mode(runtime, session.id(), permission_mode).await
            {
                Ok(record) => {
                    state.permission_mode = effective_tui_session_permission_mode(runtime, &record);
                    state.status = if state.locale.is_chinese() {
                        format!("当前会话权限 · {} · 已立即生效", permission_mode.as_str())
                    } else {
                        format!(
                            "Session permissions · {} · effective now",
                            permission_mode.as_str()
                        )
                    };
                }
                Err(error) => {
                    state.status = if state.locale.is_chinese() {
                        format!("切换权限预设失败：{error}")
                    } else {
                        format!("Could not switch permission preset: {error}")
                    };
                }
            }
        }
        ControlAction::CancelEvaluation => {
            state.status = match session
                .cancel_durable("Session evaluation cancelled from terminal UI")
                .await
            {
                Ok(cancelled) if cancelled > 0 => state
                    .tr("cancelling current evaluation", "正在取消当前求值")
                    .to_string(),
                Ok(_) => {
                    let live_busy = session
                        .inspect_context_view()
                        .await
                        .ok()
                        .is_some_and(|view| {
                            state.update_context(&view);
                            view.active_activations
                                .iter()
                                .any(|activation| activation.session_id == state.session_id)
                        });
                    if !live_busy {
                        state.auto_reviewing_approvals.clear();
                        if state.pending_approval.is_none() {
                            state.live_attempts.clear();
                            state.refresh_busy_from_live_attempts();
                        }
                    }
                    state
                        .tr("nothing to cancel", "没有可取消的求值")
                        .to_string()
                }
                Err(error) => {
                    if state.locale.is_chinese() {
                        format!("取消求值失败：{error}")
                    } else {
                        format!("Could not cancel evaluation: {error}")
                    }
                }
            };
        }
        ControlAction::ClearView => {
            state.entries.clear();
            state.scroll = 0;
            state.max_scroll = 0;
            state.follow_tail = true;
            if !state.busy {
                state.live_attempts.clear();
            }
            state.status = state
                .tr(
                    "local transcript cleared · durable history unchanged",
                    "已清空本地显示 · 持久历史未改变",
                )
                .to_string();
        }
        ControlAction::Quit => return ControlEffect::Quit,
    }
    ControlEffect::None
}

async fn switch_tui_session(
    runtime: &MorphzRuntime,
    session: &mut SessionHandle,
    state: &mut UiState,
    target_session_id: &str,
) -> Result<Option<Vec<RuntimeEvent>>, TuiError> {
    if target_session_id == session.id() {
        state.show_sessions = false;
        state.focus = UiFocus::Composer;
        return Ok(None);
    }

    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let record = sdk
        .get_session(&principal.principal_id, target_session_id)
        .await?;
    if record.status == SessionStatus::Archived {
        return Err(format!("Session '{}' is archived", record.id).into());
    }
    let target = runtime.session(record.id.clone());
    let history = target.events(None).await?;
    let context_view = target.inspect_context_view().await?;

    state
        .session_drafts
        .insert(session.id().to_string(), state.composer.text());
    let target_draft = state.session_drafts.remove(target_session_id);
    state.agent_id.clone_from(&record.agent_id);
    state.context_id.clone_from(&record.context_id);
    state.session_id.clone_from(&record.id);
    state.model = effective_tui_session_model(runtime, &record);
    state.permission_mode = effective_tui_session_permission_mode(runtime, &record);
    state.session_title = Some(record.title);
    state.entries.clear();
    state.live_attempts.clear();
    state.settled_attempt_ids.clear();
    state.settled_activation_ids.clear();
    state.retryable_attempt_ids.clear();
    state.objectives.clear();
    state.context_view = None;
    state.delegations.clear();
    state.selected_objective_id = None;
    state.selected_frame_id = None;
    state.composer.clear();
    if let Some(draft) = target_draft {
        state.composer.insert_str(&draft);
    }
    state.scroll = 0;
    state.max_scroll = 0;
    state.follow_tail = true;
    state.view_scroll = 0;
    state.approval_scroll = 0;
    state.close_nonapproval_overlays();
    state.pending_approval = None;
    state.auto_reviewing_approvals.clear();
    state.cancel_confirmation_armed = false;
    for event in &history {
        state.ingest_history(event);
    }
    let busy = context_view
        .active_activations
        .iter()
        .any(|activation| activation.session_id == record.id);
    state.update_context(&context_view);
    state.busy = busy;
    state.status = if busy {
        state.tr("running", "执行中")
    } else {
        state.tr("ready", "就绪")
    }
    .to_string();
    state.set_active_view(UiView::Conversation);
    sync_session_pending_approval(runtime, state).await;
    *session = target;
    Ok(Some(history))
}

async fn sync_session_pending_approval(runtime: &MorphzRuntime, state: &mut UiState) {
    let principal_id = MorphzSdk::new(runtime.clone())
        .default_principal()
        .principal_id;
    let authority = ApprovalDecisionAuthority {
        principal_id,
        session_id: state.session_id.clone(),
    };
    let query = ApprovalPageRequest {
        cursor: None,
        limit: Some(1),
    };
    if let Ok(page) = runtime
        .session_pending_approvals_page(&authority, &query)
        .await
    {
        if let Some(first) = page.approvals.first() {
            state.auto_reviewing_approvals.remove(&first.id);
            let same_approval = state
                .pending_approval
                .as_ref()
                .is_some_and(|pending| pending.id == first.id);
            let previous_escalated = state
                .pending_approval
                .as_ref()
                .filter(|pending| pending.id == first.id)
                .and_then(|pending| pending.escalated_note.clone());
            let mut approval = PendingApproval::from_session_view(first, state.locale);
            approval.escalated_note = previous_escalated;
            let is_escalated = approval.escalated_note.is_some();
            state.pending_approval = Some(approval);
            state.cancel_confirmation_armed = false;
            if !same_approval {
                state.approval_scroll = 0;
            }
            state.busy = true;
            state.status = if is_escalated {
                state.tr("human approval required", "需要人工审批")
            } else {
                state.tr("approval required", "等待审批")
            }
            .to_string();
        } else if let Some(existing) = state.pending_approval.as_ref() {
            // Confirm point status so an approval initiated by another principal
            // on this session is not prematurely dismissed.
            if matches!(
                runtime.get_pending_human_approval(&existing.id).await,
                Ok(None)
            ) {
                state.pending_approval = None;
                state.approval_scroll = 0;
                state.refresh_busy_from_live_attempts();
                if !state.busy {
                    state.status = state.tr("ready", "就绪").to_string();
                }
            }
        }
    }
}

static TUI_CLIENT_MESSAGE_SEQ: AtomicU64 = AtomicU64::new(1);

async fn submit_prompt(
    runtime: &MorphzRuntime,
    session: &SessionHandle,
    state: &mut UiState,
    prompt: String,
    pending_harness: &mut Option<crate::harness::ExactHarnessRef>,
    dispatch_mode: Option<MessageDispatchMode>,
) {
    let seq = TUI_CLIENT_MESSAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let message_id = format!(
        "tui_{}_{}",
        Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        seq
    );
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    match sdk
        .send_message(
            &principal,
            SendMessageCommand {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                session_id: session.id().to_string(),
                text: prompt.clone(),
                actor: "User".to_string(),
                client_message_id: Some(message_id.clone()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: pending_harness.clone(),
                dispatch_mode,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            },
        )
        .await
    {
        Ok(_) => {
            *pending_harness = None;
            state.begin_request_with_source(&prompt, Some(message_id));
            if let Some(mode) = dispatch_mode {
                state.status = match (state.locale.is_chinese(), mode) {
                    (true, MessageDispatchMode::Parallel) => "已排队 · 并发".to_string(),
                    (true, MessageDispatchMode::FollowUp) => "已排队 · 跟进".to_string(),
                    (true, MessageDispatchMode::Interrupt) => "已排队 · 打断".to_string(),
                    (false, MessageDispatchMode::Parallel) => "queued · parallel".to_string(),
                    (false, MessageDispatchMode::FollowUp) => "queued · follow-up".to_string(),
                    (false, MessageDispatchMode::Interrupt) => "queued · interrupt".to_string(),
                };
            }
        }
        Err(error) => {
            if state.composer.text().is_empty() {
                state.composer.insert_str(&prompt);
            }
            state.push(
                EntryKind::Error,
                if state.locale.is_chinese() {
                    format!("发送消息失败：{error}")
                } else {
                    format!("Could not send the message: {error}")
                },
            );
            state.refresh_busy_from_live_attempts();
            if !state.busy {
                state.status = state.tr("send failed", "发送失败").to_string();
            }
        }
    }
}

fn key_action(state: &mut UiState, key: KeyEvent) -> UiAction {
    let is_repeat = key.kind == KeyEventKind::Repeat;
    let has_overlay = state.pending_approval.is_some()
        || state.show_control
        || state.info_panel.is_some()
        || state.show_help
        || state.show_sessions
        || state.show_objectives;
    if !state.busy || has_overlay || key.code != KeyCode::Esc {
        state.cancel_confirmation_armed = false;
    }
    if !is_repeat
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('d') | KeyCode::Char('D'))
    {
        return UiAction::ExecuteControl(ControlAction::Quit);
    }
    if !is_repeat
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('c') | KeyCode::Char('C'))
    {
        return UiAction::ExecuteControl(if state.busy {
            ControlAction::CancelEvaluation
        } else {
            ControlAction::Quit
        });
    }
    if let Some(approval) = state.pending_approval.as_ref() {
        match key.code {
            KeyCode::Up => {
                state.approval_scroll = state.approval_scroll.saturating_sub(1);
                return UiAction::None;
            }
            KeyCode::Down => {
                state.approval_scroll = state.approval_scroll.saturating_add(1);
                return UiAction::None;
            }
            KeyCode::PageUp => {
                state.approval_scroll = state.approval_scroll.saturating_sub(6);
                return UiAction::None;
            }
            KeyCode::PageDown => {
                state.approval_scroll = state.approval_scroll.saturating_add(6);
                return UiAction::None;
            }
            KeyCode::Home => {
                state.approval_scroll = 0;
                return UiAction::None;
            }
            _ => {}
        }
        if is_repeat
            || key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
        {
            return UiAction::None;
        }
        return match key.code {
            KeyCode::Char('1') | KeyCode::Char('１') | KeyCode::Char('y') | KeyCode::Char('Y') => {
                UiAction::Approve(TuiApprovalChoice::Once)
            }
            KeyCode::Char('t') | KeyCode::Char('T')
                if approval.allows_scope(ApprovalScope::Thread) =>
            {
                UiAction::Approve(TuiApprovalChoice::Thread)
            }
            KeyCode::Char('o') | KeyCode::Char('O')
                if approval.allows_scope(ApprovalScope::Objective) =>
            {
                UiAction::Approve(TuiApprovalChoice::Objective)
            }
            KeyCode::Char('s') | KeyCode::Char('S')
                if approval.allows_scope(ApprovalScope::Session) =>
            {
                UiAction::Approve(TuiApprovalChoice::Session)
            }
            KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                UiAction::Approve(TuiApprovalChoice::Deny)
            }
            _ => UiAction::None,
        };
    }
    if state.show_control {
        return control_key_action(state, key);
    }
    if state.info_panel.is_some() {
        if !is_repeat && is_control_palette_key(key) {
            return UiAction::OpenControl;
        }
        match key.code {
            KeyCode::Esc if !is_repeat => state.info_panel = None,
            KeyCode::PageUp => state.info_scroll = state.info_scroll.saturating_sub(8),
            KeyCode::PageDown => state.info_scroll = state.info_scroll.saturating_add(8),
            KeyCode::Home => state.info_scroll = 0,
            _ => {}
        }
        return UiAction::None;
    }
    if !is_repeat && is_control_palette_key(key) {
        return UiAction::OpenControl;
    }
    if !is_repeat && is_theme_cycle_key(key, !state.keyboard_enhancement_enabled) {
        return UiAction::ExecuteControl(ControlAction::CycleTheme);
    }
    if !is_repeat && is_permission_cycle_key(key, !state.keyboard_enhancement_enabled) {
        let permission_mode = match state.permission_mode {
            PermissionMode::AutoReview => PermissionMode::RequestApproval,
            PermissionMode::RequestApproval => PermissionMode::FullAccess,
            PermissionMode::FullAccess | PermissionMode::Custom => PermissionMode::AutoReview,
        };
        return UiAction::ExecuteControl(ControlAction::SetPermissionMode(permission_mode));
    }
    if state.show_help {
        match key.code {
            code if !is_repeat && (code == KeyCode::Esc || is_shortcuts_key(key)) => {
                state.show_help = false;
                state.help_scroll = 0;
            }
            KeyCode::Up => state.help_scroll = state.help_scroll.saturating_sub(1),
            KeyCode::Down => state.help_scroll = state.help_scroll.saturating_add(1),
            KeyCode::PageUp => state.help_scroll = state.help_scroll.saturating_sub(8),
            KeyCode::PageDown => state.help_scroll = state.help_scroll.saturating_add(8),
            KeyCode::Home => state.help_scroll = 0,
            _ => {}
        }
        return UiAction::None;
    }
    if state.show_sessions {
        return match key.code {
            KeyCode::Esc if !is_repeat => {
                state.show_sessions = false;
                UiAction::None
            }
            KeyCode::Up => {
                state.move_session_selection(-1);
                UiAction::None
            }
            KeyCode::Down => {
                if state.session_selection + 1 >= state.sessions.len()
                    && state.session_next_cursor.is_some()
                {
                    UiAction::LoadMoreSessions(1)
                } else {
                    state.move_session_selection(1);
                    UiAction::None
                }
            }
            KeyCode::PageUp => {
                state.move_session_selection(-8);
                UiAction::None
            }
            KeyCode::PageDown => {
                if state.session_selection + 8 >= state.sessions.len()
                    && state.session_next_cursor.is_some()
                {
                    UiAction::LoadMoreSessions(8)
                } else {
                    state.move_session_selection(8);
                    UiAction::None
                }
            }
            KeyCode::Home => {
                state.session_selection = 0;
                UiAction::None
            }
            KeyCode::End => {
                state.session_selection = state.sessions.len().saturating_sub(1);
                UiAction::None
            }
            KeyCode::Enter if !is_repeat => state
                .selected_session_id()
                .map(|id| UiAction::SwitchSession(id.to_string()))
                .unwrap_or(UiAction::None),
            _ if !is_repeat && is_session_directory_key(key) => {
                state.show_sessions = false;
                UiAction::None
            }
            _ => UiAction::None,
        };
    }
    if state.show_objectives {
        match key.code {
            KeyCode::Esc if !is_repeat => {
                state.show_objectives = false;
                state.objective_scroll = 0;
            }
            KeyCode::Char('o') | KeyCode::Char('O')
                if !is_repeat && key.modifiers.contains(KeyModifiers::CONTROL) =>
            {
                state.show_objectives = false;
                state.objective_scroll = 0;
            }
            KeyCode::PageUp => state.objective_scroll = state.objective_scroll.saturating_sub(8),
            KeyCode::PageDown => state.objective_scroll = state.objective_scroll.saturating_add(8),
            KeyCode::Home => state.objective_scroll = 0,
            _ => {}
        }
        return UiAction::None;
    }
    if !is_repeat
        && is_shortcuts_key(key)
        && (state.focus == UiFocus::Content || state.composer.text().is_empty())
    {
        return UiAction::ExecuteControl(ControlAction::ShowHelp);
    }
    if !is_repeat && is_session_directory_key(key) {
        return UiAction::ExecuteControl(ControlAction::ShowSessions);
    }
    if is_repeat && key.code == KeyCode::Esc {
        return UiAction::None;
    }
    if !state.busy || (state.cancel_confirmation_armed && key.code != KeyCode::Esc) {
        state.cancel_confirmation_armed = false;
    }
    if state.busy && state.active_view == UiView::Conversation && key.code == KeyCode::Esc {
        if state.cancel_confirmation_armed {
            state.cancel_confirmation_armed = false;
            return UiAction::ExecuteControl(ControlAction::CancelEvaluation);
        }
        state.cancel_confirmation_armed = true;
        return UiAction::None;
    }
    if !is_repeat
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('r') | KeyCode::Char('R'))
    {
        return UiAction::ExecuteControl(ControlAction::SetReasoningDetails(
            !state.show_reasoning_details,
        ));
    }
    if !is_repeat
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('t') | KeyCode::Char('T'))
    {
        return UiAction::ExecuteControl(if state.active_view == UiView::Tasks {
            ControlAction::ShowConversation
        } else {
            ControlAction::ShowTasks
        });
    }
    if !is_repeat
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('k') | KeyCode::Char('K'))
    {
        return UiAction::ExecuteControl(if state.active_view == UiView::Mind {
            ControlAction::ShowConversation
        } else {
            ControlAction::ShowMind
        });
    }
    if !is_repeat && key.code == KeyCode::Tab && state.active_view != UiView::Conversation {
        state.toggle_secondary_focus();
        return UiAction::None;
    }
    if key.code == KeyCode::Esc && state.active_view != UiView::Conversation {
        if state.focus == UiFocus::Composer {
            state.focus = UiFocus::Content;
        } else {
            state.set_active_view(UiView::Conversation);
        }
        return UiAction::None;
    }
    if !is_repeat
        && key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char('o') | KeyCode::Char('O'))
    {
        return UiAction::ExecuteControl(ControlAction::ShowObjectives);
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Home {
        if state.active_view == UiView::Conversation {
            state.scroll_transcript_to_top();
        } else {
            state.view_scroll = 0;
        }
        return UiAction::None;
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::End {
        if state.active_view == UiView::Conversation {
            state.scroll_transcript_to_bottom();
        } else {
            state.view_scroll = u16::MAX;
        }
        return UiAction::None;
    }
    if state.active_view != UiView::Conversation && state.focus == UiFocus::Content {
        let single_or_narrow = match state.active_view {
            UiView::Tasks => {
                state.last_split_left_area.is_none()
                    || state
                        .objectives
                        .iter()
                        .filter(|objective| !objective.status.is_terminal())
                        .count()
                        <= 1
            }
            UiView::Mind => {
                state.last_split_left_area.is_none()
                    || state
                        .context_view
                        .as_ref()
                        .map(|view| view.state.frames.len())
                        .unwrap_or_default()
                        <= 1
            }
            UiView::Conversation => false,
        };
        match key.code {
            KeyCode::Up => match state.active_view {
                UiView::Tasks => state.move_objective_selection(-1),
                UiView::Mind => state.move_frame_selection(-1),
                UiView::Conversation => {}
            },
            KeyCode::Down => match state.active_view {
                UiView::Tasks => state.move_objective_selection(1),
                UiView::Mind => state.move_frame_selection(1),
                UiView::Conversation => {}
            },
            KeyCode::PageUp => {
                if single_or_narrow {
                    state.view_scroll = state.view_scroll.saturating_sub(8);
                } else {
                    match state.active_view {
                        UiView::Tasks => state.move_objective_selection(-8),
                        UiView::Mind => state.move_frame_selection(-8),
                        UiView::Conversation => {}
                    }
                }
            }
            KeyCode::PageDown => {
                if single_or_narrow {
                    state.view_scroll = state.view_scroll.saturating_add(8);
                } else {
                    match state.active_view {
                        UiView::Tasks => state.move_objective_selection(8),
                        UiView::Mind => state.move_frame_selection(8),
                        UiView::Conversation => {}
                    }
                }
            }
            KeyCode::Home => state.select_first_content_item(),
            KeyCode::End => state.select_last_content_item(),
            KeyCode::Char('d') | KeyCode::Char('D')
                if !is_repeat && state.active_view == UiView::Tasks =>
            {
                state.show_task_diagnostics = !state.show_task_diagnostics;
                state.view_scroll = 0;
            }
            KeyCode::Char(_)
                if !is_repeat
                    && !key.modifiers.intersects(
                        KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER,
                    ) =>
            {
                state.focus = UiFocus::Composer;
            }
            _ => {}
        }
        if state.focus == UiFocus::Content {
            return UiAction::None;
        }
    }
    match key.code {
        KeyCode::Esc if !is_repeat => state.composer.clear(),
        KeyCode::Enter if key.modifiers.contains(KeyModifiers::SHIFT) => {
            state.composer.insert('\n')
        }
        KeyCode::Enter if !is_repeat && key.modifiers.contains(KeyModifiers::ALT) => {
            return submit_composer(state, Some(MessageDispatchMode::Parallel));
        }
        KeyCode::Enter
            if !is_repeat
                && key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::SUPER) =>
        {
            return submit_composer(state, Some(MessageDispatchMode::FollowUp));
        }
        KeyCode::Enter if !is_repeat => {
            return submit_composer(state, None);
        }
        KeyCode::Char('j') | KeyCode::Char('J')
            if key.modifiers.contains(KeyModifiers::CONTROL) =>
        {
            state.composer.insert('\n')
        }
        KeyCode::Char(character)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) =>
        {
            state.composer.insert(character)
        }
        KeyCode::Backspace => state.composer.backspace(),
        KeyCode::Delete => state.composer.delete(),
        KeyCode::Up => state.composer.move_vertical(-1),
        KeyCode::Down => state.composer.move_vertical(1),
        KeyCode::Left => state.composer.move_left(),
        KeyCode::Right => state.composer.move_right(),
        KeyCode::Home => state.composer.move_home(),
        KeyCode::End => state.composer.move_end(),
        KeyCode::PageUp if state.active_view != UiView::Conversation => {
            state.view_scroll = state.view_scroll.saturating_sub(8)
        }
        KeyCode::PageDown if state.active_view != UiView::Conversation => {
            state.view_scroll = state.view_scroll.saturating_add(8)
        }
        KeyCode::PageUp => {
            state.scroll_transcript_up(8);
        }
        KeyCode::PageDown => state.scroll_transcript_down(8),
        _ => {}
    }
    UiAction::None
}

fn control_key_action(state: &mut UiState, key: KeyEvent) -> UiAction {
    let is_repeat = key.kind == KeyEventKind::Repeat;
    match key.code {
        KeyCode::Esc if !is_repeat => state.close_control(),
        _ if !is_repeat && is_control_palette_key(key) => state.close_control(),
        KeyCode::Up => {
            state.control_selection = state.control_selection.saturating_sub(1);
            state.control_feedback = None;
        }
        KeyCode::Down => {
            let len = state.filtered_control_items().len();
            state.control_selection = (state.control_selection + 1).min(len.saturating_sub(1));
            state.control_feedback = None;
        }
        KeyCode::PageUp => {
            state.control_selection = state.control_selection.saturating_sub(8);
            state.control_feedback = None;
        }
        KeyCode::PageDown => {
            let len = state.filtered_control_items().len();
            state.control_selection = (state.control_selection + 8).min(len.saturating_sub(1));
            state.control_feedback = None;
        }
        KeyCode::Home => state.control_selection = 0,
        KeyCode::End => {
            state.control_selection = state.filtered_control_items().len().saturating_sub(1)
        }
        KeyCode::Enter if !is_repeat => {
            let items = state.filtered_control_items();
            if let Some(item) = items.get(state.control_selection) {
                if item.enabled {
                    return UiAction::ExecuteControl(item.action.clone());
                }
                state.control_feedback = item.disabled_reason.clone();
            }
        }
        KeyCode::Backspace => {
            state.control_input.backspace();
            state.control_selection = 0;
            state.control_feedback = None;
        }
        KeyCode::Delete => {
            state.control_input.delete();
            state.control_selection = 0;
            state.control_feedback = None;
        }
        KeyCode::Left => state.control_input.move_left(),
        KeyCode::Right => state.control_input.move_right(),
        KeyCode::Char('u') | KeyCode::Char('U')
            if !is_repeat && key.modifiers.contains(KeyModifiers::CONTROL) =>
        {
            state.control_input.clear();
            state.control_selection = 0;
            state.control_feedback = None;
        }
        KeyCode::Char(character)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) =>
        {
            state.control_input.insert(character);
            state.control_selection = 0;
            state.control_feedback = None;
        }
        _ => {}
    }
    state.reconcile_control_selection();
    UiAction::None
}

fn submit_composer(state: &mut UiState, dispatch_mode: Option<MessageDispatchMode>) -> UiAction {
    let text = state.composer.take_trimmed();
    if text.is_empty() {
        return UiAction::None;
    }
    UiAction::Submit {
        text,
        dispatch_mode,
    }
}

fn move_selection(current: usize, len: usize, amount: isize) -> usize {
    if len == 0 {
        return 0;
    }
    match amount {
        isize::MIN => 0,
        isize::MAX => len - 1,
        amount if amount.is_negative() => current.saturating_sub(amount.unsigned_abs()),
        amount => current.saturating_add(amount as usize).min(len - 1),
    }
}

fn moved_selection_id(current: Option<&str>, ids: &[String], amount: isize) -> Option<String> {
    let current = current
        .and_then(|id| ids.iter().position(|candidate| candidate == id))
        .unwrap_or_default();
    ids.get(move_selection(current, ids.len(), amount)).cloned()
}

fn is_shortcuts_key(key: KeyEvent) -> bool {
    key.code == KeyCode::Char('?')
        && !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
}

fn is_theme_cycle_key(key: KeyEvent, allow_macos_fallback: bool) -> bool {
    if key.modifiers.contains(KeyModifiers::CONTROL) {
        return false;
    }
    if key.modifiers.contains(KeyModifiers::ALT)
        && matches!(key.code, KeyCode::Char('t') | KeyCode::Char('T'))
    {
        return true;
    }
    #[cfg(target_os = "macos")]
    if allow_macos_fallback && key.code == KeyCode::Char('†') {
        return true;
    }
    let _ = allow_macos_fallback;
    false
}

fn is_permission_cycle_key(key: KeyEvent, allow_macos_fallback: bool) -> bool {
    if key.modifiers.contains(KeyModifiers::CONTROL) {
        return false;
    }
    if key.code == KeyCode::BackTab
        || (key.code == KeyCode::Tab && key.modifiers.contains(KeyModifiers::SHIFT))
    {
        return true;
    }
    if key.modifiers.contains(KeyModifiers::ALT)
        && matches!(key.code, KeyCode::Char('s') | KeyCode::Char('S'))
    {
        return true;
    }
    #[cfg(target_os = "macos")]
    if allow_macos_fallback && key.code == KeyCode::Char('ß') {
        return true;
    }
    let _ = allow_macos_fallback;
    false
}

fn is_session_directory_key(key: KeyEvent) -> bool {
    key.modifiers.contains(KeyModifiers::CONTROL)
        && !key.modifiers.contains(KeyModifiers::ALT)
        && matches!(key.code, KeyCode::Char('g') | KeyCode::Char('G'))
}

fn is_control_palette_key(key: KeyEvent) -> bool {
    key.modifiers.contains(KeyModifiers::CONTROL)
        && !key.modifiers.contains(KeyModifiers::ALT)
        && matches!(key.code, KeyCode::Char('p') | KeyCode::Char('P'))
}

fn is_shell_escape_key(key: KeyEvent) -> bool {
    key.modifiers.contains(KeyModifiers::CONTROL)
        && !key.modifiers.contains(KeyModifiers::ALT)
        && matches!(key.code, KeyCode::Char(']') | KeyCode::Char('5'))
}

fn section_title(
    title: &'static str,
    count: usize,
    title_color: Color,
    count_color: Color,
) -> Line<'static> {
    Line::from(vec![
        Span::styled(
            title,
            Style::default()
                .fg(title_color)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(format!("  {count}"), Style::default().fg(count_color)),
    ])
}

fn push_more_hint(
    lines: &mut Vec<Line<'static>>,
    total: usize,
    shown: usize,
    color: Color,
    locale: Locale,
) {
    if total > shown {
        lines.push(Line::from(Span::styled(
            if locale.is_chinese() {
                format!("     … 另有 {} 项，按 D 查看详情", total - shown)
            } else {
                format!("     … {} more; press D for details", total - shown)
            },
            Style::default().fg(color),
        )));
    }
}

fn empty_state_line(message: impl Into<String>, color: Color) -> Line<'static> {
    Line::from(Span::styled(
        format!("  — {}", message.into()),
        Style::default().fg(color),
    ))
}

fn task_status_color(status: &str, theme: &Theme) -> Color {
    match status {
        "running" | "active" | "succeeded" | "completed" => theme.success,
        "queued" | "waiting_tool" | "waiting_external" | "starting" | "kill_requested"
        | "cancel_requested" => theme.warning,
        "failed" | "killed" | "cancelled" => theme.error,
        _ => theme.text_secondary,
    }
}

fn pressure_color(level: &str, theme: &Theme) -> Color {
    match level {
        "critical" | "hard" | "overflow" => theme.error,
        "warning" | "soft" => theme.warning,
        _ => theme.success,
    }
}

fn info_status_color(status: &str, theme: &Theme) -> Color {
    let lower = status.to_ascii_lowercase();
    if status.contains("运行")
        || status.contains("进行")
        || status.contains("完成")
        || matches!(
            lower.as_str(),
            "running" | "active" | "completed" | "succeeded"
        )
    {
        theme.success
    } else if status.contains("排队")
        || status.contains("等待")
        || status.contains("启动")
        || status.contains("暂停")
        || matches!(lower.as_str(), "queued" | "starting" | "waiting" | "paused")
    {
        theme.warning
    } else if status.contains("失败")
        || status.contains("终止")
        || status.contains("取消")
        || matches!(lower.as_str(), "failed" | "killed" | "cancelled")
    {
        theme.error
    } else {
        theme.brand
    }
}

fn render_scrollable_modal_content(
    frame: &mut Frame<'_>,
    inner: Rect,
    lines: Vec<Line<'static>>,
    requested_scroll: u16,
    theme: &Theme,
) -> u16 {
    let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false });
    let viewport = usize::from(inner.height).max(1);
    let needs_scrollbar = paragraph.line_count(inner.width) > viewport && inner.width > 4;
    let text_w = if needs_scrollbar {
        inner.width.saturating_sub(2).max(1)
    } else {
        inner.width.max(1)
    };
    let visual_lines = paragraph.line_count(text_w);
    let max_scroll = visual_lines.saturating_sub(viewport).min(u16::MAX as usize) as u16;
    let clamped_scroll = requested_scroll.min(max_scroll);
    frame.render_widget(
        paragraph
            .scroll((clamped_scroll, 0))
            .style(Style::default().fg(theme.text_primary)),
        Rect::new(inner.x, inner.y, text_w, inner.height),
    );
    if needs_scrollbar && max_scroll > 0 {
        render_slim_scrollbar(
            frame,
            Rect::new(inner.right().saturating_sub(1), inner.y, 1, inner.height),
            clamped_scroll,
            max_scroll,
            viewport,
            false,
            theme,
        );
    }
    clamped_scroll
}

fn render_slim_scrollbar(
    frame: &mut Frame<'_>,
    area: Rect,
    position: u16,
    max_scroll: u16,
    viewport: usize,
    follow_tail: bool,
    theme: &Theme,
) {
    if max_scroll == 0 || area.width == 0 || area.height == 0 {
        return;
    }
    let thumb_color = if follow_tail {
        theme.border_strong
    } else {
        theme.brand_soft
    };
    let scrollbar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
        .begin_symbol(None)
        .end_symbol(None)
        .track_symbol(Some("│"))
        .track_style(Style::default().fg(theme.border_subtle))
        .thumb_symbol("┃")
        .thumb_style(Style::default().fg(thumb_color));
    let mut scrollbar_state = ScrollbarState::new(usize::from(max_scroll).saturating_add(1))
        .viewport_content_length(viewport.max(1))
        .position(usize::from(position.min(max_scroll)));
    frame.render_stateful_widget(scrollbar, area, &mut scrollbar_state);
}

fn localized_trigger_kind(locale: Locale, trigger_kind: &str) -> String {
    let matched = match trigger_kind {
        "chat/tool_output" => Some(locale.text("Tool result continuation", "工具结果续接推理")),
        "chat/user_message" => Some(locale.text("User message turn", "用户消息处理")),
        "chat/steering" => Some(locale.text("Steering update", "实时引导处理")),
        "runtime/tool_calls_selected" => Some(locale.text("Tool call execution", "工具调用执行")),
        "runtime/approval_decision" => {
            Some(locale.text("Resuming after approval", "审批后恢复执行"))
        }
        other if other.starts_with("background") => {
            Some(locale.text("Background task output", "后台任务输出处理"))
        }
        other if other.starts_with("objective/") => {
            Some(locale.text("Objective progression", "目标状态推进"))
        }
        _ => None,
    };
    if let Some(label) = matched {
        label.to_string()
    } else {
        trigger_kind.replace(['_', '/'], " ")
    }
}

fn localized_runtime_status(locale: Locale, status: &str) -> String {
    if !locale.is_chinese() {
        return status.replace('_', " ").to_uppercase();
    }
    match status {
        "running" | "active" => "运行中",
        "queued" => "已排队",
        "waiting_tool" => "等待工具",
        "waiting_external" => "等待外部事件",
        "starting" => "正在启动",
        "kill_requested" | "cancel_requested" => "等待终止",
        "succeeded" | "completed" => "已完成",
        "failed" => "已失败",
        "killed" => "已终止",
        "cancelled" => "已取消",
        other => return other.replace('_', " "),
    }
    .to_string()
}

fn localized_objective_status(locale: Locale, status: ObjectiveStatus) -> &'static str {
    match (locale.is_chinese(), status) {
        (false, ObjectiveStatus::Active) => "ACTIVE",
        (false, ObjectiveStatus::Paused) => "PAUSED",
        (false, ObjectiveStatus::Blocked) => "BLOCKED",
        (false, ObjectiveStatus::Completed) => "COMPLETED",
        (false, ObjectiveStatus::Cancelled) => "CANCELLED",
        (false, ObjectiveStatus::Failed) => "FAILED",
        (true, ObjectiveStatus::Active) => "进行中",
        (true, ObjectiveStatus::Paused) => "已暂停",
        (true, ObjectiveStatus::Blocked) => "受阻",
        (true, ObjectiveStatus::Completed) => "已完成",
        (true, ObjectiveStatus::Cancelled) => "已取消",
        (true, ObjectiveStatus::Failed) => "已失败",
    }
}

fn localized_execution_job_status(locale: Locale, status: ExecutionJobStatus) -> &'static str {
    if !locale.is_chinese() {
        return status.as_str();
    }
    match status {
        ExecutionJobStatus::Queued => "已排队",
        ExecutionJobStatus::WaitingApproval => "等待审批",
        ExecutionJobStatus::Running => "运行中",
        ExecutionJobStatus::Succeeded => "已完成",
        ExecutionJobStatus::Failed => "已失败",
        ExecutionJobStatus::Cancelled => "已取消",
        ExecutionJobStatus::Lost => "已失联",
    }
}

fn format_user_input_request(
    payload: &serde_json::Map<String, Value>,
    locale: Locale,
) -> Option<String> {
    let questions = payload.get("questions").and_then(Value::as_array)?;
    if questions.is_empty() {
        return None;
    }
    let mut lines = vec![locale
        .text("Input requested:", "需要你的补充输入：")
        .to_string()];
    for (idx, question) in questions.iter().enumerate() {
        let q_text = question
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if q_text.is_empty() {
            continue;
        }
        lines.push(format!("{}. {q_text}", idx + 1));
        if let Some(options) = question.get("options").and_then(Value::as_array) {
            for opt in options {
                let label = opt
                    .get("label")
                    .and_then(Value::as_str)
                    .or_else(|| opt.get("id").and_then(Value::as_str))
                    .unwrap_or_default();
                if label.is_empty() {
                    continue;
                }
                if let Some(desc) = opt.get("description").and_then(Value::as_str) {
                    if !desc.trim().is_empty() {
                        lines.push(format!("   - {label}：{desc}"));
                        continue;
                    }
                }
                lines.push(format!("   - {label}"));
            }
        }
    }
    if lines.len() == 1 {
        return None;
    }
    lines.push(
        locale
            .text("Reply below to answer.", "请在下方直接输入回复。")
            .to_string(),
    );
    Some(lines.join("\n"))
}

fn format_io_state_error(
    payload: &serde_json::Map<String, Value>,
    locale: Locale,
) -> Option<String> {
    let msg = payload
        .get("io_delivery_error")
        .and_then(Value::as_object)
        .and_then(|err| err.get("message"))
        .and_then(Value::as_str)
        .or_else(|| payload.get("error").and_then(Value::as_str));
    if let Some(msg) = msg.filter(|s| !s.trim().is_empty()) {
        return Some(msg.to_string());
    }
    let failed = payload
        .get("terminal_kind")
        .and_then(Value::as_str)
        .is_some_and(|k| k == "failed" || k == "cancelled")
        || payload.contains_key("runtime_failure_kind");
    if failed {
        Some(
            locale
                .text(
                    "Session IO operation did not complete.",
                    "会话输出投递未完成。",
                )
                .to_string(),
        )
    } else {
        None
    }
}

fn parse_permission_mode_from_payload(
    payload: &serde_json::Map<String, Value>,
) -> Option<PermissionMode> {
    payload
        .get("effective_permission_mode")
        .or_else(|| payload.get("permission_mode"))
        .and_then(|value| serde_json::from_value::<PermissionMode>(value.clone()).ok())
}

fn localized_delegation_status(locale: Locale, status: &DelegationStatus) -> &'static str {
    if !locale.is_chinese() {
        return status.as_str();
    }
    match status {
        DelegationStatus::Queued => "已排队",
        DelegationStatus::Running => "运行中",
        DelegationStatus::Completed => "已完成",
        DelegationStatus::Failed => "已失败",
        DelegationStatus::Cancelled => "已取消",
    }
}

fn localized_pressure(locale: Locale, pressure: &str) -> String {
    if !locale.is_chinese() {
        return pressure.to_uppercase();
    }
    match pressure {
        "normal" | "healthy" => "正常",
        "warning" | "soft" => "预警",
        "critical" | "hard" => "紧张",
        "overflow" => "超限",
        "loading" => "加载中",
        other => return other.to_string(),
    }
    .to_string()
}

fn ordered_objectives<'a>(
    objectives: &'a [ObjectiveRecord],
    session_id: &str,
) -> Vec<&'a ObjectiveRecord> {
    let mut ordered = objectives.iter().collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        let left_current =
            left.coordinator_session_id == session_id || left.delivery_session_id == session_id;
        let right_current =
            right.coordinator_session_id == session_id || right.delivery_session_id == session_id;
        right_current
            .cmp(&left_current)
            .then_with(|| {
                objective_status_rank(left.status).cmp(&objective_status_rank(right.status))
            })
            .then_with(|| right.updated_at.cmp(&left.updated_at))
    });
    ordered
}

fn objective_status_rank(status: ObjectiveStatus) -> u8 {
    match status {
        ObjectiveStatus::Active => 0,
        ObjectiveStatus::Blocked => 1,
        ObjectiveStatus::Paused => 2,
        ObjectiveStatus::Completed => 3,
        ObjectiveStatus::Failed => 4,
        ObjectiveStatus::Cancelled => 5,
    }
}

fn objective_status_marker(status: ObjectiveStatus) -> &'static str {
    match status {
        ObjectiveStatus::Active => "●",
        ObjectiveStatus::Paused => "Ⅱ",
        ObjectiveStatus::Blocked => "◆",
        ObjectiveStatus::Completed => "✓",
        ObjectiveStatus::Cancelled => "○",
        ObjectiveStatus::Failed => "!",
    }
}

fn objective_status_color(status: ObjectiveStatus, theme: &Theme) -> Color {
    match status {
        ObjectiveStatus::Active => theme.success,
        ObjectiveStatus::Paused => theme.warning,
        ObjectiveStatus::Blocked => theme.warning,
        ObjectiveStatus::Completed => theme.success,
        ObjectiveStatus::Cancelled => theme.text_muted,
        ObjectiveStatus::Failed => theme.error,
    }
}

fn sexpr_reader_lines(source: &str, theme: &Theme) -> Vec<Line<'static>> {
    let Ok(expression) = crate::sexpr::parse(source) else {
        return source
            .lines()
            .map(|line| {
                Line::from(vec![
                    Span::styled("│ ", Style::default().fg(theme.focus)),
                    Span::styled(line.to_string(), Style::default().fg(theme.text_primary)),
                ])
            })
            .collect();
    };

    fn atom_text(atom: &str) -> String {
        SExpr::Atom(atom.to_string()).to_string()
    }

    fn push_expression(
        expression: &SExpr,
        depth: usize,
        theme: &Theme,
        lines: &mut Vec<Line<'static>>,
    ) {
        let indent = "  ".repeat(depth);
        match expression {
            SExpr::Atom(atom) => lines.push(Line::from(vec![
                Span::styled(indent, Style::default().fg(theme.border_subtle)),
                Span::styled(atom_text(atom), Style::default().fg(theme.text_primary)),
            ])),
            SExpr::List(items) if items.is_empty() => lines.push(Line::from(vec![
                Span::styled(indent, Style::default().fg(theme.border_subtle)),
                Span::styled("()", Style::default().fg(theme.text_secondary)),
            ])),
            SExpr::List(items)
                if items.iter().all(|item| matches!(item, SExpr::Atom(_)))
                    && items
                        .iter()
                        .map(ToString::to_string)
                        .map(|value| UnicodeWidthStr::width(value.as_str()) + 1)
                        .sum::<usize>()
                        + depth * 2
                        <= 72 =>
            {
                let mut spans = vec![
                    Span::styled(indent, Style::default().fg(theme.border_subtle)),
                    Span::styled("(", Style::default().fg(theme.text_secondary)),
                ];
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        spans.push(Span::raw(" "));
                    }
                    spans.push(Span::styled(
                        item.to_string(),
                        Style::default().fg(if index == 0 {
                            theme.focus
                        } else {
                            theme.text_primary
                        }),
                    ));
                }
                spans.push(Span::styled(")", Style::default().fg(theme.text_secondary)));
                lines.push(Line::from(spans));
            }
            SExpr::List(items) => {
                let mut first = vec![
                    Span::styled(indent.clone(), Style::default().fg(theme.border_subtle)),
                    Span::styled("(", Style::default().fg(theme.text_secondary)),
                ];
                let mut remaining = items.as_slice();
                if let Some(SExpr::Atom(operator)) = items.first() {
                    first.push(Span::styled(
                        atom_text(operator),
                        Style::default().fg(theme.focus),
                    ));
                    remaining = &items[1..];
                }
                lines.push(Line::from(first));
                for child in remaining {
                    push_expression(child, depth + 1, theme, lines);
                }
                lines.push(Line::from(vec![
                    Span::styled(indent, Style::default().fg(theme.border_subtle)),
                    Span::styled(")", Style::default().fg(theme.text_secondary)),
                ]));
            }
        }
    }

    let mut lines = Vec::new();
    push_expression(&expression, 0, theme, &mut lines);
    lines
}

fn compact_count(value: usize) -> String {
    if value >= 1_000_000 {
        let tenths = value / 100_000;
        if tenths.is_multiple_of(10) {
            format!("{}m", tenths / 10)
        } else {
            format!("{}.{}m", tenths / 10, tenths % 10)
        }
    } else if value >= 1_000 {
        format!("{}k", (value + 500) / 1_000)
    } else {
        value.to_string()
    }
}

fn content_horizontal_margin(width: u16) -> u16 {
    match width {
        0..=79 => 1,
        80..=119 => 2,
        120..=179 => 3,
        _ => 4,
    }
}

fn inset_rect(area: Rect, horizontal: u16, vertical: u16) -> Rect {
    let horizontal = horizontal.min(area.width / 2);
    let vertical = vertical.min(area.height / 2);
    Rect::new(
        area.x.saturating_add(horizontal),
        area.y.saturating_add(vertical),
        area.width.saturating_sub(horizontal.saturating_mul(2)),
        area.height.saturating_sub(vertical.saturating_mul(2)),
    )
}

fn format_objective_wait(wait: &ObjectiveWaitCondition, locale: Locale) -> String {
    match wait {
        ObjectiveWaitCondition::ToolTask { task_id } => {
            if locale.is_chinese() {
                format!("工具任务 {}", short_id(task_id))
            } else {
                format!("tool task {}", short_id(task_id))
            }
        }
        ObjectiveWaitCondition::Delegation { delegation_id } => {
            if locale.is_chinese() {
                format!("委派 {}", short_id(delegation_id))
            } else {
                format!("delegation {}", short_id(delegation_id))
            }
        }
        ObjectiveWaitCondition::Timer { deadline } => {
            if locale.is_chinese() {
                format!("定时器 {}", deadline.format("%m-%d %H:%M UTC"))
            } else {
                format!("timer {}", deadline.format("%m-%d %H:%M UTC"))
            }
        }
        ObjectiveWaitCondition::Permission { request_id } => {
            if locale.is_chinese() {
                format!("权限审批 {}", short_id(request_id))
            } else {
                format!("permission {}", short_id(request_id))
            }
        }
        ObjectiveWaitCondition::UserInput { session_id, .. } => {
            if locale.is_chinese() {
                format!("用户输入 {}", short_id(session_id))
            } else {
                format!("user input {}", short_id(session_id))
            }
        }
        ObjectiveWaitCondition::ExternalEvent {
            topic,
            correlation_id,
        } => {
            if locale.is_chinese() {
                format!("事件 {topic} / {}", short_id(correlation_id))
            } else {
                format!("event {topic} / {}", short_id(correlation_id))
            }
        }
        ObjectiveWaitCondition::ResourceAvailable { resource } => {
            if locale.is_chinese() {
                format!("资源 {resource}")
            } else {
                format!("resource {resource}")
            }
        }
        ObjectiveWaitCondition::ThreadGroup { group_id } => {
            if locale.is_chinese() {
                format!("线程组 {}", short_id(group_id))
            } else {
                format!("thread group {}", short_id(group_id))
            }
        }
    }
}

fn format_duration(seconds: u64) -> String {
    let hours = seconds / 3_600;
    let minutes = (seconds % 3_600) / 60;
    let seconds = seconds % 60;
    if hours > 0 {
        format!("{hours}h {minutes}m")
    } else if minutes > 0 {
        format!("{minutes}m {seconds}s")
    } else {
        format!("{seconds}s")
    }
}

fn format_duration_localized(seconds: u64, locale: Locale) -> String {
    if !locale.is_chinese() {
        return format_duration(seconds);
    }
    let hours = seconds / 3_600;
    let minutes = (seconds % 3_600) / 60;
    let seconds = seconds % 60;
    if hours > 0 {
        format!("{hours}小时{minutes}分")
    } else if minutes > 0 {
        format!("{minutes}分{seconds}秒")
    } else {
        format!("{seconds}秒")
    }
}

fn display_working_directory() -> String {
    let current = std::env::current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_string());
    let Some(home) = std::env::var_os("HOME") else {
        return current;
    };
    let home = home.to_string_lossy();
    current
        .strip_prefix(home.as_ref())
        .filter(|suffix| suffix.is_empty() || suffix.starts_with(std::path::MAIN_SEPARATOR))
        .map(|suffix| format!("~{suffix}"))
        .unwrap_or(current)
}

#[derive(Debug, Clone)]
struct ToolActivity {
    compact: String,
    detail: String,
}

#[derive(Debug, Clone)]
struct ToolSummary {
    title: String,
    target: String,
    meta: Vec<String>,
}

fn format_tool_activity(
    payload: &serde_json::Map<String, Value>,
    locale: Locale,
) -> Option<ToolActivity> {
    let calls = payload
        .get("calls")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let deduplicated = payload
        .get("deduplicated_count")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let rejected = payload
        .get("rejected_count")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if calls.is_empty() && deduplicated == 0 && rejected == 0 {
        return None;
    }
    let mut compact = Vec::new();
    let mut detail = Vec::new();
    for call in calls {
        let name = call
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let id = call
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("missing-call-id");
        let arguments = call
            .get("arguments")
            .and_then(Value::as_str)
            .unwrap_or("{}");
        let summary = summarize_tool_call(name, arguments, Some(id), locale);
        let mut lines = vec![if locale.is_chinese() {
            format!("调用 {}", summary.title)
        } else {
            format!("Using {}", summary.title)
        }];
        if !summary.target.is_empty() {
            lines.push(format!("   {}", summary.target));
        }
        if !summary.meta.is_empty() {
            lines.push(format!("   {}", summary.meta.join("  ·  ")));
        }
        compact.push(lines.join("\n"));
        let route = format_causal_route(payload, locale);
        detail.push(format!(
            "{} · {}{}\n{}",
            name,
            short_call_id(id),
            route,
            pretty_json(arguments)
        ));
    }
    if deduplicated > 0 {
        compact.push(if locale.is_chinese() {
            format!("↷ 跳过 {deduplicated} 次重复的上下文更新")
        } else {
            format!("↷ Skipped {deduplicated} duplicate context update(s)")
        });
    }
    if rejected > 0 {
        compact.push(if locale.is_chinese() {
            format!("! 拒绝 {rejected} 个不可用的工具调用")
        } else {
            format!("! Rejected {rejected} unavailable tool call(s)")
        });
    }
    if compact.is_empty() {
        return None;
    }
    Some(ToolActivity {
        compact: compact.join("\n\n"),
        detail: detail.join("\n\n"),
    })
}

fn format_tool_result(
    payload: &serde_json::Map<String, Value>,
    locale: Locale,
) -> Option<ToolActivity> {
    let name = payload.get("tool_name").and_then(Value::as_str)?;
    let status = payload
        .get("tool_status")
        .and_then(Value::as_str)
        .unwrap_or("success");
    let text = payload
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(text).ok();
    let failed = matches!(status, "error" | "timeout" | "rejected" | "failed")
        || parsed
            .as_ref()
            .and_then(|value| value.get("process_status"))
            .and_then(Value::as_str)
            == Some("failed");
    let mut facts = Vec::new();
    if let Some(value) = &parsed {
        if let Some(execution) = value.get("execution").and_then(Value::as_str) {
            facts.push(localized_tool_fact(execution, locale).to_string());
        }
        if let Some(exit_code) = value.get("exit_code").and_then(Value::as_i64) {
            facts.push(if locale.is_chinese() {
                format!("退出码 {exit_code}")
            } else {
                format!("exit {exit_code}")
            });
        }
        if let Some(task_status) = value.get("task_status").and_then(Value::as_str) {
            if failed || !matches!(task_status, "completed" | "succeeded" | "success") {
                facts.push(localized_tool_fact(task_status, locale).to_string());
            }
        }
        if let Some(output_empty) = value.get("output_empty").and_then(Value::as_bool) {
            if output_empty {
                facts.push(locale.text("no output", "没有输出").to_string());
            }
        }
    }
    if facts.is_empty() {
        facts.push(localized_tool_fact(status, locale).to_string());
    }
    let title = tool_title(name, locale);
    let compact = if failed && locale.is_chinese() {
        format!("{title}失败  ·  {}", facts.join("  ·  "))
    } else if failed {
        format!("Failed {title}  ·  {}", facts.join("  ·  "))
    } else if locale.is_chinese() {
        format!("已完成{title}  ·  {}", facts.join("  ·  "))
    } else {
        format!("Used {title}  ·  {}", facts.join("  ·  "))
    };
    let call_id = payload
        .get("tool_call_id")
        .and_then(Value::as_str)
        .map(short_call_id)
        .unwrap_or_else(|| locale.text("no call id", "无调用标识").to_string());
    let detail = format!(
        "{} · {} · {}{}\n{}",
        name,
        call_id,
        status,
        format_causal_route(payload, locale),
        truncate(text, 2_000)
    );
    Some(ToolActivity { compact, detail })
}

fn localized_tool_fact(value: &str, locale: Locale) -> &str {
    if !locale.is_chinese() {
        return value;
    }
    match value {
        "sandboxed" => "沙箱执行",
        "escalated" => "权限扩张执行",
        "background" => "后台执行",
        "direct" => "直接执行",
        "success" | "succeeded" | "completed" => "已完成",
        "running" => "执行中",
        "queued" => "排队中",
        "waiting" => "等待中",
        "failed" | "error" => "失败",
        "timeout" => "超时",
        "rejected" => "已拒绝",
        "killed" => "已终止",
        _ => value,
    }
}

fn format_causal_route(payload: &serde_json::Map<String, Value>, locale: Locale) -> String {
    let mut fields = Vec::new();
    for (english, chinese, key) in [
        ("execution", "执行", "activation_id"),
        ("root", "根轮次", "root_turn_id"),
        ("trigger", "触发", "trigger_event_id"),
        ("cause", "原因", "caused_by"),
    ] {
        if let Some(value) = payload.get(key).and_then(Value::as_str) {
            fields.push(format!(
                "{} {}",
                locale.text(english, chinese),
                short_id(value)
            ));
        }
    }
    if fields.is_empty() {
        String::new()
    } else {
        format!(" · {}", fields.join(" · "))
    }
}

fn event_user_source_id(event: &RuntimeEvent) -> String {
    event
        .payload
        .get("client_message_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(&event.id)
        .to_string()
}

fn exact_attempt_id(payload: &serde_json::Map<String, Value>) -> Option<&str> {
    payload
        .get("model_attempt_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            payload
                .get("attempt_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
}

fn is_internal_model_output(payload: &serde_json::Map<String, Value>) -> bool {
    payload
        .get("model_output_visibility")
        .and_then(Value::as_str)
        == Some("internal")
}

fn event_causal_id(payload: &serde_json::Map<String, Value>) -> Option<&str> {
    payload
        .get("activation_id")
        .and_then(Value::as_str)
        .or_else(|| payload.get("attempt_id").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
}

fn event_thread_kind(payload: &serde_json::Map<String, Value>) -> &str {
    payload
        .get("thread_kind")
        .and_then(Value::as_str)
        .unwrap_or("dialogue_turn")
}

fn summarize_tool_call(
    name: &str,
    arguments: &str,
    _call_id: Option<&str>,
    locale: Locale,
) -> ToolSummary {
    let value = serde_json::from_str::<Value>(arguments).unwrap_or(Value::Null);
    let string = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let mut target = match name {
        "read" | "write" | "edit" => string("path"),
        "exec" => string("command"),
        "search" => {
            let query = string("query");
            let path = string("path");
            if path.is_empty() {
                query
            } else {
                format!("{query}  {}  {path}", locale.text("in", "位于"))
            }
        }
        "list_files" => string("path"),
        "recall" => string("query"),
        "delegate" => string("task"),
        "check_task_after" | "wait_task" | "task_status" | "kill_task" => string("task_id"),
        "context_tx" => locale
            .text("Mind / Frame transaction", "认知事务")
            .to_string(),
        "send_message" => format!("{} · {}", string("session_id"), string("content")),
        "no_reply" => locale
            .text("No message to active Session", "不向当前会话发送消息")
            .to_string(),
        _ => first_scalar(&value),
    };
    target = truncate(&target.replace('\n', " "), 180);
    let mut meta = Vec::new();
    if name == "exec" {
        if let Some(cwd) = value.get("cwd").and_then(Value::as_str) {
            meta.push(format!("{} {cwd}", locale.text("cwd", "工作目录")));
        }
        if value
            .pointer("/requested_permissions/network")
            .and_then(Value::as_bool)
            == Some(true)
        {
            meta.push(locale.text("network", "网络").to_string());
        }
        if value.get("sandbox_permissions").and_then(Value::as_str) == Some("require_escalated") {
            meta.push(locale.text("approval required", "需要审批").to_string());
        }
        if let Some(wait_ms) = value.get("wait_ms").and_then(Value::as_u64) {
            meta.push(if locale.is_chinese() {
                format!("等待 {} 秒", wait_ms as f64 / 1_000.0)
            } else {
                format!("wait {}s", wait_ms as f64 / 1_000.0)
            });
        }
    }
    ToolSummary {
        title: tool_title(name, locale).to_string(),
        target,
        meta,
    }
}

fn tool_title(name: &str, locale: Locale) -> &'static str {
    let (english, chinese) = match name {
        "read" => ("Read file", "读取文件"),
        "write" => ("Write file", "写入文件"),
        "edit" => ("Edit file", "修改文件"),
        "exec" => ("Run command", "执行命令"),
        "search" => ("Search workspace", "搜索工作区"),
        "list_files" => ("Browse files", "浏览文件"),
        "recall" => ("Recall evidence", "召回证据"),
        "context_tx" => ("Update context", "维护认知"),
        "delegate" => ("Delegate work", "委派工作"),
        "list_tasks" => ("List background tasks", "列出后台任务"),
        "check_task_after" | "wait_task" => ("Schedule task checkpoint", "设置任务检查点"),
        "task_status" => ("Inspect background task", "检查后台任务"),
        "kill_task" => ("Stop background task", "终止后台任务"),
        "send_message" => ("Send Session message", "发送会话消息"),
        "no_reply" => ("Finish without message", "静默结束"),
        _ => ("Use tool", "调用工具"),
    };
    locale.text(english, chinese)
}

fn first_scalar(value: &Value) -> String {
    let Some(object) = value.as_object() else {
        return String::new();
    };
    object
        .values()
        .find_map(|value| match value {
            Value::String(value) => Some(value.clone()),
            Value::Number(value) => Some(value.to_string()),
            Value::Bool(value) => Some(value.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

fn short_call_id(id: &str) -> String {
    if id.chars().count() <= 24 {
        return id.to_string();
    }
    let suffix = id
        .chars()
        .rev()
        .take(10)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    format!("…{suffix}")
}

fn pretty_json(value: &str) -> String {
    serde_json::from_str::<Value>(value)
        .ok()
        .and_then(|value| serde_json::to_string_pretty(&value).ok())
        .unwrap_or_else(|| value.to_string())
}

fn truncate(value: &str, max_chars: usize) -> String {
    let mut output = value.chars().take(max_chars).collect::<String>();
    if value.chars().count() > max_chars {
        output.push('…');
    }
    output
}

fn wrap_display_lines(value: &str, max_width: usize) -> Vec<String> {
    let max_width = max_width.max(1);
    let mut lines = Vec::new();
    for source_line in value.lines() {
        if source_line.is_empty() {
            lines.push(String::new());
            continue;
        }
        let mut line = String::new();
        let mut width: usize = 0;
        for cluster in grapheme_clusters(source_line) {
            let cluster_width = display_width(cluster);
            if width > 0 && width.saturating_add(cluster_width) > max_width {
                lines.push(std::mem::take(&mut line));
                width = 0;
            }
            line.push_str(cluster);
            width = width.saturating_add(cluster_width);
        }
        lines.push(line);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

fn short_id(id: &str) -> String {
    if id.chars().count() <= 24 {
        id.to_string()
    } else {
        let suffix = id
            .chars()
            .rev()
            .take(12)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>();
        format!("…{suffix}")
    }
}

fn centered_content_rect(area: Rect, max_width: u16) -> Rect {
    let inner = inset_rect(area, content_horizontal_margin(area.width), 0);
    if inner.width <= max_width {
        return inner;
    }
    let offset = (inner.width - max_width) / 2;
    Rect::new(
        inner.x.saturating_add(offset),
        inner.y,
        max_width,
        inner.height,
    )
}

pub(super) fn modal_rect(
    area: Rect,
    max_width: u16,
    max_height: u16,
    percent_x: u16,
    percent_y: u16,
) -> Rect {
    let target_w = ((u32::from(area.width) * u32::from(percent_x)) / 100) as u16;
    let target_h = ((u32::from(area.height) * u32::from(percent_y)) / 100) as u16;
    let avail_w = area.width.saturating_sub(2).max(1);
    let avail_h = area.height.saturating_sub(2).max(1);
    let width = target_w.min(max_width).min(avail_w).max(1.min(area.width));
    let height = target_h
        .min(max_height)
        .min(avail_h)
        .max(1.min(area.height));
    let x = area.x.saturating_add(area.width.saturating_sub(width) / 2);
    let y = area
        .y
        .saturating_add(area.height.saturating_sub(height) / 2);
    Rect::new(x, y, width, height)
}

pub(crate) fn grapheme_clusters(value: &str) -> Vec<&str> {
    if value.is_empty() {
        return Vec::new();
    }
    let segmenter = GraphemeClusterSegmenter::new();
    let boundaries: Vec<usize> = segmenter.segment_str(value).collect();
    boundaries
        .windows(2)
        .map(|window| &value[window[0]..window[1]])
        .collect()
}

pub(crate) fn display_width(value: &str) -> usize {
    UnicodeWidthStr::width(value)
        + value
            .chars()
            .filter(|&c| matches!(c, '\u{FF9E}' | '\u{FF9F}'))
            .count()
}

pub(super) fn slice_display_window_with_offset(
    value: &str,
    skip_cols: usize,
    max_width: usize,
) -> (String, usize) {
    if max_width == 0 {
        return (String::new(), 0);
    }
    let total_width = display_width(value);
    let mut skipped = 0usize;
    let mut used = 0usize;
    let mut out = String::new();
    for cluster in grapheme_clusters(value) {
        let cluster_width = display_width(cluster);
        if skipped < skip_cols {
            let remaining_after = total_width.saturating_sub(skipped + cluster_width);
            if skipped + cluster_width > skip_cols
                && remaining_after == 0
                && cluster_width <= max_width
            {
                // Keep the trailing wide cluster visible in very narrow viewports (e.g. 2 cols).
                out.push_str(cluster);
                used += cluster_width;
                continue;
            }
            skipped += cluster_width;
            continue;
        }
        if used + cluster_width > max_width {
            break;
        }
        out.push_str(cluster);
        used += cluster_width;
    }
    (out, skipped)
}

pub(super) fn truncate_display_width(value: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    if display_width(value) <= max_width {
        return value.to_string();
    }
    if max_width == 1 {
        return "…".to_string();
    }
    let limit = max_width - 1;
    let mut out = String::new();
    let mut used = 0;
    for cluster in grapheme_clusters(value) {
        let cluster_width = display_width(cluster);
        if used + cluster_width > limit {
            break;
        }
        out.push_str(cluster);
        used += cluster_width;
    }
    out.push('…');
    out
}

pub(super) fn spans_display_width(spans: &[Span<'_>]) -> usize {
    spans
        .iter()
        .map(|span| display_width(span.content.as_ref()))
        .sum()
}

pub(super) fn pad_line_to_width(
    mut spans: Vec<Span<'static>>,
    target_width: usize,
    bg: Color,
) -> Line<'static> {
    if bg != Color::Reset {
        for span in &mut spans {
            if span.style.bg.is_none() {
                span.style = span.style.bg(bg);
            }
        }
        let current = spans_display_width(&spans);
        if current < target_width {
            spans.push(Span::styled(
                " ".repeat(target_width - current),
                Style::default().bg(bg),
            ));
        }
    }
    Line::from(spans)
}

pub(super) fn key_hint_spans(key: &str, label: &str, theme: &Theme) -> Vec<Span<'static>> {
    let key_style = Style::default()
        .fg(theme.text_primary)
        .bg(theme.keycap_bg)
        .add_modifier(Modifier::BOLD);
    if label.is_empty() {
        return vec![Span::styled(key.to_string(), key_style)];
    }
    vec![
        Span::styled(key.to_string(), key_style),
        Span::styled(format!(" {label}"), Style::default().fg(theme.text_muted)),
    ]
}

pub(super) fn join_key_hints(
    pairs: &[(&str, &str)],
    theme: &Theme,
    bg: Color,
    leading_space: bool,
    trailing_space: bool,
) -> Line<'static> {
    let mut spans = Vec::new();
    if leading_space {
        spans.push(Span::styled(" ", Style::default().bg(bg)));
    }
    for (index, (key, label)) in pairs.iter().enumerate() {
        if index > 0 {
            spans.push(Span::styled(
                "  ·  ",
                Style::default().fg(theme.border_strong).bg(bg),
            ));
        }
        spans.extend(key_hint_spans(key, label, theme));
    }
    if trailing_space {
        spans.push(Span::styled(" ", Style::default().bg(bg)));
    }
    Line::from(spans)
}

fn modal_block<'a>(
    title: impl Into<String>,
    badge: Option<String>,
    accent: Color,
    border_color: Color,
    bottom_hints: Line<'a>,
    theme: &Theme,
) -> Block<'a> {
    let mut title_spans = vec![
        Span::raw(" "),
        Span::styled(
            BRAND_MARK,
            Style::default().fg(accent).add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            format!(" {}", title.into()),
            Style::default()
                .fg(theme.text_primary)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    if let Some(badge) = badge {
        title_spans.push(Span::styled(
            format!("  {badge}"),
            Style::default().fg(theme.text_muted),
        ));
    }
    title_spans.push(Span::raw(" "));
    let mut block = Block::default()
        .title(Line::from(title_spans))
        .title_bottom(bottom_hints)
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .padding(ratatui::widgets::Padding::horizontal(1));
    if theme.uses_surfaces() {
        block = block.style(Style::default().bg(theme.surface_elevated));
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;
    use crate::llm::{Client, Message, Response, ToolDefinition};
    use crate::memory::{NewAgent, NewCognitiveContext, NewSession, SessionMountKind};
    use crate::test_sqlite::TempSqliteDb;
    use async_trait::async_trait;
    use ratatui::backend::TestBackend;
    use std::collections::BTreeSet;
    use std::sync::Arc;

    struct OfflineTuiClient;

    #[async_trait]
    impl Client for OfflineTuiClient {
        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
            Err("offline".into())
        }
    }

    fn test_state(composer: Composer) -> UiState {
        UiState {
            locale: Locale::English,
            agent_id: "agent-default".to_string(),
            context_id: "context-default".to_string(),
            session_id: "s".to_string(),
            session_title: Some("main".to_string()),
            model: "m".to_string(),
            permission_mode: PermissionMode::AutoReview,
            working_directory: "~/Codes/Morphz".to_string(),
            entries: Vec::new(),
            composer,
            live_attempts: BTreeMap::new(),
            settled_attempt_ids: RecentTuiEventIds::default(),
            settled_activation_ids: RecentTuiEventIds::default(),
            retryable_attempt_ids: RecentTuiEventIds::default(),
            status: "ready".to_string(),
            context_status: "normal".to_string(),
            objectives: Vec::new(),
            context_view: None,
            delegations: Vec::new(),
            sessions: Vec::new(),
            session_selection: 0,
            session_next_cursor: None,
            session_drafts: BTreeMap::new(),
            model_options: Vec::new(),
            tool_names: vec!["read".to_string(), "search".to_string()],
            active_view: UiView::Conversation,
            focus: UiFocus::Composer,
            selected_objective_id: None,
            selected_frame_id: None,
            view_scroll: 0,
            busy: false,
            follow_tail: true,
            scroll: 0,
            max_scroll: 0,
            last_transcript_width: 80,
            spinner: 0,
            pending_approval: None,
            approval_scroll: 0,
            auto_reviewing_approvals: BTreeMap::new(),
            show_help: false,
            help_scroll: 0,
            show_tool_details: false,
            show_reasoning_details: false,
            show_task_diagnostics: false,
            show_objectives: false,
            show_sessions: false,
            show_control: false,
            control_input: Composer::new(),
            control_selection: 0,
            control_feedback: None,
            info_panel: None,
            info_scroll: 0,
            objective_scroll: 0,
            last_split_left_area: None,
            keyboard_enhancement_enabled: false,
            cancel_confirmation_armed: false,
            appearance: TerminalAppearance::Dark,
            theme_kind: TuiTheme::Mono,
            theme: Theme::for_appearance(TuiTheme::Mono, TerminalAppearance::Dark),
        }
    }

    #[tokio::test]
    async fn tui_model_selection_is_persisted_per_session_and_restored_on_reentry() {
        let database = TempSqliteDb::new().unwrap();
        let mut config = AppConfig::default();
        config.llm.model = "model-a".to_string();
        config.llm.models = vec!["model-a".to_string(), "model-b".to_string()];
        let runtime = MorphzRuntime::builder(config, Arc::new(OfflineTuiClient))
            .database_path(database.path().to_str().unwrap())
            .provider_auth_registry(crate::provider::auth::AuthAdapterRegistry::default())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-tui-model".to_string(),
                title: "TUI model".to_string(),
                root_context_id: "context-tui-model".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-tui-model".to_string(),
                agent_id: "agent-tui-model".to_string(),
                title: "TUI model".to_string(),
            })
            .await
            .unwrap();
        let session_a = runtime
            .ensure_session(NewSession {
                id: "session-tui-model-a".to_string(),
                agent_id: "agent-tui-model".to_string(),
                context_id: "context-tui-model".to_string(),
                parent_session_id: None,
                title: "Session A".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let session_b = runtime
            .ensure_session(NewSession {
                id: "session-tui-model-b".to_string(),
                agent_id: "agent-tui-model".to_string(),
                context_id: "context-tui-model".to_string(),
                parent_session_id: None,
                title: "Session B".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();

        let mut state = UiState::new(&runtime, &session_a);
        execute_control_action(
            &runtime,
            &session_a,
            &mut state,
            ControlAction::SetModel("model-b".to_string()),
        )
        .await;
        execute_control_action(
            &runtime,
            &session_a,
            &mut state,
            ControlAction::SetReasoningEffort(Some(ReasoningEffort::High)),
        )
        .await;
        execute_control_action(
            &runtime,
            &session_a,
            &mut state,
            ControlAction::SetPermissionMode(PermissionMode::FullAccess),
        )
        .await;

        let persisted = session_a.record().await.unwrap().unwrap();
        assert_eq!(persisted.model_alias.as_deref(), Some("model-b"));
        assert_eq!(persisted.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(persisted.permission_mode, Some(PermissionMode::FullAccess));
        assert_eq!(persisted.sandbox_mode, None);
        assert_eq!(state.model, "model-b");
        assert_eq!(state.permission_mode, PermissionMode::FullAccess);
        assert_eq!(runtime.model(), "model-a");
        assert_eq!(session_b.record().await.unwrap().unwrap().model_alias, None);
        assert_eq!(
            session_b.record().await.unwrap().unwrap().sandbox_mode,
            None
        );
        assert_eq!(
            session_b.record().await.unwrap().unwrap().permission_mode,
            None
        );

        let mut reentered = UiState::new(&runtime, &session_a);
        reentered.model = effective_tui_session_model(&runtime, &persisted);
        reentered.permission_mode = effective_tui_session_permission_mode(&runtime, &persisted);
        assert_eq!(reentered.model, "model-b");
        assert_eq!(reentered.permission_mode, PermissionMode::FullAccess);
    }

    fn key_action(state: &mut UiState, key: KeyEvent) -> UiAction {
        let action = super::key_action(state, key);
        match &action {
            UiAction::OpenControl => state.open_control(),
            UiAction::ExecuteControl(action) => match action {
                ControlAction::ShowHelp => {
                    state.close_nonapproval_overlays();
                    state.show_help = true;
                }
                ControlAction::ShowConversation => state.set_active_view(UiView::Conversation),
                ControlAction::ShowTasks => state.set_active_view(UiView::Tasks),
                ControlAction::ShowMind => state.set_active_view(UiView::Mind),
                ControlAction::ShowSessions => {
                    state.close_nonapproval_overlays();
                    state.show_sessions = true;
                }
                ControlAction::ShowObjectives => {
                    state.close_nonapproval_overlays();
                    state.show_objectives = true;
                }
                ControlAction::SetToolDetails(show) => state.show_tool_details = *show,
                ControlAction::SetReasoningDetails(show) => state.show_reasoning_details = *show,
                ControlAction::CycleTheme => {
                    state.cycle_theme();
                }
                ControlAction::SetTheme(theme) => state.set_theme(*theme),
                ControlAction::ClearView => {
                    state.entries.clear();
                    state.live_attempts.clear();
                }
                ControlAction::ShowTools
                | ControlAction::ShowExecutionJobs
                | ControlAction::ShowDelegations
                | ControlAction::InspectContext
                | ControlAction::OpenShell
                | ControlAction::SetModel(_)
                | ControlAction::SetReasoningEffort(_)
                | ControlAction::SetPermissionMode(_)
                | ControlAction::CancelEvaluation
                | ControlAction::Quit => {}
            },
            UiAction::None
            | UiAction::Submit { .. }
            | UiAction::LoadMoreSessions(_)
            | UiAction::SwitchSession(_)
            | UiAction::Approve(_) => {}
        }
        action
    }

    fn stream_runtime_event(
        attempt_id: &str,
        activation_id: &str,
        thread_kind: &str,
        stream: ModelStreamEvent,
    ) -> RuntimeEvent {
        RuntimeEvent::new(
            format!("stream-{attempt_id}"),
            "Model-Provider".to_string(),
            "runtime_ephemeral".to_string(),
            "runtime/model_stream".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": attempt_id,
                "activation_id": activation_id,
                "thread_kind": thread_kind,
                "stream": stream,
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    }

    fn terminal_runtime_event(
        topic: &str,
        attempt_id: &str,
        activation_id: &str,
        text: &str,
    ) -> RuntimeEvent {
        RuntimeEvent::new(
            format!("terminal-{attempt_id}"),
            "Runtime".to_string(),
            "agent_call".to_string(),
            topic.to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": attempt_id,
                "activation_id": activation_id,
                "thread_kind": "dialogue_turn",
                "text": text,
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    }

    fn reasoning_summary_event(
        attempt_id: &str,
        activation_id: &str,
        thread_kind: &str,
        text: &str,
    ) -> RuntimeEvent {
        RuntimeEvent::new(
            format!("reasoning-{attempt_id}"),
            "Model-Provider".to_string(),
            "runtime_control".to_string(),
            "runtime/model_reasoning_summary".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": attempt_id,
                "activation_id": activation_id,
                "thread_kind": thread_kind,
                "text": text,
                "complete": true,
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    }

    fn transcript_text(state: &UiState) -> String {
        state
            .transcript_lines(120)
            .into_iter()
            .flat_map(|line| {
                line.spans
                    .into_iter()
                    .map(|span| span.content.into_owned())
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn footer_text(state: &UiState) -> String {
        let mut terminal = Terminal::new(TestBackend::new(120, 1)).unwrap();
        terminal
            .draw(|frame| {
                let area = frame.area();
                state.render_footer(frame, area);
            })
            .unwrap();
        terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>()
    }

    #[test]
    fn concurrent_stream_attempts_remain_isolated_and_close_by_causal_activation() {
        let mut state = test_state(Composer::new());
        for (attempt_id, activation_id, thread_kind, text) in [
            ("attempt-a", "work-a", "dialogue_turn", "alpha draft"),
            ("attempt-b", "work-b", "delivery", "beta draft"),
        ] {
            state.on_runtime_event(stream_runtime_event(
                attempt_id,
                activation_id,
                thread_kind,
                ModelStreamEvent::Started,
            ));
            state.on_runtime_event(stream_runtime_event(
                attempt_id,
                activation_id,
                thread_kind,
                ModelStreamEvent::TextDelta {
                    text: text.to_string(),
                },
            ));
        }

        assert_eq!(state.live_attempts["attempt-a"].text, "alpha draft");
        assert_eq!(state.live_attempts["attempt-b"].text, "beta draft");
        assert!(state.busy);
        let rendered = transcript_text(&state);
        assert!(rendered.contains("alpha draft"));
        assert!(rendered.contains("beta draft"));

        // A retry Attempt can have a different id from the durable Activation;
        // the terminal fact must close only the Activation's own stream.
        state.on_runtime_event(terminal_runtime_event(
            "chat/reply",
            "terminal-attempt-a",
            "work-a",
            "alpha final",
        ));
        assert!(!state.live_attempts.contains_key("attempt-a"));
        assert!(state.live_attempts.contains_key("attempt-b"));
        assert!(state.busy);
        assert!(transcript_text(&state).contains("beta draft"));

        state.on_runtime_event(terminal_runtime_event(
            "chat/no_reply",
            "attempt-b",
            "work-b",
            "",
        ));
        assert!(state.live_attempts.is_empty());
        assert!(!state.busy);
    }

    #[test]
    fn execution_stream_is_tracked_but_never_rendered_as_conversation_draft() {
        let mut state = test_state(Composer::new());
        state.on_runtime_event(stream_runtime_event(
            "attempt-work",
            "work-hidden",
            "execution",
            ModelStreamEvent::Started,
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-work",
            "work-hidden",
            "execution",
            ModelStreamEvent::TextDelta {
                text: "internal chain must stay out of chat".to_string(),
            },
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-work",
            "work-hidden",
            "execution",
            ModelStreamEvent::ToolCallStarted {
                index: 0,
                id: "call-1".to_string(),
                name: "read".to_string(),
            },
        ));

        assert!(state.live_attempts.contains_key("attempt-work"));
        let rendered = transcript_text(&state);
        assert!(!rendered.contains("internal chain must stay out of chat"));
        assert!(!rendered.contains("Read file"));

        state.on_runtime_event(terminal_runtime_event(
            "runtime/thread_result",
            "attempt-work",
            "work-hidden",
            "internal result",
        ));
        assert!(state.live_attempts.is_empty());
        assert!(!state.busy);
    }

    #[test]
    fn provider_reasoning_summary_survives_completion_and_history_reload() {
        let mut state = test_state(Composer::new());
        state.on_runtime_event(stream_runtime_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        let first_frame = transcript_text(&state);
        assert!(first_frame.contains(COGNITIVE_SPINNER_FRAMES[0]));
        assert!(first_frame.contains("Thinking…"));
        state.spinner = 6;
        let next_frame = transcript_text(&state);
        assert!(next_frame.contains(COGNITIVE_SPINNER_FRAMES[3]));
        assert!(next_frame.contains("Thinking…"));
        state.on_runtime_event(stream_runtime_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            ModelStreamEvent::ReasoningSummaryDelta {
                text: "Checking the event contract before editing.".to_string(),
            },
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-hidden",
            "work-hidden",
            "execution",
            ModelStreamEvent::Started,
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-hidden",
            "work-hidden",
            "execution",
            ModelStreamEvent::ReasoningSummaryDelta {
                text: "private execution summary".to_string(),
            },
        ));

        let rendered = transcript_text(&state);
        assert!(rendered.contains("Checking the event contract before editing."));
        assert!(!rendered.contains("private execution summary"));

        state.on_runtime_event(terminal_runtime_event(
            "chat/reply",
            "attempt-chat",
            "work-chat",
            "Done",
        ));
        let rendered = transcript_text(&state);
        assert!(rendered.contains("Checking the event contract before editing."));
        assert!(rendered.contains("Done"));
        assert!(state.live_attempts.contains_key("attempt-hidden"));
        assert!(!state.live_attempts.contains_key("attempt-chat"));

        state.on_runtime_event(reasoning_summary_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            "Checking the event contract before editing.",
        ));
        state.on_runtime_event(reasoning_summary_event(
            "attempt-hidden",
            "work-hidden",
            "execution",
            "private execution summary",
        ));
        assert_eq!(
            state
                .entries
                .iter()
                .filter(|entry| entry.kind == EntryKind::Reasoning)
                .count(),
            1
        );
        assert!(!transcript_text(&state).contains("private execution summary"));

        let mut restored = test_state(Composer::new());
        restored.ingest_history(&reasoning_summary_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            "Checking the event contract before editing.",
        ));
        restored.ingest_history(&terminal_runtime_event(
            "chat/reply",
            "attempt-chat",
            "work-chat",
            "Done",
        ));
        let restored_text = transcript_text(&restored);
        assert!(restored_text.contains("Checking the event contract before editing."));
        assert!(restored_text.contains("Done"));
    }

    #[test]
    fn reasoning_summary_collapses_to_two_lines_and_ctrl_r_expands_it() {
        let mut state = test_state(Composer::new());
        state.ingest_history(&reasoning_summary_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            "first line\nsecond line\nthird line\nfourth line",
        ));

        let collapsed = transcript_text(&state);
        assert!(collapsed.contains("first line"));
        assert!(collapsed.contains("second line"));
        assert!(!collapsed.contains("third line"));
        assert!(collapsed.contains("2 more lines · Ctrl+R to expand"));

        let ctrl_r = KeyEvent::new(KeyCode::Char('r'), KeyModifiers::CONTROL);
        assert!(matches!(
            key_action(&mut state, ctrl_r),
            UiAction::ExecuteControl(ControlAction::SetReasoningDetails(true))
        ));
        assert!(state.show_reasoning_details);
        let expanded = transcript_text(&state);
        assert!(expanded.contains("third line"));
        assert!(expanded.contains("fourth line"));
        assert!(!expanded.contains("more lines · Ctrl+R to expand"));

        assert!(matches!(
            key_action(&mut state, ctrl_r),
            UiAction::ExecuteControl(ControlAction::SetReasoningDetails(false))
        ));
        assert!(!state.show_reasoning_details);
    }

    #[test]
    fn assistant_markdown_is_styled_in_durable_and_streaming_responses() {
        let mut state = test_state(Composer::new());
        state.push(
            EntryKind::Assistant,
            "# Result\n\n**bold** and `code`\n\n- one\n- two",
        );
        let lines = state.transcript_lines(100);
        let rendered = lines
            .iter()
            .flat_map(|line| line.spans.iter().map(|span| span.content.as_ref()))
            .collect::<String>();
        assert!(rendered.contains("Result"));
        assert!(rendered.contains("bold and code"));
        assert!(rendered.contains("• one"));
        assert!(!rendered.contains("**"));
        assert!(!rendered.contains("`code`"));
        let bold = lines
            .iter()
            .flat_map(|line| &line.spans)
            .find(|span| span.content == "bold")
            .expect("bold response span");
        assert!(bold.style.add_modifier.contains(Modifier::BOLD));

        let mut streaming = test_state(Composer::new());
        streaming.on_runtime_event(stream_runtime_event(
            "attempt-markdown",
            "work-markdown",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        streaming.on_runtime_event(stream_runtime_event(
            "attempt-markdown",
            "work-markdown",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "**live bold**".to_string(),
            },
        ));
        let lines = streaming.transcript_lines(100);
        let live_bold = lines
            .iter()
            .flat_map(|line| &line.spans)
            .find(|span| span.content == "live bold")
            .expect("streaming bold span");
        assert!(live_bold.style.add_modifier.contains(Modifier::BOLD));
    }

    #[test]
    fn footer_is_the_single_persistent_home_for_runtime_status() {
        let mut state = test_state(Composer::new());
        assert!(footer_text(&state).contains("ready"));

        state.on_runtime_event(stream_runtime_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));

        assert!(transcript_text(&state).contains(COGNITIVE_SPINNER_FRAMES[0]));
        assert!(transcript_text(&state).contains("Thinking…"));
        let conversation_footer = footer_text(&state);
        assert!(!conversation_footer.contains(COGNITIVE_SPINNER_FRAMES[0]));
        assert!(!conversation_footer.contains("thinking"));
        assert!(conversation_footer.contains("m"));

        state.follow_tail = false;
        state.max_scroll = 5;
        let scrolled_footer = footer_text(&state);
        assert!(scrolled_footer.contains(COGNITIVE_SPINNER_FRAMES[0]));
        assert!(scrolled_footer.contains("thinking"));

        state.follow_tail = true;
        state.set_active_view(UiView::Tasks);
        let task_footer = footer_text(&state);
        assert!(task_footer.contains(COGNITIVE_SPINNER_FRAMES[0]));
        assert!(task_footer.contains("thinking"));

        state.set_active_view(UiView::Mind);
        let mind_footer = footer_text(&state);
        assert!(mind_footer.contains(COGNITIVE_SPINNER_FRAMES[0]));
        assert!(mind_footer.contains("thinking"));
    }

    #[test]
    fn failed_stream_discards_partial_draft_and_closes_single_stream_busy_state() {
        let mut state = test_state(Composer::new());
        state.on_runtime_event(stream_runtime_event(
            "attempt-failed",
            "work-failed",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-failed",
            "work-failed",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "half of a sentence".to_string(),
            },
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-failed",
            "work-failed",
            "dialogue_turn",
            ModelStreamEvent::Failed {
                message: "provider disconnected".to_string(),
            },
        ));

        assert!(state.live_attempts.is_empty());
        assert!(!state.busy);
        assert_eq!(state.status, "model error");
        let rendered = transcript_text(&state);
        assert!(!rendered.contains("half of a sentence"));
        assert!(rendered.contains("provider disconnected"));
    }

    #[test]
    fn durable_progress_replaces_its_exact_draft_without_duplicate_text() {
        let mut state = test_state(Composer::new());
        state.on_runtime_event(stream_runtime_event(
            "attempt-progress",
            "work-progress",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        state.on_runtime_event(stream_runtime_event(
            "attempt-progress",
            "work-progress",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "checkpoint reached".to_string(),
            },
        ));
        state.on_runtime_event(terminal_runtime_event(
            "chat/progress",
            "attempt-progress",
            "work-progress",
            "checkpoint reached",
        ));

        assert!(state.live_attempts.is_empty());
        assert_eq!(
            transcript_text(&state)
                .matches("checkpoint reached")
                .count(),
            1
        );
    }

    #[test]
    fn protocol_correction_clears_old_attempt_without_erasing_new_retry() {
        let mut state = test_state(Composer::new());
        for attempt_id in ["attempt-base", "attempt-base_response_retry_1"] {
            state.on_runtime_event(stream_runtime_event(
                attempt_id,
                "shared-work",
                "dialogue_turn",
                ModelStreamEvent::Started,
            ));
            state.on_runtime_event(stream_runtime_event(
                attempt_id,
                "shared-work",
                "dialogue_turn",
                ModelStreamEvent::TextDelta {
                    text: format!("draft from {attempt_id}"),
                },
            ));
        }

        state.on_runtime_event(terminal_runtime_event(
            "runtime/response_protocol_error",
            "attempt-base",
            "shared-work",
            "",
        ));

        assert!(!state.live_attempts.contains_key("attempt-base"));
        assert!(state
            .live_attempts
            .contains_key("attempt-base_response_retry_1"));
        assert!(state.busy);
        let rendered = transcript_text(&state);
        assert!(!rendered.contains("draft from attempt-base\n"));
        assert!(rendered.contains("draft from attempt-base_response_retry_1"));
    }

    fn test_objective() -> ObjectiveRecord {
        let now = Utc::now();
        ObjectiveRecord {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-1".to_string(),
            agent_id: "agent-default".to_string(),
            context_id: "context-default".to_string(),
            coordinator_session_id: "s".to_string(),
            delivery_session_id: "s".to_string(),
            parent_objective_id: None,
            source_event_id: "event-1".to_string(),
            initiating_principal_id: None,
            stated_objective: "Win TankWar and keep improving strategy".to_string(),
            revision: 3,
            generation: 1,
            status: ObjectiveStatus::Active,
            status_reason: Some("等待后台比赛结束后继续分析".to_string()),
            wait_condition: Some(ObjectiveWaitCondition::ToolTask {
                task_id: "task-123".to_string(),
            }),
            completion_intent: None,
            active_evaluation_id: None,
            evaluation_lease_expires_at: None,
            continuation_sequence: 2,
            token_budget: Some(256_000),
            tokens_used: 32_000,
            time_used_seconds: 125,
            created_at: now,
            updated_at: now,
        }
    }

    fn test_session(id: &str, title: &str, activity_offset_seconds: i64) -> SessionRecord {
        let now = Utc::now();
        SessionRecord {
            id: id.to_string(),
            agent_id: "agent-default".to_string(),
            context_id: "context-default".to_string(),
            parent_session_id: None,
            title: title.to_string(),
            status: SessionStatus::Active,
            model_alias: None,
            reasoning_effort: None,
            permission_mode: None,
            sandbox_mode: None,
            default_target_id: None,
            context_sharing: crate::memory::SessionContextSharing::Shared,
            created_at: now,
            updated_at: now,
            last_activity_at: now + chrono::Duration::seconds(activity_offset_seconds),
            attention_state: crate::memory::SessionAttentionState::default(),
            attention_revision: 0,
            attention_reason: None,
            attention_changed_at: None,
            attention_event_id: None,
        }
    }

    #[test]
    fn composer_edits_unicode_by_character_not_byte() {
        let mut composer = Composer::new();
        composer.insert_str("你好");
        composer.cursor = 1;
        composer.insert('，');
        composer.backspace();
        assert_eq!(composer.text(), "你好");
        composer.cursor = composer.chars.len();
        assert_eq!(composer.row_col(), (0, 4));
    }

    #[test]
    fn compact_count_keeps_context_chrome_readable() {
        assert_eq!(compact_count(999), "999");
        assert_eq!(compact_count(1_000), "1k");
        assert_eq!(compact_count(202_473), "202k");
        assert_eq!(compact_count(1_000_000), "1m");
        assert_eq!(compact_count(1_250_000), "1.2m");
    }

    #[test]
    fn conversation_has_no_fixed_header_and_keeps_location_in_the_footer() {
        let mut state = test_state(Composer::new());
        state.push(EntryKind::User, "hello");
        let width = 160usize;
        let height = 16usize;
        let mut terminal = Terminal::new(TestBackend::new(width as u16, height as u16)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();

        let buffer = terminal.backend().buffer();
        let top = buffer.content()[..width * 3]
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        let footer = buffer.content()[width * (height - 1)..]
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(!top.contains("CONTEXT"));
        assert!(!top.contains("SESSION"));
        assert!(footer.contains("ready"));
        assert!(footer.contains("context-default"));
        assert!(footer.contains("main"));
    }

    #[test]
    fn enter_submits_and_shift_enter_inserts_newline() {
        let mut composer = Composer::new();
        composer.insert_str("hello");
        let mut state = test_state(composer);
        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
            UiAction::Submit {
                text,
                dispatch_mode: None,
            } if text == "hello"
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT)
            ),
            UiAction::None
        ));
        assert_eq!(state.composer.text(), "\n");

        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('j'), KeyModifiers::CONTROL)
            ),
            UiAction::None
        ));
        assert_eq!(state.composer.text(), "\n\n");
    }

    #[test]
    fn modified_enter_exposes_parallel_and_follow_up_dispatch_modes() {
        let mut parallel = test_state(Composer::new());
        parallel.composer.insert_str("parallel work");
        assert!(matches!(
            key_action(
                &mut parallel,
                KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT)
            ),
            UiAction::Submit {
                text,
                dispatch_mode: Some(MessageDispatchMode::Parallel),
            } if text == "parallel work"
        ));

        let mut follow_up = test_state(Composer::new());
        follow_up.composer.insert_str("after that");
        assert!(matches!(
            key_action(
                &mut follow_up,
                KeyEvent::new(KeyCode::Enter, KeyModifiers::CONTROL)
            ),
            UiAction::Submit {
                text,
                dispatch_mode: Some(MessageDispatchMode::FollowUp),
            } if text == "after that"
        ));
    }

    #[test]
    fn composer_never_interprets_slash_prefixed_text_as_local_control() {
        for text in ["/quit", "/tools", "/theme iris", "/sessions"] {
            let mut state = test_state(Composer::new());
            state.composer.insert_str(text);
            assert!(matches!(
                super::key_action(
                    &mut state,
                    KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)
                ),
                UiAction::Submit {
                    text: submitted,
                    dispatch_mode: None,
                } if submitted == text
            ));
        }
    }

    #[test]
    fn ctrl_p_opens_control_without_destroying_the_composer_draft() {
        let mut state = test_state(Composer::new());
        state.composer.insert_str("unfinished thought");
        let ctrl_p = KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL);

        assert!(matches!(
            key_action(&mut state, ctrl_p),
            UiAction::OpenControl
        ));
        assert!(state.show_control);
        assert_eq!(state.composer.text(), "unfinished thought");
        assert!(state.control_input.text().is_empty());

        assert!(matches!(key_action(&mut state, ctrl_p), UiAction::None));
        assert!(!state.show_control);
        assert_eq!(state.composer.text(), "unfinished thought");
    }

    #[test]
    fn reasoning_control_requires_explicit_xhigh_capability() {
        let mut state = test_state(Composer::new());
        let xhigh = |items: Vec<ControlItem>| {
            items
                .into_iter()
                .find(|item| {
                    item.action == ControlAction::SetReasoningEffort(Some(ReasoningEffort::XHigh))
                })
                .unwrap()
        };
        assert!(!xhigh(state.control_items()).enabled);
        state.model_options = vec![InferenceModelOption {
            id: state.model.clone(),
            label: "TEST declared model".into(),
            physical_models: vec![],
            aliases: vec![],
            supported_reasoning_efforts: Some(vec!["high".into(), "xhigh".into()]),
            source: "configured".into(),
        }];
        assert!(xhigh(state.control_items()).enabled);
        state.model_options[0].supported_reasoning_efforts = Some(vec!["high".into()]);
        assert!(!xhigh(state.control_items()).enabled);
    }

    #[test]
    fn control_searches_localized_labels_and_stable_command_keys() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.open_control();
        state.control_input.insert_str("工具");
        let localized = state.filtered_control_items();
        assert!(localized
            .iter()
            .any(|item| item.action == ControlAction::ShowTools));

        state.control_input.clear();
        state.control_input.insert_str("reasoning effort high");
        let stable = state.filtered_control_items();
        assert!(stable.iter().any(|item| {
            item.action == ControlAction::SetReasoningEffort(Some(ReasoningEffort::High))
        }));
    }

    #[test]
    fn unavailable_control_action_is_visible_but_cannot_execute() {
        let mut state = test_state(Composer::new());
        state.open_control();
        state.control_input.insert_str("runtime cancel");
        let items = state.filtered_control_items();
        assert!(!items.is_empty());
        assert_eq!(items[0].action, ControlAction::CancelEvaluation);
        assert!(!items[0].enabled);

        assert!(matches!(
            super::key_action(
                &mut state,
                KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)
            ),
            UiAction::None
        ));
        assert!(state
            .control_feedback
            .as_deref()
            .is_some_and(|message| { message.contains("no active evaluation") }));
    }

    #[test]
    fn control_commands_are_unique_and_shell_has_a_distinct_escape_key() {
        let state = test_state(Composer::new());
        let items = state.control_items();
        let commands = items
            .iter()
            .map(|item| item.command.as_str())
            .collect::<BTreeSet<_>>();
        assert_eq!(commands.len(), items.len());

        let ctrl_p = KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL);
        let ctrl_bracket = KeyEvent::new(KeyCode::Char(']'), KeyModifiers::CONTROL);
        assert!(is_control_palette_key(ctrl_p));
        assert!(!is_shell_escape_key(ctrl_p));
        assert!(is_shell_escape_key(ctrl_bracket));
    }

    #[test]
    fn control_and_help_render_the_separate_control_plane_contract() {
        let mut state = test_state(Composer::new());
        state.open_control();
        let mut terminal = Terminal::new(TestBackend::new(120, 30)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let control = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(control.contains("Control"));
        assert!(control.contains("List available tools"));
        assert!(control.contains("tool list"));
        assert!(control.contains("Composer draft is preserved"));
        assert!(!control.contains("/tools"));

        state.close_control();
        state.show_help = true;
        terminal.draw(|frame| state.render(frame)).unwrap();
        let help = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(help.contains("Ctrl+P Control"));
        assert!(help.contains("Ctrl+] returns to Morphz"));
        assert!(!help.contains("/sessions"));
    }

    #[test]
    fn secondary_views_have_real_content_focus_and_stable_objective_selection() {
        let mut first = test_objective();
        first.id = "objective-first".to_string();
        first.stated_objective = "First objective".to_string();
        let mut second = test_objective();
        second.id = "objective-second".to_string();
        second.stated_objective = "Second objective".to_string();
        let mut state = test_state(Composer::new());
        state.objectives = vec![first, second];
        state.reconcile_content_selections();
        state.set_active_view(UiView::Tasks);

        assert_eq!(state.focus, UiFocus::Content);
        assert_eq!(
            state.selected_objective_id.as_deref(),
            Some("objective-first")
        );
        key_action(&mut state, KeyEvent::new(KeyCode::Down, KeyModifiers::NONE));
        assert_eq!(
            state.selected_objective_id.as_deref(),
            Some("objective-second")
        );

        state.objectives.reverse();
        state.reconcile_content_selections();
        assert_eq!(
            state.selected_objective_id.as_deref(),
            Some("objective-second")
        );

        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE),
        );
        assert_eq!(state.focus, UiFocus::Composer);
        assert_eq!(state.composer.text(), "x");
    }

    #[test]
    fn selection_by_stable_id_supports_mind_frame_navigation() {
        let ids = vec![
            "frame-alpha".to_string(),
            "frame-beta".to_string(),
            "frame-gamma".to_string(),
        ];
        assert_eq!(
            moved_selection_id(Some("frame-alpha"), &ids, 1).as_deref(),
            Some("frame-beta")
        );
        assert_eq!(
            moved_selection_id(Some("frame-beta"), &ids, isize::MAX).as_deref(),
            Some("frame-gamma")
        );
        assert_eq!(
            moved_selection_id(Some("frame-gamma"), &ids, isize::MIN).as_deref(),
            Some("frame-alpha")
        );
    }

    #[test]
    fn session_directory_sorts_by_activity_and_returns_selected_stable_id() {
        let mut state = test_state(Composer::new());
        state.set_sessions(vec![
            test_session("session-old", "Old", 0),
            test_session("session-new", "New", 20),
            test_session("session-middle", "Middle", 10),
        ]);
        assert_eq!(state.sessions[0].id, "session-new");
        assert_eq!(state.sessions[1].id, "session-middle");
        assert_eq!(state.sessions[2].id, "session-old");

        state.show_sessions = true;
        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)),
            UiAction::None
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)
            ),
            UiAction::SwitchSession(id) if id == "session-middle"
        ));
    }

    #[test]
    fn ctrl_g_opens_the_session_directory_without_destroying_the_draft() {
        let mut state = test_state(Composer::new());
        state.composer.insert_str("unfinished message");
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('g'), KeyModifiers::CONTROL)
            ),
            UiAction::ExecuteControl(ControlAction::ShowSessions)
        ));
        assert_eq!(state.composer.text(), "unfinished message");
    }

    #[test]
    fn session_directory_keeps_a_deep_selection_visible() {
        let mut state = test_state(Composer::new());
        state.set_sessions(
            (0..14)
                .map(|index| {
                    test_session(
                        &format!("session-{index:02}"),
                        &format!("Session {index:02}"),
                        index,
                    )
                })
                .collect(),
        );
        state.session_selection = state.sessions.len() - 1;
        let selected_title = state.sessions.last().unwrap().title.clone();
        let mut terminal = Terminal::new(TestBackend::new(80, 14)).unwrap();
        terminal
            .draw(|frame| state.render_sessions(frame, frame.area()))
            .unwrap();
        let screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(screen.contains(&selected_title));
        assert!(terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.focus));
    }

    #[test]
    fn enhanced_keyboard_protocol_preserves_modified_enter() {
        let flags = keyboard_enhancement_flags();
        assert!(flags.contains(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES));
        assert!(flags.contains(KeyboardEnhancementFlags::REPORT_ALL_KEYS_AS_ESCAPE_CODES));
        assert!(flags.contains(KeyboardEnhancementFlags::REPORT_ALTERNATE_KEYS));
        assert!(flags.contains(KeyboardEnhancementFlags::REPORT_EVENT_TYPES));
    }

    #[test]
    fn question_mark_toggles_shortcuts_only_when_the_composer_is_empty() {
        let question_mark = KeyEvent::new(KeyCode::Char('?'), KeyModifiers::SHIFT);
        let mut state = test_state(Composer::new());

        assert!(matches!(
            key_action(&mut state, question_mark),
            UiAction::ExecuteControl(ControlAction::ShowHelp)
        ));
        assert!(state.show_help);

        assert!(matches!(
            key_action(&mut state, question_mark),
            UiAction::None
        ));
        assert!(!state.show_help);

        state.composer.insert_str("why");
        assert!(matches!(
            key_action(&mut state, question_mark),
            UiAction::None
        ));
        assert_eq!(state.composer.text(), "why?");
        assert!(!state.show_help);
    }

    #[test]
    fn function_keys_are_not_application_shortcuts() {
        let mut state = test_state(Composer::new());
        let original_theme = state.theme_kind;
        for number in [1, 2, 3] {
            assert!(matches!(
                key_action(
                    &mut state,
                    KeyEvent::new(KeyCode::F(number), KeyModifiers::NONE)
                ),
                UiAction::None
            ));
        }
        assert!(!state.show_help);
        assert!(!state.show_sessions);
        assert_eq!(state.theme_kind, original_theme);
    }

    #[test]
    fn welcome_wordmark_is_branded_and_responsive() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Iris);
        let styled = state.transcript_lines(120);
        assert!(styled.iter().any(|line| {
            line.spans
                .iter()
                .any(|span| span.style.bg == Some(state.theme.surface_subtle))
        }));
        for line in &styled {
            let line_str: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(UnicodeWidthStr::width(line_str.as_str()) <= 120);
        }

        let wide = state
            .transcript_lines(120)
            .into_iter()
            .flat_map(|line| line.spans.into_iter().map(|span| span.content.into_owned()))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(wide.contains("╭─ "));
        assert!(wide.contains(BRAND_MARK));
        assert!(wide.contains("Morphz"));
        assert!(wide.contains(MORPHZ_MACHINE_NAME_EN));
        assert!(wide.contains("Directory"));
        assert!(wide.contains("Session"));
        assert!(!wide.contains("Status"));
        assert!(!wide.contains("persistent coding agent"));

        let medium = state
            .transcript_lines(60)
            .into_iter()
            .flat_map(|line| line.spans.into_iter().map(|span| span.content.into_owned()))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(medium.contains("╭─ "));
        assert!(medium.contains("Morphz"));
        assert!(medium.contains(MORPHZ_MACHINE_NAME_EN));

        let narrow = state
            .transcript_lines(48)
            .into_iter()
            .flat_map(|line| line.spans.into_iter().map(|span| span.content.into_owned()))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(narrow.contains(BRAND_MARK));
        assert!(narrow.contains("Morphz"));
        assert!(narrow.contains(MORPHZ_MACHINE_NAME_EN));

        let tiny = state
            .transcript_lines(32)
            .into_iter()
            .flat_map(|line| line.spans.into_iter().map(|span| span.content.into_owned()))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(tiny.contains("Morphz"));
        assert!(!tiny.contains(MORPHZ_MACHINE_NAME_EN));

        assert_eq!(
            interpolate_color(Color::Reset, Color::Rgb(1, 2, 3), 3, 5),
            Color::Reset
        );
    }

    #[test]
    fn ctrl_d_quits_from_normal_busy_and_modal_states() {
        let ctrl_d = KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL);

        let mut normal = test_state(Composer::new());
        assert!(matches!(
            key_action(&mut normal, ctrl_d),
            UiAction::ExecuteControl(ControlAction::Quit)
        ));

        let mut busy = test_state(Composer::new());
        busy.busy = true;
        assert!(matches!(
            key_action(&mut busy, ctrl_d),
            UiAction::ExecuteControl(ControlAction::Quit)
        ));

        let mut modal = test_state(Composer::new());
        modal.show_help = true;
        assert!(matches!(
            key_action(&mut modal, ctrl_d),
            UiAction::ExecuteControl(ControlAction::Quit)
        ));
    }

    #[test]
    fn escape_requires_a_visible_second_confirmation_before_cancelling() {
        let escape = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        let mut composer = Composer::new();
        composer.insert_str("draft");
        let mut state = test_state(composer);
        state.locale = Locale::SimplifiedChinese;
        state.busy = true;

        assert!(matches!(key_action(&mut state, escape), UiAction::None));
        assert!(state.cancel_confirmation_armed);
        assert_eq!(state.composer.text(), "draft");

        let mut terminal = Terminal::new(TestBackend::new(120, 1)).unwrap();
        terminal
            .draw(|frame| state.render_footer(frame, frame.area()))
            .unwrap();
        let confirmation = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        let compact_confirmation = confirmation.replace(' ', "");
        assert!(compact_confirmation.contains("取消当前会话任务"));
        assert!(compact_confirmation.contains("再按Esc确认"));
        assert!(terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.warning));

        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE)
            ),
            UiAction::None
        ));
        assert!(!state.cancel_confirmation_armed);
        assert_eq!(state.composer.text(), "draftx");

        key_action(&mut state, escape);
        assert!(state.cancel_confirmation_armed);
        assert!(matches!(
            key_action(&mut state, escape),
            UiAction::ExecuteControl(ControlAction::CancelEvaluation)
        ));
        assert!(!state.cancel_confirmation_armed);
    }

    #[test]
    fn escape_from_a_secondary_view_returns_to_chat_before_arming_cancel() {
        let mut state = test_state(Composer::new());
        state.busy = true;
        state.set_active_view(UiView::Tasks);

        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
            UiAction::None
        ));
        assert_eq!(state.active_view, UiView::Conversation);
        assert!(!state.cancel_confirmation_armed);
    }

    #[test]
    fn ctrl_t_toggles_tasks_view_and_ctrl_w_is_not_an_alias() {
        let mut state = test_state(Composer::new());
        assert!(!state.show_tool_details);
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL)
            ),
            UiAction::ExecuteControl(ControlAction::ShowTasks)
        ));
        assert_eq!(state.active_view, UiView::Tasks);
        assert!(!state.show_tool_details);

        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL),
        );
        assert_eq!(state.active_view, UiView::Conversation);
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('w'), KeyModifiers::CONTROL),
        );
        assert_eq!(state.active_view, UiView::Conversation);
    }

    #[test]
    fn ctrl_o_expands_and_collapses_objectives() {
        let mut state = test_state(Composer::new());
        state.objectives.push(test_objective());
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL)
            ),
            UiAction::ExecuteControl(ControlAction::ShowObjectives)
        ));
        assert!(state.show_objectives);
        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
            UiAction::None
        ));
        assert!(!state.show_objectives);
    }

    #[test]
    fn tool_activity_prefers_semantic_summary_over_raw_json() {
        let payload = serde_json::json!({
            "calls": [{
                "id": "call_1784046108314504000_3",
                "name": "exec",
                "arguments": r#"{"command":"cargo test","cwd":"/workspace","requested_permissions":{"network":true},"sandbox_permissions":"require_escalated"}"#
            }]
        });
        let activity = format_tool_activity(payload.as_object().unwrap(), Locale::English).unwrap();
        assert!(activity.compact.contains("Run command"));
        assert!(activity.compact.contains("cargo test"));
        assert!(activity.compact.contains("network"));
        assert!(activity.compact.contains("approval required"));
        assert!(!activity.compact.contains("requested_permissions"));
        assert!(!activity.compact.contains("call_178"));
        assert!(activity.detail.contains("requested_permissions"));
    }

    #[test]
    fn tool_result_has_compact_status() {
        let payload = serde_json::json!({
            "tool_name": "exec",
            "tool_call_id": "call_1",
            "tool_status": "success",
            "text": r#"{"execution":"sandboxed","exit_code":0,"output_empty":true}"#
        });
        let activity = format_tool_result(payload.as_object().unwrap(), Locale::English).unwrap();
        assert!(activity.compact.contains("Used Run command"));
        assert!(activity.compact.contains("sandboxed"));
        assert!(activity.compact.contains("exit 0"));
        assert!(activity.compact.contains("no output"));
    }

    #[test]
    fn chinese_tool_activity_does_not_mix_english_product_copy() {
        let payload = serde_json::json!({
            "calls": [{
                "id": "call_1",
                "name": "exec",
                "arguments": r#"{"command":"cargo test","cwd":"/workspace","requested_permissions":{"network":true},"sandbox_permissions":"require_escalated"}"#
            }]
        });
        let activity =
            format_tool_activity(payload.as_object().unwrap(), Locale::SimplifiedChinese).unwrap();
        assert!(activity.compact.contains("调用 执行命令"));
        assert!(activity.compact.contains("工作目录 /workspace"));
        assert!(activity.compact.contains("网络"));
        assert!(activity.compact.contains("需要审批"));
        assert!(!activity.compact.contains("Using"));
        assert!(!activity.compact.contains("approval required"));
    }

    #[test]
    fn tui_renders_compact_tools_and_visible_input_cursor() {
        let mut state = test_state(Composer::new());
        state.objectives.push(test_objective());
        state.push_tool(
            "Using Run command\n   cargo test\n   network  ·  approval required",
            r#"exec · call_1
{
  "requested_permissions": { "network": true }
}"#,
        );
        let mut terminal = Terminal::new(TestBackend::new(120, 24)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();

        let screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(screen.contains("Morphz"));
        assert!(screen.contains(MORPHZ_MACHINE_NAME_EN));
        assert!(screen.contains("Directory"));
        assert!(screen.contains("context-default"));
        assert!(screen.contains("Using"));
        assert!(screen.contains("Run command"));
        assert!(screen.contains("cargo test"));
        assert!(!screen.contains("TASK DIAGNOSTICS"));
        assert!(!screen.contains("Win TankWar and keep improving strategy"));
        assert!(!screen.contains("requested_permissions"));
        assert!(terminal.backend().cursor_visible());
    }

    #[test]
    fn request_uses_theme_color_while_response_uses_plain_text_color() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Coral);
        state.push(EntryKind::User, "accented input");
        state.push(EntryKind::Assistant, "plain response");
        assert_eq!(UnicodeWidthStr::width(USER_MESSAGE_PREFIX), 2);
        assert_eq!(UnicodeWidthStr::width(COMPOSER_PREFIX), 2);

        let transcript = state.transcript_lines(120);
        let user_line = transcript
            .iter()
            .find(|line| {
                line.spans
                    .iter()
                    .any(|span| span.content == "accented input")
            })
            .expect("user line is rendered");
        assert_eq!(user_line.spans[0].content, "┃ ");
        assert_eq!(user_line.spans[1].content, "accented input");
        assert_eq!(
            user_line.spans[0].style.fg,
            Some(state.theme.motion_palette[0])
        );
        assert!(user_line.spans[0]
            .style
            .add_modifier
            .contains(Modifier::BOLD));
        assert_eq!(user_line.spans[1].style.fg, Some(state.theme.text_primary));
        assert_eq!(
            user_line.spans[1].style.bg,
            Some(state.theme.surface_subtle)
        );
        let response_line = transcript
            .iter()
            .find(|line| {
                line.spans
                    .iter()
                    .any(|span| span.content == "plain response")
            })
            .expect("assistant response is rendered");
        assert_eq!(response_line.spans[0].content, "plain response");
        assert_eq!(
            response_line.spans[0].style.fg,
            Some(state.theme.text_primary)
        );
        assert!(response_line.spans.iter().all(|span| span.content != "◆ "));

        state.composer.insert_str("draft");
        let mut terminal = Terminal::new(TestBackend::new(60, 3)).unwrap();
        terminal
            .draw(|frame| {
                let area = frame.area();
                state.render_composer(frame, area, true);
            })
            .unwrap();
        let draft_cell = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .find(|cell| cell.symbol() == "d")
            .expect("composer text is rendered");
        assert_eq!(draft_cell.fg, state.theme.text_primary);
        assert!(!draft_cell.modifier.contains(Modifier::BOLD));
        let marker_cell = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .find(|cell| cell.symbol() == "❯")
            .expect("composer marker is rendered");
        assert_eq!(marker_cell.fg, state.theme.focus);

        let mut streaming = test_state(Composer::new());
        streaming.set_theme(TuiTheme::Coral);
        streaming.on_runtime_event(stream_runtime_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        streaming.on_runtime_event(stream_runtime_event(
            "attempt-chat",
            "work-chat",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "live response".to_string(),
            },
        ));
        let transcript = streaming.transcript_lines(120);
        let response_line = transcript
            .iter()
            .find(|line| {
                line.spans
                    .iter()
                    .any(|span| span.content == "live response")
            })
            .expect("streaming assistant response is rendered");
        assert_eq!(response_line.spans[0].content, "live response");
        assert_eq!(
            response_line.spans[0].style.fg,
            Some(streaming.theme.text_primary)
        );
        assert!(response_line.spans.iter().all(|span| span.content != "◆ "));
    }

    #[test]
    fn latest_user_message_mark_morphs_as_one_symmetric_theme_colored_glyph() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Iris);
        state.spinner = 0;
        let initial = state.user_message_marker_spans(true);
        state.spinner = THEME_COLOR_MORPH_TICKS / 2;
        let midpoint = state.user_message_marker_spans(true);
        state.spinner = THEME_COLOR_MORPH_TICKS;
        let next = state.user_message_marker_spans(true);
        state.spinner = THEME_COLOR_MORPH_TICKS * 3;
        let full_cycle = state.user_message_marker_spans(true);

        let marker_text = initial
            .iter()
            .map(|span| span.content.as_ref())
            .collect::<String>();
        assert_eq!(marker_text, USER_MESSAGE_PREFIX);
        assert_eq!(UnicodeWidthStr::width(marker_text.as_str()), 2);

        assert_eq!(initial[0].style.fg, Some(state.theme.motion_palette[0]));
        assert_eq!(
            midpoint[0].style.fg,
            Some(interpolate_color(
                state.theme.motion_palette[0],
                state.theme.motion_palette[1],
                THEME_COLOR_MORPH_TICKS / 2,
                THEME_COLOR_MORPH_TICKS - 1,
            ))
        );
        assert_eq!(next[0].style.fg, Some(state.theme.motion_palette[1]));
        assert_eq!(full_cycle[0].style.fg, initial[0].style.fg);
        assert!(initial[0].style.add_modifier.contains(Modifier::BOLD));
        assert_eq!(initial[0].style.bg, Some(state.theme.surface_subtle));

        let static_marker = state.user_message_marker_spans(false);
        assert_eq!(
            static_marker[0].style.fg,
            Some(state.theme.motion_palette[0])
        );

        state.set_theme(TuiTheme::NoColor);
        state.spinner = 0;
        let no_color = state.user_message_marker_spans(true);
        assert_eq!(no_color[0].style.fg, Some(Color::Reset));
        assert_eq!(no_color[0].style.bg, Some(Color::Reset));
    }

    #[test]
    fn thinking_uses_a_slow_eased_cognitive_pulse_instead_of_a_rotating_circle() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Cyan);
        let frames = [0, 4, 6, 10, 14, 26]
            .into_iter()
            .map(|spinner| {
                state.spinner = spinner;
                state
                    .cognitive_activity_spans(true)
                    .into_iter()
                    .map(|span| span.content.into_owned())
                    .collect::<String>()
            })
            .collect::<Vec<_>>();

        assert_eq!(frames, ["⡲⢖ ", "⠱⠎ ", "⠸⠇ ", "⠱⠎ ", "⡳⢞ ", "⠱⠎ "]);
        assert!(frames
            .iter()
            .all(|frame| UnicodeWidthStr::width(frame.as_str()) == 3));
        assert!(frames.iter().all(|frame| {
            !["◐", "◓", "◑", "◒", "⠋", "⠙", "⠹", "⠸", "⠼", "⠴"].contains(&frame.trim())
        }));

        state.spinner = 0;
        let first = state.cognitive_activity_spans(true);
        assert_eq!(first[0].style.fg, Some(state.theme.motion_palette[0]));
        assert!(first[0].style.add_modifier.contains(Modifier::BOLD));

        state.spinner = 6;
        let shut = state.cognitive_activity_spans(true);
        assert_eq!(
            shut[0].style.fg,
            Some(interpolate_color(
                state.theme.motion_palette[0],
                state.theme.motion_palette[2],
                96,
                100
            ))
        );

        state.spinner = 14;
        let wide = state.cognitive_activity_spans(true);
        assert_eq!(
            wide[0].style.fg,
            Some(interpolate_color(
                state.theme.motion_palette[0],
                state.theme.motion_palette[1],
                95,
                100
            ))
        );
    }

    fn format_buffer_rows(buffer: &ratatui::buffer::Buffer) -> Vec<String> {
        let width = usize::from(buffer.area.width);
        buffer
            .content()
            .chunks(width)
            .map(|row| {
                row.iter()
                    .filter(|cell| cell.diff_option != ratatui::buffer::CellDiffOption::Skip)
                    .map(|cell| cell.symbol())
                    .collect::<String>()
                    .trim_end()
                    .to_string()
            })
            .collect()
    }

    #[test]
    #[ignore = "manual Ratatui visual snapshot"]
    fn print_modern_shell_snapshot() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Cyan);
        state.locale = Locale::SimplifiedChinese;
        state.objectives.push(test_objective());
        state.push(
            EntryKind::User,
            "请检查当前 Provider 的流式响应是否符合契约，并补上缺失的异常场景测试。",
        );
        state.push(
            EntryKind::Assistant,
            "### 契约检查进度\n\n| 适配器 | 流式边界 | 状态 |\n| :--- | :--- | ---: |\n| OpenAI | `TextDelta` / `Completed` | 已通过 |\n| Anthropic | `ContentBlockStop` | 待补充 |\n\n```diff\n@@ -12,2 +12,3 @@\n-old_stream_check();\n+verify_stream_end();\n+assert!(events.is_empty());\n```",
        );
        state.push_tool(
            "已完成执行命令  ·  沙箱执行  ·  退出码 0\n   cargo test -p morphz --lib tui",
            "",
        );
        state.push_tool(
            "正在使用 搜索工作区\n   stream_runtime_event  位于  morphz/src",
            "",
        );
        state.on_runtime_event(stream_runtime_event(
            "attempt-thinking",
            "work-thinking",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        let width = 140usize;
        let mut terminal = Terminal::new(TestBackend::new(width as u16, 44)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        for row in format_buffer_rows(terminal.backend().buffer()) {
            println!("{row}");
        }
    }

    #[test]
    #[ignore = "manual Ratatui visual snapshot"]
    fn print_modals_snapshot() {
        let width = 120usize;
        let height = 32usize;
        let dump = |title: &str, state: &mut UiState| {
            println!("=== {title} ===");
            let mut terminal =
                Terminal::new(TestBackend::new(width as u16, height as u16)).unwrap();
            terminal.draw(|frame| state.render(frame)).unwrap();
            for row in format_buffer_rows(terminal.backend().buffer()) {
                println!("{row}");
            }
        };

        let mut control = test_state(Composer::new());
        control.locale = Locale::SimplifiedChinese;
        control.open_control();
        dump("CTRL+P CONTROL", &mut control);

        let mut approval = test_state(Composer::new());
        approval.locale = Locale::SimplifiedChinese;
        approval.pending_approval = Some(PendingApproval::simple(
            "appr-1",
            "执行命令: cargo test --workspace\n允许访问本地工作区与测试缓存目录",
            "thread",
        ));
        dump("PERMISSION APPROVAL", &mut approval);

        let mut help = test_state(Composer::new());
        help.locale = Locale::SimplifiedChinese;
        help.show_help = true;
        dump("HELP MODAL", &mut help);
    }

    #[test]
    #[ignore = "manual Ratatui visual snapshot"]
    fn print_tasks_view_snapshot() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Cyan);
        state.locale = Locale::SimplifiedChinese;
        let mut objective = test_objective();
        objective.stated_objective = "完成 Provider 契约审计并交付稳定性报告".to_string();
        objective.status_reason = Some("等待后台兼容性测试完成".to_string());
        state.objectives.push(objective);
        state.reconcile_content_selections();
        state.set_active_view(UiView::Tasks);
        let width = 160usize;
        let mut terminal = Terminal::new(TestBackend::new(width as u16, 34)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        for row in format_buffer_rows(terminal.backend().buffer()) {
            println!("{row}");
        }
    }

    #[test]
    fn empty_state_hides_objective_chrome_and_inherits_terminal_background() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();

        let buffer = terminal.backend().buffer();
        let screen = buffer
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        let compact_screen = screen
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect::<String>();
        assert!(screen.contains("Morphz"));
        assert_eq!(state.tagline(), MORPHZ_MACHINE_NAME_ZH);
        assert!(compact_screen.contains("Ctrl+P控制"));
        assert!(!screen.contains("F1"));
        assert!(compact_screen.contains("输入消息"));
        assert!(!screen.contains("OBJECTIVE"));
        assert!(!screen.contains("Objective  none"));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.brand));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.focus));
        // Outer canvas corners & blank margin preserve terminal background.
        assert_eq!(buffer.cell((0, 0)).unwrap().bg, Color::Reset);
        assert_eq!(buffer.cell((0, 19)).unwrap().bg, Color::Reset);
        // Welcome card and composer use subtle tonal surfaces in rich themes.
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.bg == state.theme.surface_subtle));

        for theme_kind in [TuiTheme::System, TuiTheme::NoColor] {
            let mut plain_state = test_state(Composer::new());
            plain_state.set_theme(theme_kind);
            let mut plain_terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
            plain_terminal
                .draw(|frame| plain_state.render(frame))
                .unwrap();
            assert!(plain_terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .all(|cell| cell.bg == Color::Reset));
        }
    }

    #[test]
    fn terminal_chrome_uses_one_language_at_a_time() {
        let render = |locale| {
            let mut state = test_state(Composer::new());
            state.locale = locale;
            let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
            terminal.draw(|frame| state.render(frame)).unwrap();
            terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>()
                .chars()
                .filter(|character| !character.is_whitespace())
                .collect::<String>()
        };

        let english = render(Locale::English);
        assert!(english.contains("Typeamessage"));
        assert!(english.contains("Ctrl+PControl"));
        assert!(!english.contains("输入消息"));
        assert!(!english.contains("快捷键"));

        let chinese = render(Locale::SimplifiedChinese);
        assert!(chinese.contains("输入消息") || chinese.contains("请选择会话"));
        assert!(chinese.contains("Ctrl+P控制"));
        assert!(!chinese.contains("Typeamessage"));
        assert!(!chinese.contains("shortcuts"));
    }

    #[test]
    fn themes_change_semantic_accents_without_owning_the_background() {
        let system = Theme::for_appearance(TuiTheme::System, TerminalAppearance::Dark);
        let mono = Theme::for_appearance(TuiTheme::Mono, TerminalAppearance::Dark);
        let iris = Theme::for_appearance(TuiTheme::Iris, TerminalAppearance::Dark);
        let cyan = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let coral = Theme::for_appearance(TuiTheme::Coral, TerminalAppearance::Dark);
        let no_color = Theme::for_appearance(TuiTheme::NoColor, TerminalAppearance::Dark);

        assert_eq!(mono.brand, Color::Rgb(210, 211, 218));
        assert_eq!(iris.brand, Color::Rgb(165, 140, 255));
        assert_eq!(cyan.brand, Color::Rgb(86, 208, 222));
        assert_eq!(coral.brand, Color::Rgb(240, 138, 126));
        assert_eq!(iris.motion_palette[0], iris.brand);
        assert_eq!(cyan.motion_palette[0], cyan.brand);
        assert_eq!(coral.motion_palette[0], coral.brand);
        assert_eq!(mono.motion_palette[0], mono.brand);
        assert_eq!(cyan.success, Color::Rgb(106, 212, 142));
        assert_eq!(cyan.warning, Color::Rgb(240, 184, 109));
        assert_eq!(cyan.error, Color::Rgb(244, 126, 134));
        assert!(cyan.uses_surfaces());
        assert_ne!(cyan.surface_subtle, Color::Reset);
        assert_ne!(cyan.surface_elevated, Color::Reset);
        assert!(!system.uses_surfaces());
        assert_eq!(system.surface_subtle, Color::Reset);
        assert_eq!(system.surface_elevated, Color::Reset);
        assert_eq!(system.keycap_bg, Color::Reset);
        assert!(!no_color.uses_surfaces());
        assert_eq!(no_color.brand, Color::Reset);
        assert_eq!(no_color.success, Color::Reset);
        assert_eq!(no_color.surface_subtle, Color::Reset);
    }

    #[test]
    fn four_palettes_have_contrast_correct_light_variants() {
        let light_iris = Theme::for_appearance(TuiTheme::Iris, TerminalAppearance::Light);
        let light_cyan = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Light);
        let light_coral = Theme::for_appearance(TuiTheme::Coral, TerminalAppearance::Light);
        let light_mono = Theme::for_appearance(TuiTheme::Mono, TerminalAppearance::Light);
        let dark_cyan = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);

        for theme in [light_iris, light_cyan, light_coral, light_mono] {
            assert_eq!(theme.text_primary, Color::Reset);
            assert_ne!(theme.text_secondary, dark_cyan.text_secondary);
            assert_ne!(theme.text_muted, dark_cyan.text_muted);
            assert_ne!(theme.surface_subtle, dark_cyan.surface_subtle);
            assert_ne!(theme.surface_elevated, dark_cyan.surface_elevated);
        }
        assert_eq!(light_iris.brand, Color::Rgb(103, 72, 194));
        assert_eq!(light_cyan.brand, Color::Rgb(8, 124, 138));
        assert_eq!(light_coral.brand, Color::Rgb(184, 71, 61));
        assert_eq!(light_mono.brand, Color::Rgb(57, 55, 64));
        assert_ne!(light_cyan.brand, dark_cyan.brand);
    }

    #[test]
    fn terminal_appearance_hints_parse_common_light_and_dark_forms() {
        assert_eq!(
            parse_appearance_hint("light"),
            Some(TerminalAppearance::Light)
        );
        assert_eq!(
            parse_appearance_hint("NIGHT"),
            Some(TerminalAppearance::Dark)
        );
        assert_eq!(
            appearance_from_colorfgbg("0;15"),
            Some(TerminalAppearance::Light)
        );
        assert_eq!(
            appearance_from_colorfgbg("15;0"),
            Some(TerminalAppearance::Dark)
        );
        assert_eq!(
            appearance_from_colorfgbg("15;8"),
            Some(TerminalAppearance::Dark)
        );
        assert_eq!(appearance_from_colorfgbg("invalid"), None);
        assert_eq!(
            appearance_from_background_response(b"\x1b]11;rgb:ffff/ffff/ffff\x07"),
            Some(TerminalAppearance::Light)
        );
        assert_eq!(
            appearance_from_background_response(b"\x1b]11;rgb:1010/1818/2020\x1b\\"),
            Some(TerminalAppearance::Dark)
        );
    }

    #[test]
    fn alt_t_cycles_the_four_terminal_palettes() {
        let mut state = test_state(Composer::new());
        let alt_t = KeyEvent::new(KeyCode::Char('t'), KeyModifiers::ALT);
        for expected in [
            TuiTheme::Cyan,
            TuiTheme::Iris,
            TuiTheme::Coral,
            TuiTheme::Mono,
            TuiTheme::Cyan,
        ] {
            assert!(matches!(
                key_action(&mut state, alt_t),
                UiAction::ExecuteControl(ControlAction::CycleTheme)
            ));
            assert_eq!(state.theme_kind, expected);
            assert_eq!(
                state.theme,
                Theme::for_appearance(expected, TerminalAppearance::Dark)
            );
        }

        let before = state.theme_kind;
        let ctrl_p = KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL);
        assert!(is_control_palette_key(ctrl_p));
        assert!(matches!(
            key_action(&mut state, ctrl_p),
            UiAction::OpenControl
        ));
        assert!(state.show_control);
        assert_eq!(state.theme_kind, before, "Ctrl+P opens Control");
    }

    #[test]
    fn task_layout_and_mind_shortcuts_are_terminal_compatible() {
        let mut state = test_state(Composer::new());
        state.objectives.push(test_objective());
        assert_eq!(state.active_view, UiView::Conversation);

        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL)
            ),
            UiAction::ExecuteControl(ControlAction::ShowTasks)
        ));
        assert_eq!(state.active_view, UiView::Tasks);
        let mut terminal = Terminal::new(TestBackend::new(120, 30)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let task_screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(task_screen.contains("OBJECTIVES"));
        assert!(task_screen.contains("EXECUTION"));
        assert!(task_screen.contains("DELEGATIONS"));
        assert!(task_screen.contains("Win TankWar and keep improving strategy"));
        assert!(!task_screen.contains("WORK"));
        assert!(!terminal.backend().cursor_visible());
        assert_eq!(state.focus, UiFocus::Content);

        key_action(&mut state, KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE));
        assert_eq!(state.focus, UiFocus::Composer);
        assert!(!state.show_task_diagnostics);
        key_action(&mut state, KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE));
        assert_eq!(state.focus, UiFocus::Content);
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('d'), KeyModifiers::NONE),
        );
        assert!(state.show_task_diagnostics);
        terminal.draw(|frame| state.render(frame)).unwrap();
        let diagnostic_task_screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(diagnostic_task_screen.contains("EXECUTION"));
        assert!(diagnostic_task_screen.contains("OBJECTIVES"));
        assert!(diagnostic_task_screen.contains("DELEGATIONS"));

        // Mind has one unambiguous shortcut across traditional and enhanced terminals.
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('k'), KeyModifiers::CONTROL),
        );
        assert_eq!(state.active_view, UiView::Mind);
        terminal.draw(|frame| state.render(frame)).unwrap();
        let mind_screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(mind_screen.contains("shared cognition"));

        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('k'), KeyModifiers::CONTROL),
        );
        assert_eq!(state.active_view, UiView::Conversation);

        // Neither an empty Return nor Ctrl+M silently changes navigation.
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
        );
        assert_eq!(state.active_view, UiView::Conversation);
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL),
        );
        assert_eq!(state.active_view, UiView::Conversation);

        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('k'), KeyModifiers::CONTROL),
        );
        assert_eq!(state.active_view, UiView::Mind);
        key_action(&mut state, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert_eq!(state.active_view, UiView::Conversation);
    }

    #[test]
    fn tasks_view_uses_a_compact_empty_state_without_metric_cards() {
        let mut state = test_state(Composer::new());
        state.set_theme(TuiTheme::Cyan);
        state.set_active_view(UiView::Tasks);
        let mut terminal = Terminal::new(TestBackend::new(120, 30)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();

        let buffer = terminal.backend().buffer();
        let screen = buffer
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(screen.contains("TASKS"));
        assert!(screen.contains("TASKS & EXECUTION"));
        assert!(!screen.contains("IN FLIGHT"));
        assert!(!screen.contains("WORK"));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.focus));
        assert_eq!(buffer.cell((0, 0)).unwrap().bg, Color::Reset);
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.bg == state.theme.surface_subtle));
    }

    #[test]
    fn empty_mind_uses_one_compact_cognitive_frame_surface() {
        let mut state = test_state(Composer::new());
        let mut terminal = Terminal::new(TestBackend::new(120, 16)).unwrap();
        terminal
            .draw(|frame| state.render_mind_empty_state(frame, frame.area(), 7))
            .unwrap();

        let buffer = terminal.backend().buffer();
        let screen = buffer
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(screen.contains("MIND FRAMES"));
        assert!(screen.contains("r7"));
        assert!(!screen.contains("CONTEXT INSPECTOR"));
        assert!(!screen.contains("SELF-MAINTAINED"));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.focus));
        assert_eq!(buffer.cell((0, 0)).unwrap().bg, Color::Reset);
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.bg == state.theme.surface_subtle));

        state.locale = Locale::SimplifiedChinese;
        let mut localized_terminal = Terminal::new(TestBackend::new(120, 16)).unwrap();
        localized_terminal
            .draw(|frame| state.render_mind_empty_state(frame, frame.area(), 7))
            .unwrap();
        let localized_screen = localized_terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>()
            .replace(' ', "");
        assert!(localized_screen.contains("认知帧"));
        assert!(!localized_screen.contains("认知框架"));
    }

    #[test]
    fn content_margins_grow_discretely_instead_of_drifting_with_terminal_width() {
        assert_eq!(content_horizontal_margin(40), 1);
        assert_eq!(content_horizontal_margin(79), 1);
        assert_eq!(content_horizontal_margin(80), 2);
        assert_eq!(content_horizontal_margin(119), 2);
        assert_eq!(content_horizontal_margin(120), 3);
        assert_eq!(content_horizontal_margin(179), 3);
        assert_eq!(content_horizontal_margin(180), 4);
        assert_eq!(content_horizontal_margin(320), 4);
    }

    #[test]
    fn wide_tasks_view_presents_outline_and_detail_instead_of_kpi_cards() {
        let mut state = test_state(Composer::new());
        state.objectives.push(test_objective());
        state.set_active_view(UiView::Tasks);
        let mut terminal = Terminal::new(TestBackend::new(140, 30)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();

        assert!(screen.contains("OBJECTIVES"));
        assert!(screen.contains("OBJECTIVE ·"));
        assert!(screen.contains("Win TankWar"));
        assert!(screen.contains("CURRENT ACTIVITY"));
        assert!(!screen.contains("IN FLIGHT"));
    }

    #[test]
    fn redesigned_tasks_view_keeps_product_chrome_localized() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        let mut objective = test_objective();
        objective.stated_objective = "完成运行时契约审计".to_string();
        objective.status_reason = Some("等待验证结果".to_string());
        state.objectives.push(objective);
        state.set_active_view(UiView::Tasks);
        let mut terminal = Terminal::new(TestBackend::new(140, 30)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        let compact_screen = screen
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect::<String>();

        assert!(compact_screen.contains("目标"));
        assert!(compact_screen.contains("当前活动"));
        assert!(compact_screen.contains("完成运行时契约审计"));
        assert!(!screen.contains("OBJECTIVE"));
        assert!(!screen.contains("CURRENT ACTIVITY"));
    }

    #[test]
    fn sexpr_reader_formats_nested_frames_and_preserves_operator_emphasis() {
        let state = test_state(Composer::new());
        let lines = sexpr_reader_lines(
            r#"(frame (subject "Morphz") (constraint (scope runtime) (mode durable)))"#,
            &state.theme,
        );
        let screen = lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n");

        assert!(screen.lines().count() >= 5);
        assert!(screen.contains("frame"));
        assert!(screen.contains("subject"));
        assert!(screen.contains("constraint"));
        assert!(lines[0]
            .spans
            .iter()
            .any(|span| span.style.fg == Some(state.theme.focus)));
    }

    #[test]
    fn transcript_follow_tail_keeps_latest_message_above_composer_after_word_wrapping() {
        let mut state = test_state(Composer::new());
        let wrapped_line = "abcdefghijklmnopqrst abcdefghijklmnopqrst abcdefghijklmnopqrst";
        state.push(
            EntryKind::Assistant,
            std::iter::repeat_n(wrapped_line, 6)
                .collect::<Vec<_>>()
                .join("\n"),
        );
        state.push(EntryKind::User, "TAIL_SENTINEL");

        let mut terminal = Terminal::new(TestBackend::new(40, 14)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();

        assert!(screen.contains("TAIL_SENTINEL"));
    }

    #[test]
    fn transcript_keyboard_scroll_and_jump_keys_reach_history_and_wordmark() {
        let mut state = test_state(Composer::new());
        for index in 0..30 {
            state.push(EntryKind::Assistant, format!("historical message {index}"));
        }
        let mut terminal = Terminal::new(TestBackend::new(80, 14)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        assert!(state.max_scroll > 3);
        assert_eq!(state.scroll, state.max_scroll);
        assert!(state.follow_tail);

        let page_up = KeyEvent::new(KeyCode::PageUp, KeyModifiers::NONE);
        assert!(matches!(key_action(&mut state, page_up), UiAction::None));
        let review_position = state.scroll;
        assert_eq!(review_position, state.max_scroll - 8);
        assert!(!state.follow_tail);

        state.push(EntryKind::Assistant, "NEW_TAIL_MESSAGE");
        terminal.draw(|frame| state.render(frame)).unwrap();
        assert_eq!(state.scroll, review_position);
        assert!(!state.follow_tail);

        let ctrl_home = KeyEvent::new(KeyCode::Home, KeyModifiers::CONTROL);
        assert!(matches!(key_action(&mut state, ctrl_home), UiAction::None));
        terminal.draw(|frame| state.render(frame)).unwrap();
        assert_eq!(state.scroll, 0);
        let top_screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(top_screen.contains("◆") && top_screen.contains("Morphz"));

        let ctrl_end = KeyEvent::new(KeyCode::End, KeyModifiers::CONTROL);
        assert!(matches!(key_action(&mut state, ctrl_end), UiAction::None));
        terminal.draw(|frame| state.render(frame)).unwrap();
        assert_eq!(state.scroll, state.max_scroll);
        assert!(state.follow_tail);
        let bottom_screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(bottom_screen.contains("NEW_TAIL_MESSAGE"));
    }

    #[test]
    fn objective_panel_renders_lifecycle_and_progress() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.objectives.push(test_objective());
        state.show_objectives = true;
        let mut terminal = Terminal::new(TestBackend::new(120, 32)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let screen = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        let compact_screen = screen
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect::<String>();
        assert!(compact_screen.contains("上下文目标"));
        assert!(compact_screen.contains("进行中"));
        assert!(compact_screen.contains("原因"));
        assert!(compact_screen.contains("等待后台比赛结束后继续分析"));
        assert!(compact_screen.contains("等待:工具任务task-123"));
        assert!(screen.contains("32000 / 256000 tok"));
        assert!(!terminal.backend().cursor_visible());
    }

    #[test]
    fn tool_activity_tree_renders_localized_status_icons_and_connectors() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        let running = state.tool_activity_lines("调用 执行命令\n   cargo test\n   需要审批", None);
        assert_eq!(running[0].spans[0].content, "▸ ");
        assert_eq!(running[0].spans[0].style.fg, Some(state.theme.tool));
        assert_eq!(running[1].spans[0].content, "  ⎿ ");
        assert!(running[2]
            .spans
            .iter()
            .any(|span| span.content == "需要审批" && span.style.fg == Some(state.theme.warning)));

        let completed = state.tool_activity_lines("已完成执行命令  ·  沙箱执行  ·  退出码 0", None);
        assert_eq!(completed[0].spans[0].content, "✓ ");
        assert_eq!(completed[0].spans[0].style.fg, Some(state.theme.success));

        let failed = state.tool_activity_lines("执行命令失败  ·  退出码 1", None);
        assert_eq!(failed[0].spans[0].content, "✗ ");
        assert_eq!(failed[0].spans[0].style.fg, Some(state.theme.error));
    }

    #[test]
    fn approval_modal_renders_structured_scope_and_decision_chips() {
        let mut state = test_state(Composer::new());
        state.pending_approval = Some(PendingApproval::simple(
            "approval-1",
            "Run cargo test --workspace",
            "objective",
        ));
        let mut terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let buffer = terminal.backend().buffer();
        let screen: String = buffer.content().iter().map(|cell| cell.symbol()).collect();
        assert!(screen.contains("Permission approval"));
        assert!(screen.contains("Run cargo test --workspace"));
        assert!(screen.contains("Objective"));
        assert!(screen.contains("[1]"));
        assert!(screen.contains("[n]"));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.warning));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.success));
        assert!(buffer
            .content()
            .iter()
            .any(|cell| cell.fg == state.theme.error));

        state.locale = Locale::SimplifiedChinese;
        let mut zh_terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
        zh_terminal.draw(|frame| state.render(frame)).unwrap();
        let zh_screen: String = zh_terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .filter(|cell| cell.diff_option != ratatui::buffer::CellDiffOption::Skip)
            .map(|cell| cell.symbol())
            .collect::<String>()
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(zh_screen.contains("权限审批"));
        assert!(zh_screen.contains("申请范围"));
        assert!(zh_screen.contains("拒绝"));
    }

    #[test]
    fn system_and_no_color_themes_never_paint_any_background_across_modals() {
        for theme_kind in [TuiTheme::System, TuiTheme::NoColor] {
            let mut state = test_state(Composer::new());
            state.set_theme(theme_kind);
            state.push(EntryKind::User, "hello");
            state.push(EntryKind::Assistant, "```rust\nfn main() {}\n```");
            state.sessions = vec![test_session("s", "main", 0)];

            let mut terminal = Terminal::new(TestBackend::new(100, 26)).unwrap();
            let assert_reset_bg = |term: &mut Terminal<TestBackend>, s: &mut UiState| {
                term.draw(|frame| s.render(frame)).unwrap();
                assert!(term
                    .backend()
                    .buffer()
                    .content()
                    .iter()
                    .all(|cell| cell.bg == Color::Reset));
            };

            assert_reset_bg(&mut terminal, &mut state);

            state.open_control();
            assert_reset_bg(&mut terminal, &mut state);
            state.close_control();

            state.show_help = true;
            assert_reset_bg(&mut terminal, &mut state);
            state.show_help = false;

            state.show_sessions = true;
            assert_reset_bg(&mut terminal, &mut state);
            state.show_sessions = false;

            state.pending_approval = Some(PendingApproval::simple("appr-1", "Run command", "once"));
            assert_reset_bg(&mut terminal, &mut state);
        }
    }

    #[test]
    fn transcript_shows_live_status_during_and_after_tool_execution_until_reply() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.begin_request("运行测试");
        assert!(transcript_text(&state).contains("已排队，等待执行…"));

        state.on_runtime_event(RuntimeEvent::new(
            "e-tool-call".into(),
            "Runtime".into(),
            "tool_calls_selected".into(),
            "runtime/tool_calls_selected".into(),
            serde_json::json!({
                "session_id": "s",
                "thread_kind": "dialogue_turn",
                "calls": [{
                    "id": "call_1",
                    "name": "exec",
                    "arguments": r#"{"command":"cargo test"}"#
                }]
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        let during_tool = transcript_text(&state);
        assert!(during_tool.contains("调用 "));
        assert!(during_tool.contains("执行命令"));
        assert!(during_tool.contains("正在执行工具…"));

        state.on_runtime_event(RuntimeEvent::new(
            "e-tool-out".into(),
            "Runtime".into(),
            "tool_output".into(),
            "chat/tool_output".into(),
            serde_json::json!({
                "session_id": "s",
                "thread_kind": "dialogue_turn",
                "tool_name": "exec",
                "tool_call_id": "call_1",
                "tool_status": "success",
                "text": r#"{"execution":"sandboxed","exit_code":0}"#
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        let after_tool = transcript_text(&state);
        assert!(after_tool.contains("已完成"));
        assert!(after_tool.contains("执行命令"));
        assert!(after_tool.contains("正在处理结果，继续推理…"));
        assert!(state.busy);

        // Background execution thread stream keeps private execution text out of chat
        // while keeping the safe inline evaluation status visible in the transcript tail.
        state.on_model_stream(
            "exec-attempt-1",
            "act-1",
            "execution",
            ModelStreamEvent::Started,
        );
        state.on_model_stream(
            "exec-attempt-1",
            "act-1",
            "execution",
            ModelStreamEvent::TextDelta {
                text: "hidden execution draft".into(),
            },
        );
        let during_exec_eval = transcript_text(&state);
        assert!(during_exec_eval.contains("执行正在求值…"));
        assert!(!during_exec_eval.contains("hidden execution draft"));
        assert!(state.busy);

        // The localized execution summary already conveys completion; do not add a second status label.
        let dedup = format_tool_result(
            &serde_json::json!({
                "tool_name": "exec",
                "tool_status": "success",
                "text": r#"{"task_status":"completed","exit_code":0}"#
            })
            .as_object()
            .unwrap()
            .clone(),
            Locale::SimplifiedChinese,
        )
        .unwrap();
        assert_eq!(dedup.compact, "已完成执行命令  ·  退出码 0");

        state.on_runtime_event(terminal_runtime_event(
            "runtime/thread_result",
            "exec-attempt-1",
            "act-1",
            "internal result",
        ));
        state.on_runtime_event(terminal_runtime_event(
            "chat/reply",
            "attempt-1",
            "work-1",
            "测试全部通过。",
        ));
        assert!(!state.busy);
        let done = transcript_text(&state);
        assert!(done.contains("测试全部通过。"));
        assert!(!done.contains("正在处理结果，继续推理…"));
        assert!(!done.contains("执行正在求值…"));
        assert!(!done.contains("正在执行工具…"));

        // Verify English labels as well.
        let mut en = test_state(Composer::new());
        en.locale = Locale::English;
        en.begin_request("run tests");
        en.on_runtime_event(RuntimeEvent::new(
            "e-en-call".into(),
            "Runtime".into(),
            "tool_calls_selected".into(),
            "runtime/tool_calls_selected".into(),
            serde_json::json!({
                "session_id": "s",
                "thread_kind": "dialogue_turn",
                "calls": [{ "id": "call_1", "name": "exec", "arguments": r#"{"command":"ls"}"# }]
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(transcript_text(&en).contains("Running tools…"));
        en.on_runtime_event(RuntimeEvent::new(
            "e-en-out".into(),
            "Runtime".into(),
            "tool_output".into(),
            "chat/tool_output".into(),
            serde_json::json!({
                "session_id": "s",
                "thread_kind": "dialogue_turn",
                "tool_name": "exec",
                "tool_call_id": "call_1",
                "tool_status": "success",
                "text": r#"{"exit_code":0}"#
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(transcript_text(&en).contains("Processing results…"));
    }

    #[test]
    fn mouse_wheel_scrolls_transcript_and_active_modals() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        for index in 0..35 {
            state.push(EntryKind::User, format!("问题 {index}"));
            state.push(EntryKind::Assistant, format!("回答内容 {index}"));
        }

        let scroll_event = |kind| MouseEvent {
            kind,
            column: 10,
            row: 10,
            modifiers: KeyModifiers::NONE,
        };

        let backend = ratatui::backend::TestBackend::new(90, 20);
        let mut terminal = ratatui::Terminal::new(backend).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        assert!(state.max_scroll > 0);
        assert!(state.follow_tail);
        assert_eq!(state.scroll, state.max_scroll);

        let compact = |rows: Vec<String>| -> String {
            rows.join("\n")
                .chars()
                .filter(|ch| !ch.is_whitespace())
                .collect()
        };

        let initial_rows = format_buffer_rows(terminal.backend().buffer());
        let initial_rendered = initial_rows.join("\n");
        let compact_initial = compact(initial_rows);
        assert!(initial_rendered.contains('┃'));
        assert!(!compact_initial.contains("↑查看历史"));

        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollUp));
        assert!(!state.follow_tail);
        assert_eq!(state.scroll, state.max_scroll.saturating_sub(3));
        let mut history_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                history_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        let compact_history = compact(history_rows);
        assert!(compact_history.contains("↑查看历史"));
        assert!(compact_history.contains("Ctrl+End回到底部"));

        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollDown));
        assert!(state.follow_tail);
        assert_eq!(state.scroll, state.max_scroll);

        let saved_scroll = state.scroll;
        state.show_control = true;
        state.control_selection = 0;
        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollDown));
        assert_eq!(state.control_selection, 1);
        assert_eq!(state.scroll, saved_scroll);
        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollUp));
        assert_eq!(state.control_selection, 0);
        state.show_control = false;

        state.info_panel = Some(InfoPanel {
            title: "测试".into(),
            body: "详情".into(),
            formatted_sexpr: false,
        });
        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollDown));
        assert_eq!(state.info_scroll, 3);
        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollUp));
        assert_eq!(state.info_scroll, 0);
        state.info_panel = None;

        state.show_objectives = true;
        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollDown));
        assert_eq!(state.objective_scroll, 3);
        state.handle_mouse_event(scroll_event(MouseEventKind::ScrollUp));
        assert_eq!(state.objective_scroll, 0);
        state.show_objectives = false;
    }

    #[test]
    fn approval_decision_event_dismisses_pending_approval_and_esc_denies() {
        let approval_id =
            "approval_6fb67eca0b5012940b0b43a711f73c7996494eea3be12821f67e322e252d082f";
        let approval_req_event = || {
            RuntimeEvent::new(
                "e-req".into(),
                "System-ApprovalAuthority".into(),
                "approval_requested".into(),
                "runtime/approval_requested".into(),
                serde_json::json!({
                    "session_id": "s",
                    "approval_id": approval_id,
                    "approval_scope": "once",
                    "tool_name": "exec",
                    "action": { "kind": "shell", "command": "cargo test --offline\necho done" },
                    "requested": { "network": false, "read_roots": [], "write_roots": ["/private/tmp"], "secret_env": [] },
                    "justification": "需要在临时目录构建隔离复现",
                    "text": format!("Approval request {approval_id} is awaiting a decision: 需要在临时目录构建隔离复现")
                })
                .as_object()
                .unwrap()
                .clone(),
            )
        };

        // 1) In AutoReview mode, pending_auto stays non-blocking (no modal popup)
        //    and silently resumes when auto-review decides allowed.
        let mut auto_state = test_state(Composer::new());
        auto_state.locale = Locale::SimplifiedChinese;
        auto_state.permission_mode = PermissionMode::AutoReview;
        auto_state.on_runtime_event(approval_req_event());
        assert!(auto_state.pending_approval.is_none());
        assert!(auto_state
            .auto_reviewing_approvals
            .contains_key(approval_id));
        assert_eq!(auto_state.status, "正在自动审批权限");
        assert!(transcript_text(&auto_state).contains("正在自动审批权限…"));

        auto_state.on_runtime_event(RuntimeEvent::new(
            "e-auto-dec".into(),
            "System-ApprovalAuthority".into(),
            "approval_decision".into(),
            "runtime/approval_decision".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": approval_id,
                "status": "allowed"
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(auto_state.pending_approval.is_none());
        assert!(auto_state.auto_reviewing_approvals.is_empty());
        assert!(auto_state.busy);
        assert_eq!(auto_state.status, "自动审批已通过 · 继续执行");

        // 2) If AutoReview escalates to human review, promote to the interactive modal,
        //    support Esc/Ctrl+D, and auto-dismiss when decided.
        auto_state.on_runtime_event(approval_req_event());
        assert!(auto_state.pending_approval.is_none());
        auto_state.on_runtime_event(RuntimeEvent::new(
            "e-esc".into(),
            "System-ApprovalAuthority".into(),
            "approval_escalation".into(),
            "runtime/approval_escalated".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": approval_id,
                "status": "pending_human"
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        let pending = auto_state.pending_approval.as_ref().unwrap();
        assert_eq!(pending.text, "需要在临时目录构建隔离复现");
        assert_eq!(pending.tool_label.as_deref(), Some("执行命令"));
        assert_eq!(
            pending.command_preview.as_deref(),
            Some("cargo test --offline …")
        );
        assert_eq!(pending.capabilities, vec!["写入 /private/tmp".to_string()]);
        assert!(pending.escalated_note.is_some());
        assert!(matches!(
            key_action(
                &mut auto_state,
                KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)
            ),
            UiAction::Approve(TuiApprovalChoice::Deny)
        ));
        assert!(matches!(
            key_action(
                &mut auto_state,
                KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL)
            ),
            UiAction::ExecuteControl(ControlAction::Quit)
        ));

        auto_state.on_runtime_event(RuntimeEvent::new(
            "e-dec".into(),
            "System-ApprovalAuthority".into(),
            "approval_decision".into(),
            "runtime/approval_decision".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": approval_id,
                "status": "allowed"
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(auto_state.pending_approval.is_none());
        assert!(auto_state.busy);
        assert_eq!(auto_state.status, "审批已通过 · 继续执行");
        assert!(transcript_text(&auto_state).contains("权限请求已通过。"));

        // 3) In RequestApproval mode, runtime/approval_requested immediately opens the modal.
        let mut manual_state = test_state(Composer::new());
        manual_state.locale = Locale::SimplifiedChinese;
        manual_state.permission_mode = PermissionMode::RequestApproval;
        manual_state.on_runtime_event(approval_req_event());
        assert!(manual_state.pending_approval.is_some());
        assert_eq!(manual_state.status, "等待审批");
    }

    #[tokio::test]
    async fn tasks_and_mind_views_render_studio_header_localized_triggers_and_scroll() {
        let database = TempSqliteDb::new().unwrap();
        let config = AppConfig::default();
        let runtime = MorphzRuntime::builder(config, Arc::new(OfflineTuiClient))
            .database_path(database.path().to_str().unwrap())
            .provider_auth_registry(crate::provider::auth::AuthAdapterRegistry::default())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-default".to_string(),
                title: "Default".to_string(),
                root_context_id: "context-default".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "agent-default".to_string(),
                title: "Default".to_string(),
            })
            .await
            .unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "s".to_string(),
                agent_id: "agent-default".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "main".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut view = session.inspect_context_view().await.unwrap();
        view.active_activations
            .push(crate::memory::ThreadActivationRecord {
                id: "act_live_1".to_string(),
                revision: 1,
                generation: 1,
                agent_id: "agent-default".to_string(),
                context_id: "context-default".to_string(),
                session_id: "s".to_string(),
                initiating_principal_id: None,
                trigger_event_id: "ev_1".to_string(),
                trigger_sequence: 1,
                trigger_kind: "chat/tool_output".to_string(),
                parent_activation_id: None,
                root_turn_id: "turn_1".to_string(),
                context_snapshot_version: None,
                model_alias: None,
                reasoning_effort: None,
                status: crate::memory::ThreadActivationStatus::Running,
                claimed_by: None,
                lease_expires_at: None,
                dialogue_lane_released_at: None,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            });
        view.state.frames.push(crate::context_state::ContextFrame {
            id: "frame_alpha".to_string(),
            body: r#"(frame (subject "Morphz") (goal "Studio TUI"))"#.to_string(),
            sources: vec!["msg_1".to_string()],
            provenance: Default::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        });

        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.set_theme(TuiTheme::Cyan);
        state.update_context(&view);
        state.set_active_view(UiView::Tasks);

        let mut terminal = Terminal::new(TestBackend::new(120, 26)).unwrap();
        let mut task_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                task_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        let compact_tasks: String = task_rows
            .join("\n")
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(compact_tasks.contains("任务与执行"));
        assert!(compact_tasks.contains("大纲"));
        assert!(compact_tasks.contains("详情"));
        assert!(compact_tasks.contains("工具结果续接推理"));
        assert!(!compact_tasks.contains("当前没有可查看的活跃目标"));
        assert!(!compact_tasks.contains('◒') && !compact_tasks.contains('◓'));

        state.set_active_view(UiView::Mind);
        let mut mind_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                mind_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        let compact_mind: String = mind_rows
            .join("\n")
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(compact_mind.contains("共享认知"));
        assert!(compact_mind.contains("帧详情"));
        assert!(compact_mind.contains("压力"));

        for theme_kind in [TuiTheme::System, TuiTheme::NoColor] {
            state.set_theme(theme_kind);
            let mut plain_terminal = Terminal::new(TestBackend::new(120, 26)).unwrap();
            state.set_active_view(UiView::Tasks);
            plain_terminal.draw(|frame| state.render(frame)).unwrap();
            assert!(plain_terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .all(|cell| cell.bg == Color::Reset));
            state.set_active_view(UiView::Mind);
            plain_terminal.draw(|frame| state.render(frame)).unwrap();
            assert!(plain_terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .all(|cell| cell.bg == Color::Reset));
        }
    }

    #[test]
    fn footer_preserves_breathing_room_between_location_and_hints() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.model = "gpt-6.1-sol".to_string();
        state.status = "执行正在求值".to_string();
        state.busy = true;
        state.set_active_view(UiView::Tasks);
        state.focus = UiFocus::Content;

        let mut terminal = Terminal::new(TestBackend::new(108, 1)).unwrap();
        let mut footer_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render_footer(frame, frame.area());
                footer_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        let row = &footer_rows[0];
        let hints_idx = row.find("↑↓").expect("hints present");
        let prefix = &row[..hints_idx];
        assert!(
            prefix.ends_with("  "),
            "expected at least 2 spaces before hints, got footer: {row:?}"
        );
    }

    #[test]
    fn permission_and_theme_shortcuts_support_shift_tab_and_macos_option_keys() {
        let mut state = test_state(Composer::new());
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::BackTab, KeyModifiers::SHIFT)
            ),
            UiAction::ExecuteControl(ControlAction::SetPermissionMode(
                PermissionMode::RequestApproval
            ))
        ));
        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Tab, KeyModifiers::SHIFT)),
            UiAction::ExecuteControl(ControlAction::SetPermissionMode(
                PermissionMode::RequestApproval
            ))
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('s'), KeyModifiers::ALT)
            ),
            UiAction::ExecuteControl(ControlAction::SetPermissionMode(
                PermissionMode::RequestApproval
            ))
        ));
        assert!(state.composer.text().is_empty());

        #[cfg(target_os = "macos")]
        {
            assert!(matches!(
                key_action(
                    &mut state,
                    KeyEvent::new(KeyCode::Char('ß'), KeyModifiers::NONE)
                ),
                UiAction::ExecuteControl(ControlAction::SetPermissionMode(
                    PermissionMode::RequestApproval
                ))
            ));
            assert!(matches!(
                key_action(
                    &mut state,
                    KeyEvent::new(KeyCode::Char('†'), KeyModifiers::NONE)
                ),
                UiAction::ExecuteControl(ControlAction::CycleTheme)
            ));
            assert!(state.composer.text().is_empty());
        }
    }

    #[tokio::test]
    async fn polished_modals_clamp_scroll_show_scrollbars_and_support_narrow_views() {
        let compact = |rows: Vec<String>| -> String {
            rows.join("\n")
                .chars()
                .filter(|ch| !ch.is_whitespace())
                .collect()
        };

        // 1. Info panel: structured tool/status lines, scroll clamp, and scrollbar.
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.set_theme(TuiTheme::Cyan);
        let long_body = std::iter::once(
            "  1. read\njob_1  [运行中]\n  cargo test\n  2026-12-10 00:50:00".to_string(),
        )
        .chain((2..=30).map(|idx| format!("  {idx}. custom_tool_{idx}")))
        .collect::<Vec<_>>()
        .join("\n");
        state.show_info_panel("可用工具 · 30", long_body);
        state.info_scroll = 999;

        let mut terminal = Terminal::new(TestBackend::new(90, 18)).unwrap();
        let mut info_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                info_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        assert!(state.info_scroll < 999);
        assert!(info_rows.join("\n").contains('┃'));
        state.info_scroll = 0;
        terminal
            .draw(|frame| {
                state.render(frame);
                info_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        let info_compact = compact(info_rows);
        assert!(info_compact.contains("读取文件"));
        assert!(info_compact.contains("job_1"));
        assert!(info_compact.contains("运行中"));
        state.info_panel = None;

        // 2. Objectives modal: pill badges, divider between multiple objectives, and scroll clamp.
        for idx in 0..8 {
            let mut obj = test_objective();
            obj.id = format!("obj-{idx}");
            obj.stated_objective = format!("完成子任务 {idx} 并验证性能报告与边界测试。");
            state.objectives.push(obj);
        }
        state.show_objectives = true;
        state.objective_scroll = 999;
        let mut obj_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                obj_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        assert!(state.objective_scroll < 999);
        let obj_text = obj_rows.join("\n");
        assert!(obj_text.contains('┃'));
        assert!(obj_text.contains("────────"));
        state.show_objectives = false;

        // 3. Control palette and Sessions directory scrollbars + load-more hint.
        state.open_control();
        let mut control_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                control_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        assert!(control_rows.join("\n").contains('┃'));
        state.close_control();

        state.set_sessions(
            (0..15)
                .map(|idx| test_session(&format!("sess-{idx:02}"), &format!("会话 {idx:02}"), idx))
                .collect(),
        );
        state.session_next_cursor = Some("cursor-next".to_string());
        state.session_selection = state.sessions.len() - 1;
        state.show_sessions = true;
        let mut session_rows = Vec::new();
        terminal
            .draw(|frame| {
                state.render(frame);
                session_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        assert!(session_rows.join("\n").contains('┃'));
        assert!(compact(session_rows).contains("继续向下滚动加载更多会话"));
        state.show_sessions = false;

        // 4. Narrow Tasks & Mind views show the Studio header.
        let database = TempSqliteDb::new().unwrap();
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineTuiClient))
            .database_path(database.path().to_str().unwrap())
            .provider_auth_registry(crate::provider::auth::AuthAdapterRegistry::default())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-default".to_string(),
                title: "Default".to_string(),
                root_context_id: "context-default".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "agent-default".to_string(),
                title: "Default".to_string(),
            })
            .await
            .unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "s".to_string(),
                agent_id: "agent-default".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "main".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let view = session.inspect_context_view().await.unwrap();
        state.update_context(&view);

        let mut narrow_terminal = Terminal::new(TestBackend::new(80, 16)).unwrap();
        state.set_active_view(UiView::Tasks);
        let mut narrow_task_rows = Vec::new();
        narrow_terminal
            .draw(|frame| {
                state.render(frame);
                narrow_task_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        assert!(compact(narrow_task_rows).contains("任务与执行"));

        state.set_active_view(UiView::Mind);
        let mut narrow_mind_rows = Vec::new();
        narrow_terminal
            .draw(|frame| {
                state.render(frame);
                narrow_mind_rows = format_buffer_rows(frame.buffer_mut());
            })
            .unwrap();
        assert!(compact(narrow_mind_rows).contains("共享认知"));

        // 5. System & NoColor never paint non-Reset backgrounds across polished modals & narrow views.
        for theme_kind in [TuiTheme::System, TuiTheme::NoColor] {
            state.set_theme(theme_kind);
            let mut plain_term = Terminal::new(TestBackend::new(80, 18)).unwrap();
            state.set_active_view(UiView::Tasks);
            plain_term.draw(|frame| state.render(frame)).unwrap();
            assert!(plain_term
                .backend()
                .buffer()
                .content()
                .iter()
                .all(|cell| cell.bg == Color::Reset));

            state.set_active_view(UiView::Conversation);
            state.show_objectives = true;
            plain_term.draw(|frame| state.render(frame)).unwrap();
            assert!(plain_term
                .backend()
                .buffer()
                .content()
                .iter()
                .all(|cell| cell.bg == Color::Reset));
            state.show_objectives = false;

            state.show_info_panel("可用工具 · 30", "  1. read\njob_1  [运行中]\n  detail");
            plain_term.draw(|frame| state.render(frame)).unwrap();
            assert!(plain_term
                .backend()
                .buffer()
                .content()
                .iter()
                .all(|cell| cell.bg == Color::Reset));
            state.info_panel = None;
        }
    }

    #[test]
    fn tui_event_relevance_ignores_unrelated_sessions_and_contexts() {
        let state = test_state(Composer::new());
        let unrelated = RuntimeEvent::new(
            "e-other".into(),
            "User".into(),
            "message".into(),
            "chat/reply".into(),
            serde_json::json!({
                "session_id": "other-session",
                "context_id": "other-context",
                "text": "hello",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert_eq!(tui_event_relevance(&state, &unrelated), (false, false));

        let same_session = RuntimeEvent::new(
            "e-same".into(),
            "User".into(),
            "message".into(),
            "chat/reply".into(),
            serde_json::json!({
                "session_id": "s",
                "text": "hi",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert_eq!(tui_event_relevance(&state, &same_session), (true, true));

        let same_context = RuntimeEvent::new(
            "e-ctx".into(),
            "System".into(),
            "objective".into(),
            "objective/updated".into(),
            serde_json::json!({
                "context_id": "context-default",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert_eq!(tui_event_relevance(&state, &same_context), (false, true));
    }

    #[tokio::test]
    async fn switch_tui_session_returns_history_and_submit_prompt_failure_restores_draft() {
        let database = TempSqliteDb::new().unwrap();
        let mut config = AppConfig::default();
        config.llm.model = "model-a".to_string();
        let runtime = MorphzRuntime::builder(config, Arc::new(OfflineTuiClient))
            .database_path(database.path().to_str().unwrap())
            .provider_auth_registry(crate::provider::auth::AuthAdapterRegistry::default())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-default".to_string(),
                title: "Default".to_string(),
                root_context_id: "context-default".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "agent-default".to_string(),
                title: "Default".to_string(),
            })
            .await
            .unwrap();
        let mut s1 = runtime
            .ensure_session(NewSession {
                id: "s1".to_string(),
                agent_id: "agent-default".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "Session 1".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let s2 = runtime
            .ensure_session(NewSession {
                id: "s2".to_string(),
                agent_id: "agent-default".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "Session 2".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let receipt = s2.send("hello from s2", "User", None).await.unwrap();

        let mut state = UiState::new(&runtime, &s1);
        let switched = switch_tui_session(&runtime, &mut s1, &mut state, "s2")
            .await
            .unwrap()
            .expect("switch should return history");
        assert_eq!(s1.id(), "s2");
        assert!(switched.iter().any(|item| item.id == receipt.event_id));
        assert!(transcript_text(&state).contains("hello from s2"));

        // Failing submit_prompt restores draft, preserves pending_harness, does not push ghost user entry, and keeps concurrent busy.
        let missing_handle = runtime.session("nonexistent-session");
        state.live_attempts.insert(
            "a1".to_string(),
            LiveAttempt::new("act1".to_string(), "dialogue_turn".to_string()),
        );
        state.busy = true;
        let mut pending_harness = Some(crate::harness::ExactHarnessRef {
            id: "h1".to_string(),
            version: "1".to_string(),
        });
        submit_prompt(
            &runtime,
            &missing_handle,
            &mut state,
            "lost draft check".to_string(),
            &mut pending_harness,
            None,
        )
        .await;
        assert!(pending_harness.is_some());
        assert_eq!(state.composer.text(), "lost draft check");
        assert!(state.busy);
        assert!(!state
            .entries
            .iter()
            .any(|e| e.kind == EntryKind::User && e.body == "lost draft check"));
    }

    #[test]
    fn approval_available_scopes_restricts_buttons_and_keys_and_ctrl_c_works_in_modals() {
        let mut state = test_state(Composer::new());
        let mut approval = PendingApproval::simple("app-1", "Run rm", "thread");
        approval.available_scopes = vec![ApprovalScope::Once, ApprovalScope::Thread];
        state.pending_approval = Some(approval);
        state.busy = true;

        let mut terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let screen: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(screen.contains("[1]"));
        assert!(screen.contains("[t]"));
        assert!(!screen.contains("[o]"));
        assert!(!screen.contains("[s]"));

        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('o'), KeyModifiers::NONE)
            ),
            UiAction::None
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('s'), KeyModifiers::NONE)
            ),
            UiAction::None
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('t'), KeyModifiers::NONE)
            ),
            UiAction::Approve(TuiApprovalChoice::Thread)
        ));

        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(matches!(
            key_action(&mut state, ctrl_c),
            UiAction::ExecuteControl(ControlAction::CancelEvaluation)
        ));

        state.pending_approval = None;
        state.busy = false;
        state.show_help = true;
        assert!(matches!(
            key_action(&mut state, ctrl_c),
            UiAction::ExecuteControl(ControlAction::Quit)
        ));
        state.show_help = false;
        state.show_control = true;
        assert!(matches!(
            key_action(&mut state, ctrl_c),
            UiAction::ExecuteControl(ControlAction::Quit)
        ));
    }

    #[test]
    fn live_stream_recovery_external_user_dedup_esc_reset_and_execution_isolation() {
        let mut state = test_state(Composer::new());

        // Missing Started recovers from TextDelta + ToolCallStarted.
        state.on_runtime_event(stream_runtime_event(
            "att-miss",
            "act-miss",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "partial".to_string(),
            },
        ));
        state.on_runtime_event(stream_runtime_event(
            "att-miss",
            "act-miss",
            "dialogue_turn",
            ModelStreamEvent::ToolCallStarted {
                index: 0,
                id: "call-1".to_string(),
                name: "read".to_string(),
            },
        ));
        assert!(state.busy);
        assert_eq!(state.live_attempts["att-miss"].text, "partial");

        // execution thread tool_output never overwrites primary status.
        state.status = "thinking".to_string();
        state.on_runtime_event(RuntimeEvent::new(
            "e-exec".into(),
            "System".into(),
            "tool_output".into(),
            "chat/tool_output".into(),
            serde_json::json!({
                "session_id": "s",
                "thread_kind": "execution",
                "tool_name": "exec",
                "text": "{}"
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert_eq!(state.status, "thinking");

        // Esc cancel arming resets cleanly when turn completes.
        state.cancel_confirmation_armed = true;
        state.on_runtime_event(terminal_runtime_event(
            "chat/reply",
            "att-miss",
            "act-miss",
            "done",
        ));
        assert!(!state.busy);
        assert!(!state.cancel_confirmation_armed);

        // External chat/user_message appears live and deduplicates by client_message_id.
        let msg = RuntimeEvent::new(
            "e-u1".into(),
            "User".into(),
            "message".into(),
            "chat/user_message".into(),
            serde_json::json!({
                "session_id": "s",
                "client_message_id": "cm-1",
                "text": "from dashboard"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        state.on_runtime_event(msg.clone());
        state.on_runtime_event(msg);
        assert_eq!(
            state
                .entries
                .iter()
                .filter(|e| e.kind == EntryKind::User && e.body == "from dashboard")
                .count(),
            1
        );
        assert!(state.busy);
    }

    #[test]
    fn composer_editing_modifier_filtering_scrolling_and_transcript_trim_adjust_scroll() {
        let mut composer = Composer::new();
        composer.insert_str("line1\r\nline2\rline3\x07!");
        assert_eq!(composer.text(), "line1\nline2\nline3!");

        let mut state = test_state(composer);
        state.on_runtime_event(terminal_runtime_event("chat/reply", "a", "act", "ok"));
        state.busy = false;
        assert_eq!(state.composer.row_col().0, 2);
        key_action(&mut state, KeyEvent::new(KeyCode::Up, KeyModifiers::NONE));
        assert_eq!(state.composer.row_col().0, 1);
        key_action(&mut state, KeyEvent::new(KeyCode::Down, KeyModifiers::NONE));
        assert_eq!(state.composer.row_col().0, 2);

        // ALT and SUPER modified chars do not leak into Composer.
        let before = state.composer.text();
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('x'), KeyModifiers::ALT),
        );
        key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('c'), KeyModifiers::SUPER),
        );
        assert_eq!(state.composer.text(), before);

        // >5 lines and long lines keep cursor inside composer area and horizontally scrolled.
        state.composer.clear();
        state
            .composer
            .insert_str("l1\nl2\nl3\nl4\nl5\nl6_0123456789012345678901234567890123456789");
        let mut terminal = Terminal::new(TestBackend::new(40, 16)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let pos = terminal.backend().cursor_position();
        assert!(pos.x < 40);
        assert!(pos.y < 16);

        // Sessions mouse wheel triggers LoadMoreSessions at list end.
        state.show_sessions = true;
        state.sessions = vec![test_session("s1", "One", 0)];
        state.session_selection = 0;
        state.session_next_cursor = Some("cursor-2".to_string());
        assert!(matches!(
            state.handle_mouse_event(MouseEvent {
                kind: MouseEventKind::ScrollDown,
                column: 10,
                row: 10,
                modifiers: KeyModifiers::NONE,
            }),
            UiAction::LoadMoreSessions(1)
        ));
        state.show_sessions = false;

        // Trimming >500 entries adjusts scroll while follow_tail is false.
        state.entries.clear();
        state.follow_tail = false;
        state.scroll = 300;
        for i in 0..501 {
            state.push(EntryKind::System, format!("msg {i}"));
        }
        assert_eq!(state.entries.len(), 401);
        assert!(state.scroll < 300);
    }

    #[test]
    fn recent_event_ids_ignores_unrelated_sessions_and_ephemeral_streams() {
        let mut state = test_state(Composer::new());
        let mut recent = RecentTuiEventIds::default();

        // Event belonging to another session must not poison `recent`.
        let mut other_session = RuntimeEvent::new(
            "evt-other".into(),
            "User".into(),
            "message".into(),
            "chat/user_message".into(),
            serde_json::json!({
                "session_id": "other-session",
                "text": "from other"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        other_session.sequence = Some(99);
        assert!(!accept_live_runtime_event(
            &mut recent,
            &state,
            &other_session
        ));
        assert!(!recent.ids.contains("evt-other"));

        // Ephemeral streaming chunk (`sequence == None`) must not fill/evict `recent`.
        let stream_chunk = RuntimeEvent::new(
            "chunk-1".into(),
            "Runtime".into(),
            "model_stream".into(),
            "runtime/model_stream".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "a1",
                "activation_id": "act1",
                "thread_kind": "dialogue_turn",
                "stream": { "type": "delta", "delta": "hi" }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(accept_live_runtime_event(
            &mut recent,
            &state,
            &stream_chunk
        ));
        assert!(!recent.ids.contains("chunk-1"));

        // Durable event for active session deduplicates via `recent`.
        let mut durable = terminal_runtime_event("chat/reply", "a1", "act1", "ok");
        durable.sequence = Some(42);
        assert!(accept_live_runtime_event(&mut recent, &state, &durable));
        assert!(!accept_live_runtime_event(&mut recent, &state, &durable));

        recent.clear();
        assert!(recent.ids.is_empty());

        // Switching to `other-session` later can still ingest `evt-other`.
        state.session_id = "other-session".to_string();
        assert!(accept_live_runtime_event(
            &mut recent,
            &state,
            &other_session
        ));

        // Pagination helper continues only on full page with cursor progress.
        assert!(durable_delta_has_more(
            TUI_DURABLE_EVENT_PAGE_LIMIT,
            10,
            20,
            TUI_DURABLE_EVENT_PAGE_LIMIT
        ));
        assert!(!durable_delta_has_more(
            TUI_DURABLE_EVENT_PAGE_LIMIT,
            20,
            20,
            TUI_DURABLE_EVENT_PAGE_LIMIT
        ));
        assert!(!durable_delta_has_more(
            12,
            10,
            20,
            TUI_DURABLE_EVENT_PAGE_LIMIT
        ));
    }

    #[test]
    fn chat_steering_renders_in_history_and_live_with_dedup() {
        let mut state = test_state(Composer::new());
        state.begin_request_with_source("local steering", Some("cm-local".to_string()));
        let mut local_steering = RuntimeEvent::new(
            "e-steer-local".into(),
            "User".into(),
            "message".into(),
            "chat/steering".into(),
            serde_json::json!({
                "session_id": "s",
                "client_message_id": "cm-local",
                "text": "local steering"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        local_steering.sequence = Some(1);
        state.on_runtime_event(local_steering.clone());
        assert_eq!(
            state
                .entries
                .iter()
                .filter(|e| e.kind == EntryKind::User && e.body == "local steering")
                .count(),
            1
        );

        let remote_steering = RuntimeEvent::new(
            "e-steer-remote".into(),
            "User".into(),
            "message".into(),
            "chat/steering".into(),
            serde_json::json!({
                "session_id": "s",
                "client_message_id": "cm-remote",
                "text": "from web steering"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        state.on_runtime_event(remote_steering.clone());
        assert_eq!(
            state
                .entries
                .iter()
                .filter(|e| e.kind == EntryKind::User && e.body == "from web steering")
                .count(),
            1
        );

        let mut restored = test_state(Composer::new());
        restored.ingest_history(&local_steering);
        restored.ingest_history(&remote_steering);
        assert_eq!(restored.entries.len(), 2);
        assert_eq!(restored.entries[0].kind, EntryKind::User);
        assert_eq!(restored.entries[1].body, "from web steering");
    }

    #[test]
    fn assistant_call_on_execution_thread_does_not_clobber_main_status() {
        let mut state = test_state(Composer::new());
        state.locale = Locale::SimplifiedChinese;
        state.busy = false;
        state.status = "就绪".to_string();

        let exec_call = RuntimeEvent::new(
            "call-exec".into(),
            "Runtime".into(),
            "agent_call".into(),
            "chat/assistant_call".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "exec-att",
                "activation_id": "exec-act",
                "thread_kind": "execution",
                "tool_calls": [{ "name": "shell" }]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        state.on_runtime_event(exec_call);
        assert!(!state.busy);
        assert_eq!(state.status, "就绪");
    }

    #[test]
    fn key_repeat_does_not_confirm_cancel_approvals_or_toggles_but_allows_editing() {
        // 1. Esc repeat while armed does not cancel or disarm.
        let mut state = test_state(Composer::new());
        state.busy = true;
        let esc_press = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        let esc_repeat =
            KeyEvent::new_with_kind(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Repeat);
        assert!(matches!(key_action(&mut state, esc_press), UiAction::None));
        assert!(state.cancel_confirmation_armed);
        assert!(matches!(key_action(&mut state, esc_repeat), UiAction::None));
        assert!(state.cancel_confirmation_armed);
        assert!(matches!(
            key_action(&mut state, esc_press),
            UiAction::ExecuteControl(ControlAction::CancelEvaluation)
        ));

        // 2. Approval decisions ignore key repeat.
        state.pending_approval = Some(PendingApproval::simple("a1", "Run check", "once"));
        let approve_repeat =
            KeyEvent::new_with_kind(KeyCode::Char('1'), KeyModifiers::NONE, KeyEventKind::Repeat);
        assert!(matches!(
            key_action(&mut state, approve_repeat),
            UiAction::None
        ));
        state.pending_approval = None;

        // 3. View toggle ignores repeat, while Composer char/backspace repeat still works.
        let ctrl_t_repeat = KeyEvent::new_with_kind(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
            KeyEventKind::Repeat,
        );
        assert!(matches!(
            key_action(&mut state, ctrl_t_repeat),
            UiAction::None
        ));
        assert_eq!(state.active_view, UiView::Conversation);

        let a_repeat =
            KeyEvent::new_with_kind(KeyCode::Char('a'), KeyModifiers::NONE, KeyEventKind::Repeat);
        key_action(&mut state, a_repeat);
        key_action(&mut state, a_repeat);
        assert_eq!(state.composer.text(), "aa");
    }

    #[test]
    fn composer_cjk_horizontal_scroll_tab_expansion_and_control_input_scroll() {
        let mut composer = Composer::new();
        composer.insert_str("a\tb");
        assert_eq!(composer.text(), "a    b");

        let mut state = test_state(Composer::new());
        // At width 14: content margin=1 => box width=12; border(2)+padding(2) => inner.x=3, inner.width=8;
        // prefix "❯ "=2 => text_cols=6.
        // A cursor at column 12 scrolls past four double-width characters, not half a character at column 7.
        // The cursor follows the two visible characters: inner.x(3) + prefix(2) + (12 - 8) = 9.
        state.composer.insert_str("一二三四五六");
        let mut narrow = Terminal::new(TestBackend::new(14, 16)).unwrap();
        narrow.draw(|frame| state.render(frame)).unwrap();
        let narrow_screen: String = narrow
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(narrow_screen.contains('五'));
        assert!(narrow_screen.contains('六'));
        assert!(!narrow_screen.contains('四'));
        let pos = narrow.backend().cursor_position();
        assert_eq!(pos.x, 9);

        // Control search input horizontal scroll keeps cursor bounded and visible query shifted.
        state.open_control();
        state
            .control_input
            .insert_str("abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz");
        let mut terminal = Terminal::new(TestBackend::new(40, 16)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let control_screen: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(control_screen.contains("xyz"));
        assert!(!control_screen.contains("abcdef"));
        let cpos = terminal.backend().cursor_position();
        assert!(cpos.x < 40);
    }

    #[test]
    fn split_cards_left_outline_scrolls_by_wrapped_visual_rows() {
        let mut state = test_state(Composer::new());
        let mut objs = Vec::new();
        for i in 0..8 {
            let mut obj = test_objective();
            obj.id = format!("obj-{i}");
            obj.stated_objective = format!("Objective {i}");
            obj.wait_condition = Some(ObjectiveWaitCondition::ToolTask {
                task_id: format!("task_wrapping_id_01234_{i}"),
            });
            objs.push(obj);
        }
        state.objectives = objs;
        state.selected_objective_id = Some("obj-7".to_string());
        state.set_active_view(UiView::Tasks);

        // Total terminal height 20 => chunks[0] height 16 (>= 16) => render_split_cards path.
        let mut terminal = Terminal::new(TestBackend::new(96, 20)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();
        let screen: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(screen.contains("▌"));
        assert!(screen.contains("Objective 7"));
    }

    #[test]
    fn round3_approval_modal_rejects_modifiers_scrolls_and_saturates_huge_height() {
        let mut state = test_state(Composer::new());
        let long_text = (0..40)
            .map(|i| format!("Line {i}: verify command permission scope and sandbox policy"))
            .collect::<Vec<_>>()
            .join("\n");
        state.pending_approval = Some(PendingApproval::simple("app-r3", long_text, "thread"));

        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL)
            ),
            UiAction::None
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('o'), KeyModifiers::ALT)
            ),
            UiAction::None
        ));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('s'), KeyModifiers::SUPER)
            ),
            UiAction::None
        ));
        assert_eq!(state.approval_scroll, 0);
        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)),
            UiAction::None
        ));
        assert_eq!(state.approval_scroll, 1);

        let huge_text = vec!["1234567890".repeat(20); 4000].join("\n");
        state.pending_approval = Some(PendingApproval::simple("app-huge", huge_text, "once"));
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();

        state.pending_approval = Some(PendingApproval::simple("app-ok", "Allow?", "thread"));
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('t'), KeyModifiers::NONE)
            ),
            UiAction::Approve(TuiApprovalChoice::Thread)
        ));
    }

    #[test]
    fn round3_help_modal_scrolls_with_keys_and_mouse_wheel() {
        let mut state = test_state(Composer::new());
        state.show_help = true;
        let mut terminal = Terminal::new(TestBackend::new(80, 14)).unwrap();
        terminal.draw(|frame| state.render(frame)).unwrap();

        assert_eq!(state.help_scroll, 0);
        assert!(matches!(
            key_action(&mut state, KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)),
            UiAction::None
        ));
        assert_eq!(state.help_scroll, 1);

        let wheel_down = MouseEvent {
            kind: MouseEventKind::ScrollDown,
            column: 40,
            row: 7,
            modifiers: KeyModifiers::NONE,
        };
        state.handle_mouse_event(wheel_down);
        assert!(state.help_scroll > 1);
    }

    #[test]
    fn round3_runtime_lifecycle_topics_update_busy_and_reject_stale_streams() {
        let mut state = test_state(Composer::new());

        // Start a causal turn, then settle it cleanly with runtime/thread_cancelled.
        state.on_runtime_event(stream_runtime_event(
            "att-1",
            "act-1",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        assert!(state.busy);

        let cancelled = RuntimeEvent::new(
            "evt-cancel-1".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "runtime/thread_cancelled".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "att-1",
                "activation_id": "act-1",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        state.on_runtime_event(cancelled);
        assert!(!state.busy);
        assert!(state.live_attempts.is_empty());

        // A stale late stream delta sharing the settled attempt_id/activation_id must not resurrect live_attempts.
        let stale_delta = stream_runtime_event(
            "att-1",
            "act-1",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "stale".to_string(),
            },
        );
        state.on_runtime_event(stale_delta);
        assert!(!state.busy);
        assert!(state.live_attempts.is_empty());

        // Parallel retry attempt stays intact when earlier attempt is removed via terminal state.
        state.on_runtime_event(stream_runtime_event(
            "att-a",
            "act-shared",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        state.on_runtime_event(stream_runtime_event(
            "att-b",
            "act-shared",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        let attempt_terminal = RuntimeEvent::new(
            "evt-att-a-done".to_string(),
            "Runtime".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "att-a",
                "activation_id": "act-shared",
                "state": "cancelled",
                "terminal": true,
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        state.on_runtime_event(attempt_terminal);
        assert!(state.busy);
        assert_eq!(state.live_attempts.len(), 1);
        assert!(state.live_attempts.contains_key("att-b"));

        // Waiting, permission policy change, and chat/runtime_error history ingestion.
        state.on_runtime_event(RuntimeEvent::new(
            "evt-wait-input".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "runtime/user_input_requested".to_string(),
            serde_json::json!({
                "session_id": "s",
                "questions": [{ "question": "Enter token" }]
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state
            .entries
            .iter()
            .any(|e| matches!(e.kind, EntryKind::Assistant) && e.body.contains("Enter token")));
        assert!(!state.status.is_empty());

        state.on_runtime_event(RuntimeEvent::new(
            "evt-policy".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "runtime/session_permission_policy_changed".to_string(),
            serde_json::json!({
                "session_id": "s",
                "permission_mode": "auto_review",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert_eq!(state.permission_mode, PermissionMode::AutoReview);

        state.ingest_history(&RuntimeEvent::new(
            "evt-runtime-err".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "chat/runtime_error".to_string(),
            serde_json::json!({
                "session_id": "s",
                "error": "provider failed cleanly",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state
            .entries
            .iter()
            .any(|e| matches!(e.kind, EntryKind::Error)
                && e.body.contains("provider failed cleanly")));

        // pending_approval keeps busy = true even without live attempts.
        state.live_attempts.clear();
        state.pending_approval = Some(PendingApproval::simple("app-keep", "Allow?", "once"));
        state.refresh_busy_from_live_attempts();
        assert!(state.busy);
    }

    #[test]
    fn round3_relevance_keys_scroll_and_display_slice_regressions() {
        let mut state = test_state(Composer::new());

        let tx_event = RuntimeEvent::new(
            "evt-tx".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "chat/context_tx_committed".to_string(),
            serde_json::Map::new(),
        );
        assert_eq!(tui_event_relevance(&state, &tx_event), (false, true));

        let delegate_event = RuntimeEvent::new(
            "evt-del".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "chat/delegate".to_string(),
            serde_json::Map::new(),
        );
        assert_eq!(tui_event_relevance(&state, &delegate_event), (false, true));

        // CapsLock uppercase Ctrl+O opens Objectives.
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('O'), KeyModifiers::CONTROL)
            ),
            UiAction::ExecuteControl(ControlAction::ShowObjectives)
        ));
        state.close_nonapproval_overlays();

        // `?` opens Help when focus is Content.
        state.focus = UiFocus::Content;
        assert!(matches!(
            key_action(
                &mut state,
                KeyEvent::new(KeyCode::Char('?'), KeyModifiers::NONE)
            ),
            UiAction::ExecuteControl(ControlAction::ShowHelp)
        ));
        state.close_nonapproval_overlays();

        // Bare 'ß' is a macOS Option+S fallback only without negotiated
        // keyboard enhancement. Elsewhere it is ordinary Unicode input.
        let prev_mode = state.permission_mode;
        assert_eq!(prev_mode, PermissionMode::AutoReview);
        state.keyboard_enhancement_enabled = true;
        let enhanced = key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('ß'), KeyModifiers::NONE),
        );
        assert!(!matches!(
            enhanced,
            UiAction::ExecuteControl(ControlAction::SetPermissionMode(_))
        ));
        assert_eq!(state.permission_mode, prev_mode);
        state.keyboard_enhancement_enabled = false;
        let legacy = key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('ß'), KeyModifiers::NONE),
        );
        assert_eq!(
            matches!(
                legacy,
                UiAction::ExecuteControl(ControlAction::SetPermissionMode(
                    PermissionMode::RequestApproval
                ))
            ),
            cfg!(target_os = "macos")
        );

        // Ctrl+5 is recognized as shell escape key alongside Ctrl+].
        assert!(is_shell_escape_key(KeyEvent::new(
            KeyCode::Char('5'),
            KeyModifiers::CONTROL
        )));
        assert!(is_shell_escape_key(KeyEvent::new(
            KeyCode::Char(']'),
            KeyModifiers::CONTROL
        )));

        // Narrow 1-item Tasks PageDown scrolls view_scroll.
        state.set_active_view(UiView::Tasks);
        state.objectives = vec![test_objective()];
        state.focus = UiFocus::Content;
        let _ = key_action(
            &mut state,
            KeyEvent::new(KeyCode::PageDown, KeyModifiers::NONE),
        );
        assert!(state.view_scroll > 0);

        // Display slicing must preserve trailing 2-col wide char inside max_width = 2.
        let (sliced, _) = slice_display_window_with_offset("a一", 2, 2);
        assert_eq!(sliced, "一");
    }

    #[test]
    fn round4_eventbus_dedup_retry_continuation_internal_visibility_and_thread_cancel() {
        let mut state = test_state(Composer::new());
        let mut recent = RecentTuiEventIds::default();

        // 1) Durable event arriving via live EventBus with `sequence == None` must enter `recent`
        // so the subsequent DB durable read with `sequence == Some(seq)` does NOT duplicate it.
        let mut live_reply =
            terminal_runtime_event("chat/reply", "act-live", "act-live", "hello once");
        live_reply.id = "evt-live-1".to_string();
        live_reply.sequence = None;
        assert!(accept_live_runtime_event(&mut recent, &state, &live_reply));
        assert!(!recent.insert("evt-live-1".to_string()));
        // Ephemeral model_stream still bypasses `recent`.
        let ephemeral =
            stream_runtime_event("att-e", "act-e", "dialogue_turn", ModelStreamEvent::Started);
        assert!(accept_live_runtime_event(&mut recent, &state, &ephemeral));
        assert!(!recent.ids.contains(&ephemeral.id));

        // 2) Attempt-0 shares ID with Activation (`act-retry`), then continues as `act-retry_response_retry_1`.
        state.on_runtime_event(stream_runtime_event(
            "act-retry",
            "act-retry",
            "dialogue_turn",
            ModelStreamEvent::Started,
        ));
        // `model_attempt_state(state="completed", terminal=true)` keeps busy & draft intact until commit.
        state.on_runtime_event(RuntimeEvent::new(
            "evt-completed".to_string(),
            "Runtime".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "act-retry",
                "activation_id": "act-retry",
                "state": "completed",
                "terminal": true,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.busy);
        assert!(state.live_attempts.contains_key("act-retry"));

        // Continuation (`state="continued"`) settles only Attempt-0, NOT `act-retry` Activation!
        state.on_runtime_event(RuntimeEvent::new(
            "evt-continued".to_string(),
            "Runtime".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "act-retry",
                "activation_id": "act-retry",
                "state": "continued",
                "terminal": true,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.busy);

        // Retry Attempt-1 under same Activation streams without being dropped!
        state.on_runtime_event(stream_runtime_event(
            "act-retry_response_retry_1",
            "act-retry",
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "retry stream ok".to_string(),
            },
        ));
        assert_eq!(
            state
                .live_attempts
                .get("act-retry_response_retry_1")
                .map(|a| a.text.as_str()),
            Some("retry stream ok")
        );

        // 3) Inline `infer` with `model_output_visibility == "internal"` must never leak into live_attempts or entries.
        let before_entries = state.entries.len();
        state.on_runtime_event(RuntimeEvent::new(
            "evt-internal-stream".to_string(),
            "Model-Provider".to_string(),
            "runtime_ephemeral".to_string(),
            "runtime/model_stream".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "infer-1_round_1",
                "activation_id": "act-retry",
                "thread_kind": "dialogue_turn",
                "model_output_visibility": "internal",
                "stream": ModelStreamEvent::TextDelta { text: "{\"secret_json\":true}".to_string() },
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        state.on_runtime_event(RuntimeEvent::new(
            "evt-internal-reason".to_string(),
            "Model-Provider".to_string(),
            "runtime_control".to_string(),
            "runtime/model_reasoning_summary".to_string(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "infer-1_round_1",
                "thread_kind": "dialogue_turn",
                "model_output_visibility": "internal",
                "text": "internal infer reasoning",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!state.live_attempts.contains_key("infer-1_round_1"));
        assert_eq!(state.entries.len(), before_entries);

        // 4) Scoped `runtime/thread_cancelled` clears only its `thread_id`, keeping parallel threads alive.
        state.live_attempts.clear();
        for (att, tid) in [("att-t1", "thread-1"), ("att-t2", "thread-2")] {
            state.on_runtime_event(RuntimeEvent::new(
                format!("stream-{att}"),
                "Model-Provider".to_string(),
                "runtime_ephemeral".to_string(),
                "runtime/model_stream".to_string(),
                serde_json::json!({
                    "session_id": "s",
                    "attempt_id": att,
                    "activation_id": att,
                    "thread_id": tid,
                    "thread_kind": "dialogue_turn",
                    "stream": ModelStreamEvent::Started,
                })
                .as_object()
                .unwrap()
                .clone(),
            ));
        }
        state.on_runtime_event(RuntimeEvent::new(
            "evt-cancel-t1".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "runtime/thread_cancelled".to_string(),
            serde_json::json!({
                "session_id": "s",
                "thread_id": "thread-1",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!state.live_attempts.contains_key("att-t1"));
        assert!(state.live_attempts.contains_key("att-t2"));
        assert!(state.busy);

        // 5) `chat/progress` with `disposition: "provider_wait"` sets wait status cleanly.
        state.live_attempts.clear();
        state.on_runtime_event(RuntimeEvent::new(
            "evt-pw".to_string(),
            "Runtime".to_string(),
            "agent_call".to_string(),
            "chat/progress".to_string(),
            serde_json::json!({
                "session_id": "s",
                "disposition": "provider_wait",
                "retry_after_secs": 12,
                "text": "Rate limited",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.status.contains("12"));
    }

    #[test]
    fn round4_scroll_slice_composer_graphemes_custom_approval_and_cancel_arm_regressions() {
        // 1) `slice_display_window_with_offset` must return empty string for short lines under scroll_x > len.
        assert_eq!(
            slice_display_window_with_offset("hello", 51, 50),
            (String::new(), 5)
        );

        // 2) Composer grapheme cluster editing and display column tracking.
        let mut composer = Composer::new();
        composer.insert_str("a👨‍👩‍👧e\u{0301}");
        assert_eq!(composer.row_col(), (0, 4));
        composer.move_left();
        assert_eq!(composer.row_col(), (0, 3));
        composer.move_left();
        assert_eq!(composer.row_col(), (0, 1));
        composer.backspace();
        assert_eq!(composer.text(), "👨‍👩‍👧e\u{0301}");

        // 3) Narrow Tasks selection keeps `view_scroll` when `last_split_left_area` is None.
        let mut state = test_state(Composer::new());
        let mut obj1 = test_objective();
        obj1.id = "o1".to_string();
        let mut obj2 = test_objective();
        obj2.id = "o2".to_string();
        state.objectives = vec![obj1, obj2];
        state.selected_objective_id = Some("o1".to_string());
        state.last_split_left_area = None;
        state.view_scroll = 9;
        state.move_objective_selection(1);
        assert_eq!(state.selected_objective_id.as_deref(), Some("o2"));
        assert_eq!(state.view_scroll, 9);

        // 4) Custom permission mode defers human modal on missing/pending_auto status.
        state.permission_mode = PermissionMode::Custom;
        state.on_runtime_event(RuntimeEvent::new(
            "evt-app-custom".to_string(),
            "System-ApprovalAuthority".to_string(),
            "approval_requested".to_string(),
            "runtime/approval_requested".to_string(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": "app-custom-1",
                "text": "Run check",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.pending_approval.is_none());
        assert!(state.auto_reviewing_approvals.contains_key("app-custom-1"));

        // 5) Opening overlay disarms `cancel_confirmation_armed`.
        state.busy = true;
        let _ = key_action(&mut state, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert!(state.cancel_confirmation_armed);
        let _ = key_action(
            &mut state,
            KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL),
        );
        assert!(!state.cancel_confirmation_armed);
    }

    #[test]
    fn round5_live_attempts_internal_visibility_wrapping_and_cursor_regressions() {
        // 1) `completed` settles via `resolve_completed_attempts_for` on next attempt start,
        // and steering-yield `completed` & internal errors clear `live_attempts` immediately.
        let mut state = test_state(Composer::new());
        state.on_model_stream_with_thread(
            "att-empty",
            "act-empty",
            Some("t1"),
            "dialogue_turn",
            ModelStreamEvent::Started,
        );
        state.on_runtime_event(RuntimeEvent::new(
            "evt-empty-comp".into(),
            "Runtime".into(),
            "model_attempt_state".into(),
            "runtime/model_attempt_state".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "att-empty",
                "activation_id": "act-empty",
                "terminal": true,
                "state": "completed",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state
            .live_attempts
            .get("att-empty")
            .is_some_and(|a| a.completed));
        state.on_model_stream_with_thread(
            "att-next",
            "act-empty",
            Some("t1"),
            "dialogue_turn",
            ModelStreamEvent::Started,
        );
        assert!(!state.live_attempts.contains_key("att-empty"));
        assert!(state.live_attempts.contains_key("att-next"));
        state.live_attempts.clear();
        state.refresh_busy_from_live_attempts();
        assert!(!state.busy);

        state.on_model_stream_with_thread(
            "att-yield",
            "act-yield",
            Some("t1"),
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "partial draft".into(),
            },
        );
        state.on_runtime_event(RuntimeEvent::new(
            "evt-yield-comp".into(),
            "Runtime".into(),
            "model_attempt_state".into(),
            "runtime/model_attempt_state".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "att-yield",
                "activation_id": "act-yield",
                "terminal": true,
                "state": "completed",
                "detail": "Public draft preserved; unadmitted actions yielded to directed input",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.live_attempts.is_empty());

        for origin in ["runtime_persistence", "runtime_internal", "input_rejected"] {
            let aid = format!("att-{origin}");
            state.on_model_stream_with_thread(
                &aid,
                &aid,
                Some("t1"),
                "dialogue_turn",
                ModelStreamEvent::Started,
            );
            state.on_runtime_event(RuntimeEvent::new(
                format!("evt-{origin}"),
                "Runtime".into(),
                "model_attempt_state".into(),
                "runtime/model_attempt_state".into(),
                serde_json::json!({
                    "session_id": "s",
                    "attempt_id": aid,
                    "activation_id": aid,
                    "terminal": true,
                    "state": origin,
                })
                .as_object()
                .unwrap()
                .clone(),
            ));
            assert!(state.live_attempts.is_empty());
            assert!(!state.busy);
        }

        // 2) `provider_wait` clears causal `live_attempts` without blocking future retry attempts on the same activation.
        state.on_model_stream_with_thread(
            "att-retry-1",
            "act-retry-same",
            Some("t1"),
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "first".into(),
            },
        );
        state.on_runtime_event(RuntimeEvent::new(
            "evt-wait".into(),
            "Runtime".into(),
            "agent_call".into(),
            "runtime/provider_wait".into(),
            serde_json::json!({
                "session_id": "s",
                "activation_id": "act-retry-same",
                "disposition": "provider_wait",
                "retry_after_secs": 1,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!state.live_attempts.contains_key("att-retry-1"));
        state.on_model_stream_with_thread(
            "att-retry-2",
            "act-retry-same",
            Some("t1"),
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "second".into(),
            },
        );
        assert_eq!(
            state
                .live_attempts
                .get("att-retry-2")
                .map(|a| a.text.as_str()),
            Some("second")
        );
        state.live_attempts.clear();

        // 3) Internal `model_output_visibility == "internal"` events never flip busy/status or trigger refreshes.
        state.busy = false;
        state.status = "ready".into();
        for (topic, extra) in [
            (
                "chat/progress",
                serde_json::json!({"text": "hidden progress"}),
            ),
            (
                "runtime/model_attempt_state",
                serde_json::json!({"terminal": true, "state": "failed"}),
            ),
            ("runtime/response_protocol_error", serde_json::json!({})),
            (
                "runtime/provider_wait",
                serde_json::json!({"retry_after_secs": 5}),
            ),
            ("plan/infer_result", serde_json::json!({})),
        ] {
            let mut obj = extra.as_object().unwrap().clone();
            obj.insert("session_id".into(), serde_json::json!("s"));
            obj.insert(
                "model_output_visibility".into(),
                serde_json::json!("internal"),
            );
            let flags = apply_tui_runtime_event(
                &mut state,
                RuntimeEvent::new(
                    format!("evt-{topic}"),
                    "Runtime".into(),
                    "runtime_control".into(),
                    topic.into(),
                    obj,
                ),
            );
            assert!(!flags.refresh_context);
            assert_eq!(state.status, "ready");
        }

        // 4) Grapheme wrapping never splits multi-codepoint clusters like `👨‍👩‍👧` or `e\u{0301}`.
        let wrapped = wrap_display_lines("a👨‍👩‍👧e\u{0301}b", 3);
        assert_eq!(wrapped, vec!["a👨‍👩‍👧", "e\u{0301}b"]);

        // 5) Opening/escalating approval disarms `cancel_confirmation_armed` and hides Control cursor.
        state.busy = true;
        state.cancel_confirmation_armed = true;
        state.on_runtime_event(RuntimeEvent::new(
            "evt-app-open".into(),
            "System-ApprovalAuthority".into(),
            "approval_requested".into(),
            "runtime/approval_requested".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": "app-r5",
                "status": "pending_human",
                "text": "Approve?",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!state.cancel_confirmation_armed);
        state.show_control = true;
        let backend = ratatui::backend::TestBackend::new(80, 24);
        let mut term = ratatui::Terminal::new(backend).unwrap();
        term.draw(|f| state.render_with_composer_cursor(f, true))
            .unwrap();
        // Cursor should NOT be placed inside the Control search bar row when approval modal is active.
        let pos = term.backend().cursor_position();
        assert_eq!((pos.x, pos.y), (0, 0));
    }

    #[test]
    fn round6_internal_plan_infer_retry_zero_index_and_narrow_composer_regressions() {
        // 1) `model_output_visibility == "internal"` blocks ALL `plan_infer` topics globally.
        let mut state = test_state(Composer::new());
        state.busy = true;
        state.status = "running".into();
        let before_entries = state.entries.len();
        for (topic, extra) in [
            (
                "chat/assistant_call",
                serde_json::json!({"thread_kind": "execution", "tool_calls": []}),
            ),
            (
                "chat/no_reply",
                serde_json::json!({"active_background_tasks": 0}),
            ),
            (
                "chat/runtime_error",
                serde_json::json!({"error": "internal fail"}),
            ),
            ("chat/reply", serde_json::json!({"text": "internal reply"})),
            ("runtime/thread_waiting", serde_json::json!({})),
        ] {
            let mut payload = extra.as_object().unwrap().clone();
            payload.insert("session_id".into(), serde_json::json!("s"));
            payload.insert(
                "model_output_visibility".into(),
                serde_json::json!("internal"),
            );
            let flags = apply_tui_runtime_event(
                &mut state,
                RuntimeEvent::new(
                    format!("evt-r6-{topic}"),
                    "Runtime".into(),
                    "runtime_control".into(),
                    topic.into(),
                    payload,
                ),
            );
            assert!(!flags.refresh_context);
            assert!(state.busy, "internal {topic} must not clear parent busy");
            assert_eq!(state.status, "running");
            assert_eq!(state.entries.len(), before_entries);
        }

        // 2) Re-entry at request_index == 0 (`attempt_id == activation_id`) rejects stale Started/TextDelta
        // after `context_limit` / `runtime_persistence` and unlocks only on durable `queued`/`streaming`.
        for retry_state in ["context_limit", "runtime_persistence"] {
            let aid = format!("act-r6-{retry_state}");
            state.on_model_stream_with_thread(
                &aid,
                &aid,
                None,
                "dialogue_turn",
                ModelStreamEvent::Started,
            );
            state.on_runtime_event(RuntimeEvent::new(
                format!("evt-{retry_state}"),
                "Runtime".into(),
                "runtime_control".into(),
                "runtime/model_attempt_state".into(),
                serde_json::json!({
                    "session_id": "s",
                    "attempt_id": aid,
                    "activation_id": aid,
                    "terminal": true,
                    "state": retry_state,
                })
                .as_object()
                .unwrap()
                .clone(),
            ));
            // Stale Started + TextDelta before durable queued/streaming must be dropped.
            state.on_model_stream_with_thread(
                &aid,
                &aid,
                None,
                "dialogue_turn",
                ModelStreamEvent::Started,
            );
            state.on_model_stream_with_thread(
                &aid,
                &aid,
                None,
                "dialogue_turn",
                ModelStreamEvent::TextDelta {
                    text: "stale".into(),
                },
            );
            assert!(!state.live_attempts.contains_key(&aid));
            // Durable `runtime/model_attempt_state(state="streaming", terminal=false)` unlocks streaming
            // even without needing another ephemeral Started (e.g. mid-retry attach or lagged stream).
            state.on_runtime_event(RuntimeEvent::new(
                format!("evt-{retry_state}-streaming"),
                "Runtime".into(),
                "runtime_control".into(),
                "runtime/model_attempt_state".into(),
                serde_json::json!({
                    "session_id": "s",
                    "attempt_id": aid,
                    "activation_id": aid,
                    "terminal": false,
                    "state": "streaming",
                })
                .as_object()
                .unwrap()
                .clone(),
            ));
            state.on_model_stream_with_thread(
                &aid,
                &aid,
                None,
                "dialogue_turn",
                ModelStreamEvent::TextDelta {
                    text: "recovered".into(),
                },
            );
            assert_eq!(
                state.live_attempts.get(&aid).map(|a| a.text.as_str()),
                Some("recovered")
            );
            state.live_attempts.clear();
        }

        // 3) `provider_wait` must not clobber foreground status while `busy` is true.
        state.busy = true;
        state.live_attempts.insert(
            "fg".into(),
            LiveAttempt::new("fg".into(), "dialogue_turn".into()),
        );
        state.status = "approval required".into();
        state.on_runtime_event(RuntimeEvent::new(
            "evt-wait-busy".into(),
            "Runtime".into(),
            "agent_call".into(),
            "runtime/provider_wait".into(),
            serde_json::json!({
                "session_id": "s",
                "activation_id": "other-act",
                "retry_after_secs": 15,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert_eq!(state.status, "approval required");
        state.live_attempts.clear();

        // 4) Zero-inner composer frames (`4x5` / `0x0`) must never place hardware cursor on border.
        let mut narrow = test_state(Composer::new());
        for (w, h) in [(4, 5), (0, 0)] {
            let backend = ratatui::backend::TestBackend::new(w, h);
            let mut term = ratatui::Terminal::new(backend).unwrap();
            term.draw(|f| narrow.render_with_composer_cursor(f, true))
                .unwrap();
            let pos = term.backend().cursor_position();
            assert_eq!((pos.x, pos.y), (0, 0), "unexpected cursor on {w}x{h}");
        }
    }

    #[test]
    fn round7_retry_backoff_bounded_ids_history_unlock_internal_filter_and_plan_infer_cancel() {
        // 1) DurableRetryBackoff deadline persistence & 100ms -> 200ms -> ... -> 5s cap.
        let base = tokio::time::Instant::now();
        let first = DurableRetryBackoff::initial_at(base);
        assert_eq!(first.delay, std::time::Duration::from_millis(100));
        assert_eq!(first.deadline, base + std::time::Duration::from_millis(100));
        let second =
            DurableRetryBackoff::next_at(Some(first), base + std::time::Duration::from_millis(80));
        assert_eq!(second.delay, std::time::Duration::from_millis(200));
        let mut cur = second;
        for _ in 0..8 {
            cur = DurableRetryBackoff::next_at(Some(cur), base);
        }
        assert_eq!(cur.delay, std::time::Duration::from_secs(5));

        // 2) `retryable_attempt_ids` is bounded, cleared by non-retryable terminal outcomes,
        // and unlocked by durable `queued` in `ingest_history` even if Started happened earlier.
        let mut state = test_state(Composer::new());
        for i in 0..(TUI_RECENT_EVENT_ID_CAPACITY + 25) {
            state.retryable_attempt_ids.insert(format!("bounded-{i}"));
        }
        assert_eq!(
            state.retryable_attempt_ids.ids.len(),
            TUI_RECENT_EVENT_ID_CAPACITY
        );
        assert!(!state.retryable_attempt_ids.contains("bounded-0"));

        state.ingest_history(&RuntimeEvent::new(
            "evt-hist-wait".into(),
            "Runtime".into(),
            "agent_call".into(),
            "runtime/provider_wait".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "hist-retry-1",
                "activation_id": "hist-retry-1",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.retryable_attempt_ids.contains("hist-retry-1"));
        assert!(state.settled_attempt_ids.contains("hist-retry-1"));
        state.ingest_history(&RuntimeEvent::new(
            "evt-hist-queued".into(),
            "Runtime".into(),
            "runtime_control".into(),
            "runtime/model_attempt_state".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "hist-retry-1",
                "activation_id": "hist-retry-1",
                "state": "queued",
                "terminal": false,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!state.retryable_attempt_ids.contains("hist-retry-1"));
        assert!(!state.settled_attempt_ids.contains("hist-retry-1"));

        // Non-retryable terminal outcome clears any leftover retryable flag.
        state.retryable_attempt_ids.insert("dirty-1".to_string());
        state.on_runtime_event(RuntimeEvent::new(
            "evt-fail-clear".into(),
            "Runtime".into(),
            "runtime_control".into(),
            "runtime/model_attempt_state".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "dirty-1",
                "activation_id": "dirty-1",
                "state": "failed",
                "terminal": true,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!state.retryable_attempt_ids.contains("dirty-1"));
        assert!(state.settled_attempt_ids.contains("dirty-1"));

        // 3) `accept_live_runtime_event` ignores internal events early without inserting into recent_event_ids,
        // while keeping internal approval / policy events active.
        let mut recent = RecentTuiEventIds::default();
        let internal_evt = RuntimeEvent::new(
            "evt-internal-skip".into(),
            "Runtime".into(),
            "assistant_message".into(),
            "chat/tool_output".into(),
            serde_json::json!({
                "session_id": "s",
                "model_output_visibility": "internal",
                "text": "hidden",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(!accept_live_runtime_event(
            &mut recent,
            &state,
            &internal_evt
        ));
        assert!(!recent.contains("evt-internal-skip"));

        let approval_evt = RuntimeEvent::new(
            "evt-internal-approval-keep".into(),
            "Runtime".into(),
            "approval_requested".into(),
            "runtime/approval_requested".into(),
            serde_json::json!({
                "session_id": "s",
                "model_output_visibility": "internal",
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(accept_live_runtime_event(
            &mut recent,
            &state,
            &approval_evt
        ));
        assert!(recent.contains("evt-internal-approval-keep"));

        // 4) Cancelling a `plan_infer` child thread tags `model_output_visibility == "internal"`
        // so TUI ignores it instead of clearing parent busy status.
        state.busy = true;
        state.status = "running".to_string();
        let plan_thread = crate::memory::ThreadRecord {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "plan-child-1".to_string(),
            revision: 1,
            generation: 1,
            agent_id: "agent-default".to_string(),
            context_id: "context-default".to_string(),
            session_id: "s".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-1".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            lifecycle: crate::memory::ThreadLifecycle::Cancelled,
            control_state: crate::memory::ThreadControlState::Active,
            executor_kind: "plan_infer".to_string(),
            executor_id: Some("plan".to_string()),
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
            result_text: None,
            result_event_id: None,
            delivery_status: crate::memory::DeliveryStatus::Pending,
            delivery_event_id: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let cancel_evt =
            crate::memory::thread_cancellation_event(&plan_thread, "cancelled", "Runtime");
        assert_eq!(
            cancel_evt
                .payload
                .get("model_output_visibility")
                .and_then(Value::as_str),
            Some("internal")
        );
        assert!(!accept_live_runtime_event(&mut recent, &state, &cancel_evt));
        state.on_runtime_event(cancel_evt);
        assert!(
            state.busy,
            "plan_infer thread cancellation must not clear parent busy"
        );
        assert_eq!(state.status, "running");
    }

    #[test]
    fn round8_history_provider_wait_progress_auto_review_cancel_and_switch_buffer_regressions() {
        // 1) `ingest_history` records `chat/progress(disposition="provider_wait")` as retryable
        // after `failed`, so subsequent durable `queued`/`streaming` unlocks live streaming.
        let mut state = test_state(Composer::new());
        state.ingest_history(&RuntimeEvent::new(
            "evt-hist-fail".into(),
            "Runtime".into(),
            "runtime_control".into(),
            "runtime/model_attempt_state".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "act-pw",
                "activation_id": "act-pw",
                "state": "failed",
                "terminal": true,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        state.ingest_history(&RuntimeEvent::new(
            "evt-hist-pw-progress".into(),
            "Runtime".into(),
            "agent_call".into(),
            "chat/progress".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "act-pw",
                "activation_id": "act-pw",
                "disposition": "provider_wait",
                "text": "waiting to retry",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(state.retryable_attempt_ids.contains("act-pw"));
        state.on_runtime_event(RuntimeEvent::new(
            "evt-live-streaming".into(),
            "Runtime".into(),
            "runtime_control".into(),
            "runtime/model_attempt_state".into(),
            serde_json::json!({
                "session_id": "s",
                "attempt_id": "act-pw",
                "activation_id": "act-pw",
                "state": "streaming",
                "terminal": false,
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        state.on_model_stream_with_thread(
            "act-pw",
            "act-pw",
            None,
            "dialogue_turn",
            ModelStreamEvent::TextDelta {
                text: "resumed stream".into(),
            },
        );
        assert_eq!(
            state.live_attempts.get("act-pw").map(|a| a.text.as_str()),
            Some("resumed stream")
        );

        // 2) `auto_reviewing_approvals` clears on cancellation and stale auto-allow never re-arms busy.
        let mut cancel_state = test_state(Composer::new());
        cancel_state.on_runtime_event(RuntimeEvent::new(
            "evt-auto-req".into(),
            "System".into(),
            "approval_requested".into(),
            "runtime/approval_requested".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": "apr-1",
                "thread_id": "th-1",
                "activation_id": "act-1",
                "status": "pending_auto",
                "justification": "check",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(cancel_state.busy);
        assert!(cancel_state.auto_reviewing_approvals.contains_key("apr-1"));
        cancel_state.on_runtime_event(RuntimeEvent::new(
            "evt-thread-cancel".into(),
            "Runtime".into(),
            "runtime_control".into(),
            "runtime/thread_cancelled".into(),
            serde_json::json!({
                "session_id": "s",
                "thread_id": "th-1",
                "activation_id": "act-1",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!cancel_state.busy);
        assert!(cancel_state.auto_reviewing_approvals.is_empty());

        // Late auto-review allowed event for an already-settled activation must leave busy == false.
        cancel_state.on_runtime_event(RuntimeEvent::new(
            "evt-auto-req-2".into(),
            "System".into(),
            "approval_requested".into(),
            "runtime/approval_requested".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": "apr-2",
                "activation_id": "act-1",
                "status": "pending_auto",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        cancel_state.on_runtime_event(RuntimeEvent::new(
            "evt-auto-allow-late".into(),
            "System".into(),
            "approval_decision".into(),
            "runtime/approval_decision".into(),
            serde_json::json!({
                "session_id": "s",
                "approval_id": "apr-2",
                "status": "allowed",
            })
            .as_object()
            .unwrap()
            .clone(),
        ));
        assert!(!cancel_state.busy);

        // 3) `replay_buffered_live_events_after_switch` preserves target stream & cross-session context refreshes.
        let mut switched = test_state(Composer::new());
        switched.session_id = "sess-b".to_string();
        switched.context_id = "ctx-b".to_string();
        let mut recent = RecentTuiEventIds::default();
        let flags = replay_buffered_live_events_after_switch(
            vec![
                RuntimeEvent::new(
                    "evt-old-session".into(),
                    "Runtime".into(),
                    "runtime_ephemeral".into(),
                    "runtime/model_stream".into(),
                    serde_json::json!({
                        "session_id": "sess-a",
                        "attempt_id": "a1",
                        "activation_id": "a1",
                        "stream": ModelStreamEvent::TextDelta { text: "old".into() },
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ),
                RuntimeEvent::new(
                    "evt-new-stream".into(),
                    "Runtime".into(),
                    "runtime_ephemeral".into(),
                    "runtime/model_stream".into(),
                    serde_json::json!({
                        "session_id": "sess-b",
                        "attempt_id": "b1",
                        "activation_id": "b1",
                        "stream": ModelStreamEvent::TextDelta { text: "window-stream".into() },
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ),
                RuntimeEvent::new(
                    "evt-cross-obj".into(),
                    "Runtime".into(),
                    "objective".into(),
                    "objective/updated".into(),
                    serde_json::json!({
                        "context_id": "ctx-b",
                        "session_id": "sess-other",
                        "objective_id": "obj-1",
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ),
            ],
            &mut recent,
            &mut switched,
        );
        assert!(flags.refresh_context);
        assert_eq!(
            switched.live_attempts.get("b1").map(|a| a.text.as_str()),
            Some("window-stream")
        );
        assert!(!switched.live_attempts.contains_key("a1"));
    }
}
