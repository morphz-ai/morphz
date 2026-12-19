//! One closed vocabulary for both the Agent and the window controller. A
//! gesture is one request against one frame, never a replayable down/up pair.
use super::{digits, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Modifier {
    Primary,
    Command,
    Meta,
    Alt,
    Option,
    Control,
    Shift,
}
pub(super) const KEYS: &[&str] = &[
    "enter",
    "tab",
    "escape",
    "backspace",
    "left",
    "right",
    "up",
    "down",
    "home",
    "end",
    "page_up",
    "page_down",
    "delete",
    "space",
    "save",
    "select_all",
    "undo",
    "redo",
    "cut",
    "copy",
    "paste",
];
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Input {
    Press {
        element: String,
    },
    ShowMenu {
        element: String,
    },
    SetValue {
        element: String,
        text: String,
    },
    ReadText {
        element: String,
        #[serde(default)]
        offset: u32,
        #[serde(default = "page_size")]
        limit: u32,
    },
    ReplaceText {
        element: String,
        offset: u32,
        old_text: String,
        text: String,
    },
    SetScroll {
        element: String,
        position: f64,
    },
    Click {
        x: f64,
        y: f64,
    },
    DoubleClick {
        x: f64,
        y: f64,
    },
    RightClick {
        x: f64,
        y: f64,
    },
    Hover {
        x: f64,
        y: f64,
    },
    LongPress {
        x: f64,
        y: f64,
    },
    Drag {
        x: f64,
        y: f64,
        end_x: f64,
        end_y: f64,
    },
    Scroll {
        x: f64,
        y: f64,
        delta: i32,
    },
    HorizontalScroll {
        x: f64,
        y: f64,
        delta: i32,
    },
    Type {
        text: String,
    },
    Key {
        key: String,
    },
    Shortcut {
        key: String,
        modifiers: Vec<Modifier>,
    },
    Focus {},
    MoveWindow {
        left: i32,
        top: i32,
    },
    ResizeWindow {
        width: u32,
        height: u32,
    },
    Minimize {},
    Zoom {},
    MenuPick {
        menu_path: Vec<String>,
    },
    MenuItem {
        index: u32,
    },
    ClipboardRead {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<i64>,
    },
    ClipboardWrite {
        text: String,
    },
}

fn page_size() -> u32 {
    2048
}

pub(super) fn shortcut_key(key: &str) -> bool {
    matches!(
        key.as_bytes(),
        [b'a'..=b'z'
        | b'0'..=b'9'
        | b'-'
        | b'='
        | b'['
        | b']'
        | b'\\'
        | b';'
        | b'\''
        | b','
        | b'.'
        | b'/'
        | b'`']
    ) || matches!(
        key,
        "enter"
            | "tab"
            | "escape"
            | "backspace"
            | "left"
            | "right"
            | "up"
            | "down"
            | "home"
            | "end"
            | "page_up"
            | "page_down"
            | "delete"
            | "space"
    ) || key
        .strip_prefix('f')
        .and_then(|v| v.parse::<u8>().ok())
        .is_some_and(|n| (1..=12).contains(&n) && key == format!("f{n}"))
}

impl Input {
    pub(super) fn controller_input(&self) -> bool {
        matches!(
            self,
            Self::Click { .. }
                | Self::DoubleClick { .. }
                | Self::RightClick { .. }
                | Self::Hover { .. }
                | Self::LongPress { .. }
                | Self::Drag { .. }
                | Self::Scroll { .. }
                | Self::HorizontalScroll { .. }
                | Self::Type { .. }
                | Self::Key { .. }
                | Self::Shortcut { .. }
                | Self::MenuItem { .. }
                | Self::Focus {}
        )
    }

    pub(super) fn validate(&self) -> Result<()> {
        let point = |x: f64, y: f64| (0.0..1.0).contains(&x) && (0.0..1.0).contains(&y);
        let text_ok = |s: &str| s.len() <= 16_384 && !s.contains('\0');
        let valid = match self {
            Self::Press { element } | Self::ShowMenu { element } => digits(element, '.', 24),
            Self::SetValue { element, text } => digits(element, '.', 24) && text_ok(text),
            Self::ReadText { element, limit, .. } => {
                digits(element, '.', 24) && (2..=page_size()).contains(limit)
            }
            Self::ReplaceText {
                element,
                offset,
                old_text,
                text,
            } => {
                let length = old_text.encode_utf16().count();
                digits(element, '.', 24)
                    && length > 0
                    && length <= page_size() as usize
                    && old_text != text
                    && text_ok(old_text)
                    && text_ok(text)
                    && offset.checked_add(length as u32).is_some()
            }
            Self::SetScroll { element, position } => {
                digits(element, '.', 24) && (0.0..=1.0).contains(position)
            }
            Self::Click { x, y }
            | Self::RightClick { x, y }
            | Self::DoubleClick { x, y }
            | Self::Hover { x, y }
            | Self::LongPress { x, y } => point(*x, *y),
            Self::Drag { x, y, end_x, end_y } => {
                point(*x, *y) && point(*end_x, *end_y) && (x != end_x || y != end_y)
            }
            Self::Scroll { x, y, delta } | Self::HorizontalScroll { x, y, delta } => {
                point(*x, *y) && (1..=4096).contains(&delta.unsigned_abs())
            }
            Self::Type { text } => {
                !text.is_empty() && text.encode_utf16().count() <= 256 && text_ok(text)
            }
            Self::Key { key } => KEYS.contains(&key.as_str()),
            Self::Shortcut { key, modifiers } => {
                shortcut_key(key)
                    && (1..=4).contains(&modifiers.len())
                    && modifiers
                        .iter()
                        .enumerate()
                        .all(|(i, m)| !modifiers[..i].contains(m))
            }
            Self::MenuPick { menu_path } => {
                (2..=12).contains(&menu_path.len())
                    && menu_path.iter().all(|v| {
                        !v.trim().is_empty() && v.len() <= 512 && !v.chars().any(char::is_control)
                    })
            }
            Self::MenuItem { .. }
            | Self::Focus {}
            | Self::Minimize {}
            | Self::Zoom {}
            | Self::MoveWindow { .. } => true,
            Self::ResizeWindow { width, height } => *width > 0 && *height > 0,
            Self::ClipboardRead { offset, revision } => match (offset, revision) {
                (None, None) => true,
                (Some(n), Some(_)) => *n > 0,
                _ => false,
            },
            Self::ClipboardWrite { text } => text_ok(text) && !text.is_empty(),
        };
        if !valid {
            return Err("invalid computer input".into());
        }
        Ok(())
    }
}
