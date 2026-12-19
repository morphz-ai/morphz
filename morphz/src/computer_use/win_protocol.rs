//! Platform-independent Windows computer_use protocol primitives:
//! window identity keys, control ledger, UTF-16 paging/replacement,
//! virtual desktop coordinate normalization, key mappings, and shell guards.
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use super::Result;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

const MAX_LEDGER_WINDOWS: usize = 32;
const HUMAN_LEASE: Duration = Duration::from_secs(12);
const AGENT_LEASE: Duration = Duration::from_secs(600);
const INJECTED_INPUT_GRACE: Duration = Duration::from_millis(250);
const CLIPBOARD_PAGE_UTF16: usize = 2048;

pub(super) fn format_window_key(hwnd: u64, pid: u32, create_hi: u32, create_lo: u32) -> String {
    format!("{hwnd}-{pid}-{create_hi}-{create_lo}")
}

pub(super) fn parse_window_key(key: &str) -> Option<(u64, u32, u32, u32)> {
    if !super::window_key(key) {
        return None;
    }
    let mut parts = key.split('-');
    let hwnd = parts.next()?.parse::<u64>().ok()?;
    let pid = parts.next()?.parse::<u32>().ok()?;
    let create_hi = parts.next()?.parse::<u32>().ok()?;
    let create_lo = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() || hwnd == 0 || pid == 0 {
        return None;
    }
    Some((hwnd, pid, create_hi, create_lo))
}

#[derive(Debug, Clone)]
struct LedgerEntry {
    revision: String,
    mode: String,
    label: String,
    bounds: Value,
    local: bool,
    operator: Option<String>,
    retired: Option<String>,
    last_tick: Option<u32>,
    updated: Instant,
}

#[derive(Debug, Default)]
pub(super) struct WinControlLedger {
    windows: HashMap<String, LedgerEntry>,
    injected_at: Option<(Instant, u32)>,
    counter: u64,
}

impl WinControlLedger {
    pub(super) fn new() -> Self {
        Self::default()
    }

    fn next_revision(&mut self) -> String {
        self.counter = self.counter.wrapping_add(1);
        let mut raw = [0u8; 16];
        if getrandom::fill(&mut raw).is_ok() {
            format!("{:032x}", u128::from_be_bytes(raw))
        } else {
            format!("{:032x}", self.counter)
        }
    }

    fn expire(&mut self, now: Instant) {
        self.windows.retain(|_, entry| {
            let limit = if entry.mode == "human" {
                HUMAN_LEASE
            } else {
                AGENT_LEASE
            };
            now.saturating_duration_since(entry.updated) < limit
        });
    }

    pub(super) fn note_injected_input(&mut self, tick: u32, now: Instant) {
        self.injected_at = Some((now, tick));
    }

    fn is_recent_injection(&self, tick: u32, now: Instant) -> bool {
        let Some((at, injected_tick)) = self.injected_at else {
            return false;
        };
        if now.saturating_duration_since(at) > INJECTED_INPUT_GRACE {
            return false;
        }
        tick == injected_tick || tick.wrapping_sub(injected_tick) <= 250
    }

    pub(super) fn mode(&mut self, mode: &str, key: &str, now: Instant) -> bool {
        self.expire(now);
        let next_rev = self.next_revision();
        let Some(entry) = self.windows.get_mut(key) else {
            return false;
        };
        if entry.local && matches!(mode, "human" | "agent") {
            return false;
        }
        if mode == "stopped" {
            self.windows.remove(key);
            return true;
        }
        if entry.mode != mode {
            entry.mode = mode.to_owned();
            entry.revision = next_rev;
            entry.updated = now;
        }
        true
    }

    #[allow(dead_code)]
    pub(super) fn toggle_local(&mut self, key: &str, expected_revision: &str, now: Instant) -> bool {
        self.expire(now);
        let next_rev = self.next_revision();
        let Some(entry) = self.windows.get_mut(key) else {
            return false;
        };
        if entry.revision != expected_revision {
            return false;
        }
        entry.local = !entry.local;
        entry.revision = next_rev;
        entry.updated = now;
        entry.last_tick = None;
        if entry.local {
            entry.retired = entry.operator.clone();
        }
        true
    }

    pub(super) fn before_capture(&mut self, key: &str, epoch: Option<&str>, now: Instant) -> Option<String> {
        self.expire(now);
        let Some(entry) = self.windows.get(key) else {
            return Some(String::new());
        };
        if entry.local || epoch.is_some_and(|e| entry.retired.as_deref() == Some(e)) {
            return None;
        }
        Some(entry.revision.clone())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn check(
        &mut self,
        source: &Value,
        mode: &str,
        epoch: Option<&str>,
        physical_tick: Option<u32>,
        expected: Option<&str>,
        is_operator: bool,
        now: Instant,
    ) -> Option<String> {
        self.expire(now);
        let key = source["window"].as_str()?;
        let next_rev = self.next_revision();
        let recent_injection = physical_tick.is_some_and(|t| self.is_recent_injection(t, now));
        if !self.windows.contains_key(key) {
            if expected.is_some() || self.windows.len() >= MAX_LEDGER_WINDOWS {
                return None;
            }
            let title = source["title"].as_str().unwrap_or_default();
            let app = source["app"].as_str().unwrap_or_default();
            let label = if title.is_empty() {
                format!("{app} · {}", source["number"])
            } else {
                format!("{app} · {title}")
            };
            self.windows.insert(
                key.to_owned(),
                LedgerEntry {
                    revision: next_rev,
                    mode: mode.to_owned(),
                    label,
                    bounds: source["bounds"].clone(),
                    local: false,
                    operator: epoch.map(str::to_owned),
                    retired: None,
                    last_tick: if is_operator { None } else { physical_tick },
                    updated: now,
                },
            );
            return self.windows.get(key).map(|e| e.revision.clone());
        }
        let entry = self.windows.get_mut(key)?;
        if let Some(exp) = expected {
            if entry.revision != exp {
                return None;
            }
        }
        if !is_operator {
            if let (Some(prev), Some(curr)) = (entry.last_tick, physical_tick) {
                if curr != prev && !recent_injection && !entry.local {
                    entry.local = true;
                    entry.revision = next_rev.clone();
                    entry.retired = entry.operator.clone();
                }
            }
        }
        if entry.local || epoch.is_some_and(|e| entry.retired.as_deref() == Some(e)) {
            return None;
        }
        if is_operator {
            entry.last_tick = None;
        } else if let Some(curr) = physical_tick {
            entry.last_tick = Some(curr);
        }
        if let Some(ep) = epoch {
            entry.operator = Some(ep.to_owned());
        }
        let title = source["title"].as_str().unwrap_or_default();
        let app = source["app"].as_str().unwrap_or_default();
        let label = if title.is_empty() {
            format!("{app} · {}", source["number"])
        } else {
            format!("{app} · {title}")
        };
        if entry.label != label || entry.mode != mode || entry.bounds != source["bounds"] {
            entry.label = label;
            entry.mode = mode.to_owned();
            entry.bounds = source["bounds"].clone();
            entry.revision = next_rev;
        }
        entry.updated = now;
        Some(entry.revision.clone())
    }

    pub(super) fn summary(&mut self, now: Instant) -> Vec<Value> {
        self.expire(now);
        let mut keys = self.windows.keys().cloned().collect::<Vec<_>>();
        keys.sort();
        keys.into_iter()
            .filter_map(|k| {
                let entry = self.windows.get(&k)?;
                Some(json!({
                    "window": k,
                    "label": entry.label,
                    "revision": entry.revision,
                    "mode": if entry.local { "local" } else { entry.mode.as_str() },
                }))
            })
            .collect()
    }
}

fn is_high_surrogate(u: u16) -> bool {
    (0xD800..=0xDBFF).contains(&u)
}

fn is_low_surrogate(u: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&u)
}

pub(super) fn utf16_page(text: &str, offset: usize, limit: usize) -> Result<Value> {
    if !(2..=2048).contains(&limit) {
        return Err("invalid_text_range".into());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let total = units.len();
    if offset > total {
        return Err("invalid_text_range".into());
    }
    if offset < total && is_low_surrogate(units[offset]) {
        return Err("invalid_text_range".into());
    }
    let mut count = (total - offset).min(limit);
    if count > 0 && is_high_surrogate(units[offset + count - 1]) {
        count -= 1;
    }
    if count == 0 && offset < total {
        return Err("invalid_text_range".into());
    }
    let slice = String::from_utf16(&units[offset..offset + count])
        .map_err(|_| "invalid_text_range")?;
    let next = offset + count;
    let has_more = next < total;
    let mut page = json!({
        "offset": offset,
        "total": total,
        "text": slice,
        "has_more": has_more,
    });
    if has_more {
        page["next"] = json!(next);
    }
    Ok(page)
}

pub(super) fn utf16_replace(
    text: &str,
    offset: usize,
    old_text: &str,
    replacement: &str,
) -> Result<String> {
    if old_text.is_empty() {
        return Err("text_changed_observe_again".into());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let old_units: Vec<u16> = old_text.encode_utf16().collect();
    if old_units.len() > 2048 || offset > units.len() || old_units.len() > units.len() - offset {
        return Err("text_changed_observe_again".into());
    }
    if &units[offset..offset + old_units.len()] != old_units.as_slice() {
        return Err("text_changed_observe_again".into());
    }
    if (offset < units.len() && is_low_surrogate(units[offset]))
        || (offset + old_units.len() < units.len()
            && is_low_surrogate(units[offset + old_units.len()]))
    {
        return Err("invalid_text_range".into());
    }
    let rep_units: Vec<u16> = replacement.encode_utf16().collect();
    let mut out = Vec::with_capacity(units.len() - old_units.len() + rep_units.len());
    out.extend_from_slice(&units[..offset]);
    out.extend_from_slice(&rep_units);
    out.extend_from_slice(&units[offset + old_units.len()..]);
    String::from_utf16(&out).map_err(|_| "invalid_text_range".into())
}

pub(super) fn utf16_clipboard_page(text: &str, offset: usize, revision: i64) -> Result<Value> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let total = units.len();
    if offset > total || (offset < total && is_low_surrogate(units[offset])) {
        return Err("clipboard_changed".into());
    }
    let mut end = (offset + CLIPBOARD_PAGE_UTF16).min(total);
    if end < total && is_low_surrogate(units[end]) {
        end -= 1;
    }
    let slice = String::from_utf16(&units[offset..end]).map_err(|_| "clipboard_changed")?;
    let has_more = end < total;
    let mut out = json!({
        "text": slice,
        "revision": revision,
        "has_more": has_more,
    });
    if has_more {
        out["next"] = json!(end);
    }
    Ok(out)
}

pub(super) fn is_blocked_windows_shell_app(app_id: &str) -> bool {
    let trimmed = app_id.trim();
    let basename = trimmed
        .rsplit(['\\', '/', '!'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    let stem = basename.strip_suffix(".exe").unwrap_or(&basename);
    matches!(
        stem,
        "cmd"
            | "powershell"
            | "pwsh"
            | "powershell_ise"
            | "wscript"
            | "cscript"
            | "mshta"
            | "rundll32"
            | "regsvr32"
            | "bash"
            | "wsl"
            | "wt"
            | "conhost"
    )
}

pub(super) fn window_point_to_screen(bounds: [i32; 4], x: f64, y: f64) -> Option<(i32, i32)> {
    if !x.is_finite()
        || !y.is_finite()
        || !(0.0..1.0).contains(&x)
        || !(0.0..1.0).contains(&y)
        || bounds[2] <= 0
        || bounds[3] <= 0
    {
        return None;
    }
    let sx = bounds[0] as f64 + bounds[2] as f64 * x;
    let sy = bounds[1] as f64 + bounds[3] as f64 * y;
    Some((sx.floor() as i32, sy.floor() as i32))
}

pub(super) fn screen_to_sendinput_abs(
    x: i32,
    y: i32,
    vx: i32,
    vy: i32,
    vw: i32,
    vh: i32,
) -> Option<(i32, i32)> {
    if vw <= 1 || vh <= 1 {
        return None;
    }
    let rel_x = (x - vx) as f64;
    let rel_y = (y - vy) as f64;
    if rel_x < 0.0 || rel_y < 0.0 || rel_x >= vw as f64 || rel_y >= vh as f64 {
        return None;
    }
    let nx = ((rel_x * 65535.0) / (vw - 1) as f64).round().clamp(0.0, 65535.0) as i32;
    let ny = ((rel_y * 65535.0) / (vh - 1) as f64).round().clamp(0.0, 65535.0) as i32;
    Some((nx, ny))
}

pub(super) const VK_BACK: u16 = 0x08;
pub(super) const VK_TAB: u16 = 0x09;
pub(super) const VK_RETURN: u16 = 0x0D;
pub(super) const VK_SHIFT: u16 = 0x10;
pub(super) const VK_CONTROL: u16 = 0x11;
pub(super) const VK_MENU: u16 = 0x12;
pub(super) const VK_ESCAPE: u16 = 0x1B;
pub(super) const VK_SPACE: u16 = 0x20;
pub(super) const VK_PRIOR: u16 = 0x21;
pub(super) const VK_NEXT: u16 = 0x22;
pub(super) const VK_END: u16 = 0x23;
pub(super) const VK_HOME: u16 = 0x24;
pub(super) const VK_LEFT: u16 = 0x25;
pub(super) const VK_UP: u16 = 0x26;
pub(super) const VK_RIGHT: u16 = 0x27;
pub(super) const VK_DOWN: u16 = 0x28;
pub(super) const VK_DELETE: u16 = 0x2E;
pub(super) const VK_LWIN: u16 = 0x5B;
pub(super) const VK_F1: u16 = 0x70;
pub(super) const VK_OEM_1: u16 = 0xBA;
pub(super) const VK_OEM_PLUS: u16 = 0xBB;
pub(super) const VK_OEM_COMMA: u16 = 0xBC;
pub(super) const VK_OEM_MINUS: u16 = 0xBD;
pub(super) const VK_OEM_PERIOD: u16 = 0xBE;
pub(super) const VK_OEM_2: u16 = 0xBF;
pub(super) const VK_OEM_3: u16 = 0xC0;
pub(super) const VK_OEM_4: u16 = 0xDB;
pub(super) const VK_OEM_5: u16 = 0xDC;
pub(super) const VK_OEM_6: u16 = 0xDD;
pub(super) const VK_OEM_7: u16 = 0xDE;

pub(super) fn windows_vk_for_modifier(modifier: &str) -> Option<u16> {
    match modifier {
        "primary" | "control" => Some(VK_CONTROL),
        "command" | "meta" => Some(VK_LWIN),
        "alt" | "option" => Some(VK_MENU),
        "shift" => Some(VK_SHIFT),
        _ => None,
    }
}

pub(super) fn windows_semantic_shortcut(key: &str) -> Option<(Vec<u16>, u16)> {
    match key {
        "save" => Some((vec![VK_CONTROL], b'S' as u16)),
        "select_all" => Some((vec![VK_CONTROL], b'A' as u16)),
        "copy" => Some((vec![VK_CONTROL], b'C' as u16)),
        "cut" => Some((vec![VK_CONTROL], b'X' as u16)),
        "paste" => Some((vec![VK_CONTROL], b'V' as u16)),
        "undo" => Some((vec![VK_CONTROL], b'Z' as u16)),
        "redo" => Some((vec![VK_CONTROL], b'Y' as u16)),
        _ => None,
    }
}

pub(super) fn windows_vk_for_key(key: &str) -> Option<u16> {
    match key {
        "enter" => Some(VK_RETURN),
        "tab" => Some(VK_TAB),
        "escape" => Some(VK_ESCAPE),
        "backspace" => Some(VK_BACK),
        "space" => Some(VK_SPACE),
        "left" => Some(VK_LEFT),
        "right" => Some(VK_RIGHT),
        "up" => Some(VK_UP),
        "down" => Some(VK_DOWN),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "page_up" => Some(VK_PRIOR),
        "page_down" => Some(VK_NEXT),
        "delete" => Some(VK_DELETE),
        ";" => Some(VK_OEM_1),
        "=" => Some(VK_OEM_PLUS),
        "," => Some(VK_OEM_COMMA),
        "-" => Some(VK_OEM_MINUS),
        "." => Some(VK_OEM_PERIOD),
        "/" => Some(VK_OEM_2),
        "`" => Some(VK_OEM_3),
        "[" => Some(VK_OEM_4),
        "\\" => Some(VK_OEM_5),
        "]" => Some(VK_OEM_6),
        "'" => Some(VK_OEM_7),
        k if k.len() == 1 => {
            let b = k.as_bytes()[0];
            if b.is_ascii_lowercase() {
                Some(b.to_ascii_uppercase() as u16)
            } else if b.is_ascii_digit() {
                Some(b as u16)
            } else {
                None
            }
        }
        k if k.starts_with('f') => {
            let n: u16 = k[1..].parse().ok()?;
            if (1..=12).contains(&n) && k == format!("f{n}") {
                Some(VK_F1 + n - 1)
            } else {
                None
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_key_roundtrip_matches_shared_format() {
        let key = format_window_key(0x1234, 4242, 133_500, 998_877);
        assert!(super::super::window_key(&key));
        assert_eq!(parse_window_key(&key), Some((0x1234, 4242, 133_500, 998_877)));
        assert_eq!(parse_window_key("0-1-1-1"), None);
        assert_eq!(parse_window_key("12-0-1-1"), None);
        assert_eq!(parse_window_key("12-34-56"), None);
        assert_eq!(parse_window_key("bad"), None);
    }

    #[test]
    fn ledger_handles_injection_grace_operator_mode_and_expiry() {
        let t0 = Instant::now();
        let mut ledger = WinControlLedger::new();
        let src = json!({
            "window": "100-200-300-400",
            "app": "Notepad",
            "title": "Draft.txt",
            "number": 100,
            "bounds": [0, 0, 800, 600],
        });
        let rev1 = ledger
            .check(&src, "agent", None, Some(1000), None, false, t0)
            .unwrap();
        // Self-injected input within 250ms must not trip local takeover.
        ledger.note_injected_input(1000, t0 + Duration::from_millis(20));
        let rev2 = ledger
            .check(
                &src,
                "agent",
                None,
                Some(1050),
                Some(&rev1),
                false,
                t0 + Duration::from_millis(100),
            )
            .unwrap();
        assert_eq!(rev1, rev2);
        // Operator requests must not trip local takeover even when physical tick advances.
        let op_rev = ledger
            .check(
                &src,
                "human",
                Some("ep1"),
                Some(9999),
                Some(&rev2),
                true,
                t0 + Duration::from_secs(1),
            )
            .unwrap();
        assert_ne!(op_rev, rev2);
        // Non-operator physical tick advance outside grace window flips to local takeover.
        let agent_rev = ledger
            .check(
                &src,
                "agent",
                None,
                Some(5000),
                Some(&op_rev),
                false,
                t0 + Duration::from_secs(2),
            )
            .unwrap();
        assert!(ledger
            .check(
                &src,
                "agent",
                None,
                Some(5500),
                Some(&agent_rev),
                false,
                t0 + Duration::from_secs(3),
            )
            .is_none());
        assert_eq!(
            ledger.summary(t0 + Duration::from_secs(3))[0]["mode"],
            "local"
        );
        // Retired operator epoch stays rejected.
        assert!(ledger
            .before_capture("100-200-300-400", Some("ep1"), t0 + Duration::from_secs(3))
            .is_none());
        // Toggle local off and stop cleanly.
        let local_rev = ledger.summary(t0 + Duration::from_secs(3))[0]["revision"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(ledger.toggle_local("100-200-300-400", &local_rev, t0 + Duration::from_secs(4)));
        assert!(ledger.mode("stopped", "100-200-300-400", t0 + Duration::from_secs(5)));
        assert!(ledger.summary(t0 + Duration::from_secs(5)).is_empty());
    }

    #[test]
    fn utf16_paging_and_replace_respect_surrogate_boundaries() {
        let s = "中文🦋ABC";
        let page = utf16_page(s, 0, 3).unwrap();
        assert_eq!(page["text"], "中文");
        assert_eq!(page["next"], 2);
        assert_eq!(page["has_more"], true);
        let page2 = utf16_page(s, 2, 4).unwrap();
        assert_eq!(page2["text"], "🦋AB");
        assert_eq!(page2["has_more"], true);
        assert!(utf16_page(s, 3, 2).is_err());

        let replaced = utf16_replace(s, 2, "🦋", "🚀").unwrap();
        assert_eq!(replaced, "中文🚀ABC");
        assert!(utf16_replace(s, 2, "wrong", "x").is_err());

        let long_clip = format!("{}🦋文", "文".repeat(2047));
        let c1 = utf16_clipboard_page(&long_clip, 0, 7).unwrap();
        assert_eq!(c1["next"], 2047);
        assert_eq!(c1["has_more"], true);
        let c2 = utf16_clipboard_page(&long_clip, 2047, 7).unwrap();
        assert_eq!(c2["text"], "🦋文");
        assert_eq!(c2["has_more"], false);
    }

    #[test]
    fn shell_blocklist_and_coordinate_mapping_work_across_negative_monitors() {
        for bad in [
            "cmd",
            "CMD.EXE",
            "powershell",
            "pwsh.exe",
            "wscript.exe",
            "cscript",
            "mshta.exe",
            "rundll32.exe",
            "Microsoft.WindowsTerminal_8wekyb3d8bbwe!wt",
        ] {
            assert!(is_blocked_windows_shell_app(bad), "should block {bad}");
        }
        assert!(!is_blocked_windows_shell_app("notepad.exe"));
        assert!(!is_blocked_windows_shell_app("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"));

        let pt = window_point_to_screen([-200, 30, 800, 400], 0.5, 0.25).unwrap();
        assert_eq!(pt, (200, 130));
        assert!(window_point_to_screen([0, 0, 100, 100], 1.0, 0.5).is_none());
        let abs = screen_to_sendinput_abs(-1920, 0, -1920, 0, 3840, 1080).unwrap();
        assert_eq!(abs, (0, 0));
        let abs_right = screen_to_sendinput_abs(1919, 1079, -1920, 0, 3840, 1080).unwrap();
        assert_eq!(abs_right, (65535, 65535));
        assert!(screen_to_sendinput_abs(1920, 0, -1920, 0, 3840, 1080).is_none());
    }

    #[test]
    fn windows_key_and_modifier_mappings_cover_shortcuts_and_aliases() {
        assert_eq!(windows_vk_for_modifier("primary"), Some(VK_CONTROL));
        assert_eq!(windows_vk_for_modifier("control"), Some(VK_CONTROL));
        assert_eq!(windows_vk_for_modifier("alt"), Some(VK_MENU));
        assert_eq!(windows_vk_for_modifier("option"), Some(VK_MENU));
        assert_eq!(windows_vk_for_modifier("command"), Some(VK_LWIN));
        assert_eq!(windows_vk_for_modifier("meta"), Some(VK_LWIN));
        assert_eq!(windows_vk_for_modifier("shift"), Some(VK_SHIFT));
        assert_eq!(windows_vk_for_modifier("bad"), None);

        assert_eq!(windows_semantic_shortcut("save"), Some((vec![VK_CONTROL], b'S' as u16)));
        assert_eq!(windows_semantic_shortcut("redo"), Some((vec![VK_CONTROL], b'Y' as u16)));
        assert_eq!(windows_vk_for_key("z"), Some(b'Z' as u16));
        assert_eq!(windows_vk_for_key("f12"), Some(VK_F1 + 11));
        assert_eq!(windows_vk_for_key("f13"), None);
        assert_eq!(windows_vk_for_key("enter"), Some(VK_RETURN));
        assert_eq!(windows_vk_for_key("delete"), Some(VK_DELETE));
    }
}
