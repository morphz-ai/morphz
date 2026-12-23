//! Bounded AT-SPI2 accessibility session over D-Bus (`zbus` blocking API)
//! plus desktop screen-lock detection via freedesktop/GNOME/Cinnamon ScreenSaver.
use super::super::protocol::{atspi_role_to_canonical, utf16_page, utf16_range_to_char_range};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use zbus::blocking::Connection;
use zbus::names::BusName;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

const MAX_CONTROLS_PAGE: usize = 24;
const MAX_TREE_DEPTH: usize = 24;
const MAX_WALK_STEPS: usize = 256;
const MAX_HIT_DEPTH: usize = 16;
const MAX_MENU_PAGE: usize = 24;
const MAX_APPS: usize = 64;
const MAX_TOP_WINDOWS: usize = 32;

// Official AtspiStateType bit indices from `atspi-constants.h`.
const ATSPI_STATE_CHECKED: u32 = 4;
const ATSPI_STATE_EDITABLE: u32 = 7;
const ATSPI_STATE_ENABLED: u32 = 8;
const ATSPI_STATE_FOCUSED: u32 = 12;
const ATSPI_STATE_HORIZONTAL: u32 = 14;
const ATSPI_STATE_SELECTED: u32 = 23;
const ATSPI_STATE_SENSITIVE: u32 = 24;
const ATSPI_STATE_VERTICAL: u32 = 29;

const ATSPI_COORD_TYPE_SCREEN: u32 = 0;

const SCREENSAVER_SERVICES: [(&str, &str, &str); 3] = [
    (
        "org.freedesktop.ScreenSaver",
        "/org/freedesktop/ScreenSaver",
        "org.freedesktop.ScreenSaver",
    ),
    (
        "org.gnome.ScreenSaver",
        "/org/gnome/ScreenSaver",
        "org.gnome.ScreenSaver",
    ),
    (
        "org.cinnamon.ScreenSaver",
        "/org/cinnamon/ScreenSaver",
        "org.cinnamon.ScreenSaver",
    ),
];

#[derive(Debug, Clone)]
struct AccRef {
    dest: String,
    path: String,
}

impl AccRef {
    fn from_pair(pair: (String, OwnedObjectPath)) -> Option<Self> {
        let path = pair.1.as_str().to_owned();
        if pair.0.is_empty() || path.is_empty() || path == "/org/a11y/atspi/null" {
            return None;
        }
        Some(Self { dest: pair.0, path })
    }
}

pub(super) struct AtspiSession {
    session_bus: Option<Connection>,
    a11y_bus: Option<Connection>,
    screensaver: Option<(&'static str, &'static str, &'static str)>,
}

impl AtspiSession {
    pub(super) fn connect() -> Self {
        let session_bus = Connection::session().ok();
        let screensaver = session_bus.as_ref().and_then(|conn| {
            SCREENSAVER_SERVICES
                .iter()
                .copied()
                .find(|&(dest, path, iface)| {
                    conn.call_method(Some(dest), path, Some(iface), "GetActive", &())
                        .ok()
                        .and_then(|r| r.body().deserialize::<bool>().ok())
                        .is_some()
                })
        });
        let a11y_bus = session_bus.as_ref().and_then(|conn| {
            let reply = conn
                .call_method(
                    Some("org.a11y.Bus"),
                    "/org/a11y/bus",
                    Some("org.a11y.Bus"),
                    "GetAddress",
                    &(),
                )
                .ok()?;
            let addr: String = reply.body().deserialize().ok()?;
            if addr.is_empty() {
                return None;
            }
            zbus::blocking::connection::Builder::address(addr.as_str())
                .ok()?
                .method_timeout(Duration::from_millis(350))
                .build()
                .ok()
        });
        Self {
            session_bus,
            a11y_bus,
            screensaver,
        }
    }

    pub(super) fn is_available(&self) -> bool {
        self.a11y_bus.is_some()
    }

    pub(super) fn is_screen_locked(&self) -> bool {
        let (Some(conn), Some((dest, path, iface))) = (&self.session_bus, self.screensaver) else {
            return false;
        };
        conn.call_method(Some(dest), path, Some(iface), "GetActive", &())
            .ok()
            .and_then(|r| r.body().deserialize::<bool>().ok())
            .unwrap_or(false)
    }

    fn bus(&self) -> Option<&Connection> {
        self.a11y_bus.as_ref()
    }

    fn get_prop<T: serde::de::DeserializeOwned + TryFrom<OwnedValue>>(
        &self,
        acc: &AccRef,
        iface: &str,
        prop: &str,
    ) -> Option<T> {
        let conn = self.bus()?;
        let reply = conn
            .call_method(
                Some(acc.dest.as_str()),
                acc.path.as_str(),
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &(iface, prop),
            )
            .ok()?;
        let val: OwnedValue = reply.body().deserialize().ok()?;
        T::try_from(val).ok()
    }

    fn get_name(&self, acc: &AccRef) -> String {
        self.get_prop::<String>(acc, "org.a11y.atspi.Accessible", "Name")
            .map(Self::short_str)
            .unwrap_or_default()
    }

    fn get_role_name(&self, acc: &AccRef) -> String {
        let Some(conn) = self.bus() else {
            return String::new();
        };
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.Accessible"),
            "GetRoleName",
            &(),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<String>().ok())
        .unwrap_or_default()
    }

    fn get_state_set(&self, acc: &AccRef) -> Vec<u32> {
        let Some(conn) = self.bus() else {
            return Vec::new();
        };
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.Accessible"),
            "GetState",
            &(),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<Vec<u32>>().ok())
        .unwrap_or_default()
    }

    fn has_state(states: &[u32], bit: u32) -> bool {
        let word = (bit / 32) as usize;
        let shift = bit % 32;
        states.get(word).is_some_and(|w| (w & (1 << shift)) != 0)
    }

    fn get_child_count(&self, acc: &AccRef) -> usize {
        self.get_prop::<i32>(acc, "org.a11y.atspi.Accessible", "ChildCount")
            .map(|c| c.max(0) as usize)
            .unwrap_or(0)
    }

    fn get_child_at(&self, acc: &AccRef, index: usize) -> Option<AccRef> {
        let conn = self.bus()?;
        let reply = conn
            .call_method(
                Some(acc.dest.as_str()),
                acc.path.as_str(),
                Some("org.a11y.atspi.Accessible"),
                "GetChildAtIndex",
                &(index as i32),
            )
            .ok()?;
        let pair: (String, OwnedObjectPath) = reply.body().deserialize().ok()?;
        AccRef::from_pair(pair)
    }

    fn get_parent(&self, acc: &AccRef) -> Option<AccRef> {
        let pair: (String, OwnedObjectPath) =
            self.get_prop(acc, "org.a11y.atspi.Accessible", "Parent")?;
        AccRef::from_pair(pair)
    }

    fn get_extents(&self, acc: &AccRef) -> Option<[i32; 4]> {
        let conn = self.bus()?;
        let reply = conn
            .call_method(
                Some(acc.dest.as_str()),
                acc.path.as_str(),
                Some("org.a11y.atspi.Component"),
                "GetExtents",
                &(ATSPI_COORD_TYPE_SCREEN),
            )
            .ok()?;
        let (x, y, w, h): (i32, i32, i32, i32) = reply.body().deserialize().ok()?;
        (w > 0 && h > 0).then_some([x, y, w, h])
    }

    fn get_bus_pid(&self, bus_name: &str) -> Option<u32> {
        let conn = self.bus()?;
        let name = BusName::try_from(bus_name).ok()?;
        let reply = conn
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "GetConnectionUnixProcessID",
                &(name.as_str()),
            )
            .ok()?;
        reply.body().deserialize::<u32>().ok()
    }

    fn get_text_char_count(&self, acc: &AccRef) -> Option<i32> {
        self.get_prop::<i32>(acc, "org.a11y.atspi.Text", "CharacterCount")
    }

    fn get_text_slice(&self, acc: &AccRef, start: i32, end: i32) -> Option<String> {
        let conn = self.bus()?;
        let reply = conn
            .call_method(
                Some(acc.dest.as_str()),
                acc.path.as_str(),
                Some("org.a11y.atspi.Text"),
                "GetText",
                &(start, end),
            )
            .ok()?;
        reply.body().deserialize::<String>().ok()
    }

    fn get_actions(&self, acc: &AccRef) -> Vec<(String, String, String)> {
        let Some(conn) = self.bus() else {
            return Vec::new();
        };
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.Action"),
            "GetActions",
            &(),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<Vec<(String, String, String)>>().ok())
        .unwrap_or_default()
    }

    fn do_action(&self, acc: &AccRef, index: i32) -> bool {
        let Some(conn) = self.bus() else {
            return false;
        };
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.Action"),
            "DoAction",
            &(index),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<bool>().ok())
        .unwrap_or(false)
    }

    fn set_text_contents(&self, acc: &AccRef, text: &str) -> bool {
        let Some(conn) = self.bus() else {
            return false;
        };
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.EditableText"),
            "SetTextContents",
            &(text),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<bool>().ok())
        .unwrap_or(false)
    }

    fn delete_text(&self, acc: &AccRef, start: i32, end: i32) -> bool {
        let Some(conn) = self.bus() else {
            return false;
        };
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.EditableText"),
            "DeleteText",
            &(start, end),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<bool>().ok())
        .unwrap_or(false)
    }

    fn insert_text(&self, acc: &AccRef, pos: i32, text: &str) -> bool {
        let Some(conn) = self.bus() else {
            return false;
        };
        let char_len = text.chars().count() as i32;
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.a11y.atspi.EditableText"),
            "InsertText",
            &(pos, text, char_len),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<bool>().ok())
        .unwrap_or(false)
    }

    fn get_value_range(&self, acc: &AccRef) -> Option<(f64, f64, f64)> {
        let cur = self.get_prop::<f64>(acc, "org.a11y.atspi.Value", "CurrentValue")?;
        let min = self
            .get_prop::<f64>(acc, "org.a11y.atspi.Value", "MinimumValue")
            .unwrap_or(0.0);
        let max = self
            .get_prop::<f64>(acc, "org.a11y.atspi.Value", "MaximumValue")
            .unwrap_or(1.0);
        Some((cur, min, max))
    }

    fn set_value_number(&self, acc: &AccRef, val: f64) -> bool {
        let Some(conn) = self.bus() else {
            return false;
        };
        let variant = zbus::zvariant::Value::from(val);
        conn.call_method(
            Some(acc.dest.as_str()),
            acc.path.as_str(),
            Some("org.freedesktop.DBus.Properties"),
            "Set",
            &("org.a11y.atspi.Value", "CurrentValue", variant),
        )
        .is_ok()
    }

    fn short_str(text: String) -> String {
        if text.chars().count() <= 256 {
            text
        } else {
            let mut out: String = text.chars().take(255).collect();
            out.push('…');
            out
        }
    }

    fn is_password(&self, acc: &AccRef) -> bool {
        self.get_role_name(acc)
            .trim()
            .eq_ignore_ascii_case("password text")
    }

    fn find_app(&self, pid: u32) -> Option<AccRef> {
        let root = AccRef {
            dest: "org.a11y.atspi.Registry".into(),
            path: "/org/a11y/atspi/accessible/root".into(),
        };
        let count = self.get_child_count(&root).min(MAX_APPS);
        let mut pid_cache: HashMap<String, Option<u32>> = HashMap::new();
        for i in 0..count {
            let Some(app) = self.get_child_at(&root, i) else {
                continue;
            };
            let app_pid = *pid_cache
                .entry(app.dest.clone())
                .or_insert_with(|| self.get_bus_pid(&app.dest));
            if app_pid == Some(pid) {
                return Some(app);
            }
        }
        None
    }

    fn bounds_close(a: [i32; 4], b: [i32; 4], tol: i32) -> bool {
        (0..4).all(|i| (a[i] - b[i]).abs() <= tol)
    }

    fn find_window(&self, pid: u32, title: &str, bounds: [i32; 4]) -> Option<AccRef> {
        let app = self.find_app(pid)?;
        let count = self.get_child_count(&app).min(MAX_TOP_WINDOWS);
        let mut exact: Option<AccRef> = None;
        let mut title_only: Option<AccRef> = None;
        let mut title_ambiguous = false;
        for i in 0..count {
            let Some(win) = self.get_child_at(&app, i) else {
                continue;
            };
            let name = self.get_name(&win);
            if let Some(ext) = self.get_extents(&win) {
                if Self::bounds_close(ext, bounds, 8) && (title.is_empty() || name == title) {
                    if exact.is_some() {
                        return None;
                    }
                    exact = Some(win);
                    continue;
                }
            }
            if !title.is_empty() && name == title {
                if title_only.is_some() {
                    title_ambiguous = true;
                } else {
                    title_only = Some(win);
                }
            }
        }
        exact.or_else(|| if title_ambiguous { None } else { title_only })
    }

    fn resolve_path(&self, root: &AccRef, path: &str) -> Option<AccRef> {
        if path.is_empty() {
            return Some(root.clone());
        }
        let mut current = root.clone();
        for part in path.split('.') {
            let idx: usize = part.parse().ok()?;
            current = self.get_child_at(&current, idx)?;
            if self.is_password(&current) {
                return None;
            }
        }
        Some(current)
    }

    fn describe_element(&self, acc: &AccRef, path: &str) -> Value {
        let role_raw = self.get_role_name(acc);
        let role = atspi_role_to_canonical(&role_raw);
        let states = self.get_state_set(acc);
        let label = self.get_name(acc);
        let bounds = self
            .get_extents(acc)
            .map(|r| json!([r[0], r[1], r[2], r[3]]))
            .unwrap_or_else(|| json!([]));
        let enabled = Self::has_state(&states, ATSPI_STATE_ENABLED)
            && Self::has_state(&states, ATSPI_STATE_SENSITIVE);
        let focused = Self::has_state(&states, ATSPI_STATE_FOCUSED);
        let selected = Self::has_state(&states, ATSPI_STATE_SELECTED);
        let checked = Self::has_state(&states, ATSPI_STATE_CHECKED);
        let writable = Self::has_state(&states, ATSPI_STATE_EDITABLE);
        let mut record = json!({
            "element": path,
            "role": role,
            "label": label,
            "identifier": "",
            "bounds": bounds,
            "enabled": enabled,
            "writable": writable,
            "focused": focused,
        });
        if selected {
            record["selected"] = json!(true);
        }
        if matches!(role, "checkbox" | "radio") {
            record["value"] = json!(if checked { 1 } else { 0 });
        }
        // Strictly bounded: read O(1) CharacterCount only, never materialize document text.
        if matches!(role, "textbox" | "document" | "combobox") {
            if let Some(count) = self.get_text_char_count(acc) {
                record["text_length"] = json!(count.max(0));
                record["range_editable"] = json!(writable);
            }
        } else if matches!(role, "scrollbar" | "slider") {
            if let Some((cur, min, max)) = self.get_value_range(acc) {
                let span = (max - min).max(f64::EPSILON);
                record["position"] = json!(((cur - min) / span).clamp(0.0, 1.0));
                if role == "scrollbar" {
                    let orientation = if Self::has_state(&states, ATSPI_STATE_HORIZONTAL)
                        && !Self::has_state(&states, ATSPI_STATE_VERTICAL)
                    {
                        "horizontal"
                    } else {
                        "vertical"
                    };
                    record["orientation"] = json!(orientation);
                }
            }
        }
        record
    }

    pub(super) fn controls(
        &self,
        pid: u32,
        title: &str,
        bounds: [i32; 4],
        cursor: Option<&str>,
    ) -> Value {
        if !self.is_available() {
            return json!({"accessibility": "atspi_unavailable"});
        }
        let Some(root) = self.find_window(pid, title, bounds) else {
            return json!({"accessibility": "window_not_identified"});
        };
        let mut stack: Vec<AccRef> = vec![root];
        let mut indices: Vec<usize> = Vec::new();
        let parts: Vec<&str> = match cursor {
            Some(c) => c.split('.').collect(),
            None => vec!["0"],
        };
        for part in parts {
            let Ok(idx) = part.parse::<usize>() else {
                return json!({"error": "element_cursor_expired"});
            };
            if !indices.is_empty() {
                let prev = *indices.last().unwrap();
                let Some(child) = self.get_child_at(stack.last().unwrap(), prev) else {
                    return json!({"error": "element_cursor_expired"});
                };
                if self.is_password(&child) {
                    return json!({"error": "element_cursor_expired"});
                }
                stack.push(child);
            }
            indices.push(idx);
        }

        let mut page = Vec::new();
        let mut limited = false;
        for _ in 0..MAX_WALK_STEPS {
            if stack.is_empty() || page.len() >= MAX_CONTROLS_PAGE {
                break;
            }
            let idx = *indices.last().unwrap();
            let Some(el) = self.get_child_at(stack.last().unwrap(), idx) else {
                stack.pop();
                indices.pop();
                if let Some(last) = indices.last_mut() {
                    *last += 1;
                }
                continue;
            };
            if !self.is_password(&el) {
                let path = indices
                    .iter()
                    .map(|i| i.to_string())
                    .collect::<Vec<_>>()
                    .join(".");
                page.push(self.describe_element(&el, &path));
                if indices.len() < MAX_TREE_DEPTH && self.get_child_count(&el) > 0 {
                    stack.push(el);
                    indices.push(0);
                    continue;
                }
                if indices.len() >= MAX_TREE_DEPTH {
                    limited = true;
                }
            }
            if let Some(last) = indices.last_mut() {
                *last += 1;
            }
        }
        let mut out = json!({"elements": page, "depth_limited": limited});
        if !indices.is_empty() {
            out["cursor"] = json!(indices
                .iter()
                .map(|i| i.to_string())
                .collect::<Vec<_>>()
                .join("."));
        }
        out
    }

    fn point_in_rect(r: [i32; 4], pt: (i32, i32)) -> bool {
        pt.0 >= r[0] && pt.0 < r[0] + r[2] && pt.1 >= r[1] && pt.1 < r[1] + r[3]
    }

    fn find_deepest_at_point(
        &self,
        root: &AccRef,
        pt: (i32, i32),
    ) -> Result<Option<AccRef>, &'static str> {
        let mut stack: Vec<(AccRef, usize)> = vec![(root.clone(), 0)];
        let mut best: Option<(usize, AccRef)> = None;
        let mut steps = 0usize;
        while let Some((el, depth)) = stack.pop() {
            steps += 1;
            if steps > MAX_WALK_STEPS {
                break;
            }
            let Some(ext) = self.get_extents(&el) else {
                continue;
            };
            if !Self::point_in_rect(ext, pt) {
                continue;
            }
            if self.is_password(&el) {
                return Err("point_unavailable");
            }
            if depth > 0 {
                match &best {
                    Some((bd, _)) if depth < *bd => {}
                    _ => best = Some((depth, el.clone())),
                }
            }
            if depth >= MAX_HIT_DEPTH {
                continue;
            }
            let count = self.get_child_count(&el).min(32);
            for i in (0..count).rev() {
                if let Some(c) = self.get_child_at(&el, i) {
                    stack.push((c, depth + 1));
                }
            }
        }
        Ok(best.map(|(_, el)| el))
    }

    pub(super) fn try_background_click(
        &self,
        pid: u32,
        title: &str,
        bounds: [i32; 4],
        screen_pt: (i32, i32),
    ) -> Result<bool, &'static str> {
        let Some(root) = self.find_window(pid, title, bounds) else {
            return Ok(false);
        };
        let conn = match self.bus() {
            Some(c) => c,
            None => return Ok(false),
        };
        let hit = conn
            .call_method(
                Some(root.dest.as_str()),
                root.path.as_str(),
                Some("org.a11y.atspi.Component"),
                "GetAccessibleAtPoint",
                &(screen_pt.0, screen_pt.1, ATSPI_COORD_TYPE_SCREEN),
            )
            .ok()
            .and_then(|r| r.body().deserialize::<(String, OwnedObjectPath)>().ok())
            .and_then(AccRef::from_pair);
        let candidate = match hit {
            Some(el) => Some(el),
            None => self.find_deepest_at_point(&root, screen_pt)?,
        };
        let Some(mut current) = candidate else {
            return Ok(false);
        };
        for _ in 0..4 {
            if self.is_password(&current) {
                return Err("point_unavailable");
            }
            let states = self.get_state_set(&current);
            if Self::has_state(&states, ATSPI_STATE_ENABLED) && self.do_action(&current, 0) {
                return Ok(true);
            }
            match self.get_parent(&current) {
                Some(p) => current = p,
                None => break,
            }
        }
        Ok(false)
    }

    fn find_focused_in_window(&self, root: &AccRef) -> Option<AccRef> {
        let mut stack: Vec<(AccRef, usize)> = vec![(root.clone(), 0)];
        for _ in 0..MAX_WALK_STEPS {
            let Some((el, depth)) = stack.pop() else {
                break;
            };
            let states = self.get_state_set(&el);
            if Self::has_state(&states, ATSPI_STATE_FOCUSED) {
                return Some(el);
            }
            if depth < MAX_HIT_DEPTH {
                let count = self.get_child_count(&el).min(32);
                for i in (0..count).rev() {
                    if let Some(c) = self.get_child_at(&el, i) {
                        stack.push((c, depth + 1));
                    }
                }
            }
        }
        None
    }

    pub(super) fn is_focused_password(&self, pid: u32, title: &str, bounds: [i32; 4]) -> bool {
        let Some(root) = self.find_window(pid, title, bounds) else {
            return false;
        };
        self.find_focused_in_window(&root)
            .is_some_and(|el| self.is_password(&el))
    }

    pub(super) fn is_focused_text_input(&self, pid: u32, title: &str, bounds: [i32; 4]) -> bool {
        let Some(root) = self.find_window(pid, title, bounds) else {
            return false;
        };
        let Some(el) = self.find_focused_in_window(&root) else {
            return false;
        };
        if self.is_password(&el) {
            return false;
        }
        let states = self.get_state_set(&el);
        Self::has_state(&states, ATSPI_STATE_ENABLED)
            && Self::has_state(&states, ATSPI_STATE_EDITABLE)
    }

    pub(super) fn element_action(
        &self,
        pid: u32,
        title: &str,
        bounds: [i32; 4],
        request: &Value,
    ) -> Value {
        let action = request["action"].as_str().unwrap_or_default();
        let path = request["element"].as_str().unwrap_or_default();
        let Some(root) = self.find_window(pid, title, bounds) else {
            return json!({"error": "window_not_identified"});
        };
        let Some(el) = self.resolve_path(&root, path) else {
            return json!({"error": "element_changed"});
        };
        if self.is_password(&el) || self.describe_element(&el, path) != request["expected_element"]
        {
            return json!({"error": "element_changed"});
        }
        let states = self.get_state_set(&el);
        let enabled = Self::has_state(&states, ATSPI_STATE_ENABLED);
        match action {
            "press" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                if self.do_action(&el, 0) {
                    json!({"delivered": true, "delivery": "background_atspi"})
                } else {
                    json!({"error": "accessibility_action_unavailable"})
                }
            }
            "show_menu" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                let actions = self.get_actions(&el);
                if let Some((idx, _)) = actions.iter().enumerate().find(|(_, (name, desc, _))| {
                    let n = name.to_ascii_lowercase();
                    let d = desc.to_ascii_lowercase();
                    n.contains("menu") || n.contains("popup") || d.contains("menu")
                }) {
                    if self.do_action(&el, idx as i32) {
                        return json!({"delivered": true, "delivery": "background_atspi"});
                    }
                }
                json!({"error": "accessibility_action_unavailable"})
            }
            "set_value" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                let Some(text) = request["text"].as_str() else {
                    return json!({"error": "invalid_element_action"});
                };
                if !Self::has_state(&states, ATSPI_STATE_EDITABLE) {
                    return json!({"error": "element_read_only"});
                }
                if self.set_text_contents(&el, text) {
                    json!({"delivered": true, "delivery": "background_atspi"})
                } else {
                    json!({"error": "accessibility_action_unavailable"})
                }
            }
            "read_text" => {
                let offset = request["offset"].as_u64().unwrap_or(0) as usize;
                let limit = request["limit"].as_u64().unwrap_or(2048) as usize;
                if !(2..=2048).contains(&limit) {
                    return json!({"error": "invalid_text_range"});
                }
                let Some(total_chars) = self.get_text_char_count(&el) else {
                    return json!({"error": "text_range_unavailable"});
                };
                let start_i32 = offset.min(total_chars.max(0) as usize) as i32;
                let end_i32 = offset
                    .saturating_add(limit)
                    .min(total_chars.max(0) as usize) as i32;
                let Some(slice) = self.get_text_slice(&el, start_i32, end_i32) else {
                    return json!({"error": "text_range_unavailable"});
                };
                // Return strictly bounded slice with exact char-based continuation cursor.
                let page = utf16_page(&slice, 0, limit)
                    .unwrap_or_else(|e| json!({"error": e.to_string()}));
                if page.get("error").is_some() {
                    return page;
                }
                let actual_chars = page["text"]
                    .as_str()
                    .map(|s| s.chars().count())
                    .unwrap_or(0) as i32;
                let next_pos = start_i32.saturating_add(actual_chars);
                let has_more = next_pos < total_chars;
                let mut out = json!({
                    "offset": start_i32,
                    "total": total_chars,
                    "text": page["text"],
                    "has_more": has_more,
                });
                if has_more {
                    out["next"] = json!(next_pos);
                }
                out
            }
            "replace_text" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                if !Self::has_state(&states, ATSPI_STATE_EDITABLE) {
                    return json!({"error": "element_read_only"});
                }
                let offset = request["offset"].as_u64().unwrap_or(0) as usize;
                let old_text = request["old_text"].as_str().unwrap_or_default();
                let replacement = request["text"].as_str().unwrap_or_default();
                let old_u16_len = old_text.encode_utf16().count();
                if old_text.is_empty() || old_u16_len > 2048 {
                    return json!({"error": "text_changed_observe_again"});
                }
                let start = offset as i32;
                let probe_end = offset.saturating_add(old_u16_len + 2) as i32;
                let Some(current_slice) = self.get_text_slice(&el, start, probe_end) else {
                    return json!({"error": "text_range_unavailable"});
                };
                let Ok((s_char, e_char)) =
                    utf16_range_to_char_range(&current_slice, 0, old_u16_len)
                else {
                    return json!({"error": "text_changed_observe_again"});
                };
                let matched: String = current_slice
                    .chars()
                    .skip(s_char)
                    .take(e_char - s_char)
                    .collect();
                if matched != old_text {
                    return json!({"error": "text_changed_observe_again"});
                }
                let abs_start = start + s_char as i32;
                let abs_end = start + e_char as i32;
                if self.delete_text(&el, abs_start, abs_end)
                    && self.insert_text(&el, abs_start, replacement)
                {
                    json!({"delivered": true, "delivery": "background_atspi"})
                } else {
                    json!({"error": "accessibility_action_unavailable"})
                }
            }
            "set_scroll" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                let Some(pos) = request["position"]
                    .as_f64()
                    .filter(|p| (0.0..=1.0).contains(p))
                else {
                    return json!({"error": "invalid_scroll_position"});
                };
                let Some((_, min, max)) = self.get_value_range(&el) else {
                    return json!({"error": "accessibility_action_unavailable"});
                };
                let target = min + (max - min) * pos;
                if self.set_value_number(&el, target) {
                    json!({"delivered": true, "delivery": "background_atspi"})
                } else {
                    json!({"error": "accessibility_action_unavailable"})
                }
            }
            _ => json!({"error": "invalid_element_action"}),
        }
    }

    pub(super) fn detect_shown_menu(
        &self,
        pid: u32,
        title: &str,
        bounds: [i32; 4],
    ) -> Option<Value> {
        let root = self.find_window(pid, title, bounds)?;
        let focused = self.find_focused_in_window(&root)?;
        let role = atspi_role_to_canonical(&self.get_role_name(&focused));
        let menu = if role == "menu" {
            focused
        } else if role == "menuitem" {
            self.get_parent(&focused)?
        } else {
            return None;
        };
        if atspi_role_to_canonical(&self.get_role_name(&menu)) != "menu" {
            return None;
        }
        Some(json!({"dest": menu.dest, "path": menu.path}))
    }

    fn acc_from_value(v: &Value) -> Option<AccRef> {
        Some(AccRef {
            dest: v["dest"].as_str()?.to_owned(),
            path: v["path"].as_str()?.to_owned(),
        })
    }

    fn menu_entry(&self, item: &AccRef, index: usize) -> Option<Value> {
        let title = self.get_name(item);
        if title.is_empty() {
            return None;
        }
        let states = self.get_state_set(item);
        let enabled = Self::has_state(&states, ATSPI_STATE_ENABLED);
        let bounds = self
            .get_extents(item)
            .map(|r| json!([r[0], r[1], r[2], r[3]]))
            .unwrap_or_else(|| json!([]));
        Some(json!({
            "index": index,
            "title": title,
            "enabled": enabled,
            "bounds": bounds,
        }))
    }

    pub(super) fn menu_page(&self, out: &mut Value, menu_val: &Value, offset: usize) {
        let Some(menu) = Self::acc_from_value(menu_val) else {
            return;
        };
        let count = self.get_child_count(&menu).min(129);
        let mut entries = Vec::new();
        for i in offset..count.min(offset + MAX_MENU_PAGE) {
            if let Some(item) = self.get_child_at(&menu, i) {
                if let Some(entry) = self.menu_entry(&item, i) {
                    entries.push(entry);
                }
            }
        }
        out["menu"] = json!(entries);
        out["menu_offset"] = json!(offset);
        if count > offset + MAX_MENU_PAGE {
            out["menu_next"] = json!(offset + MAX_MENU_PAGE);
        }
    }

    fn find_menu_bar(&self, root: &AccRef) -> Option<AccRef> {
        let mut stack = vec![(root.clone(), 0usize)];
        for _ in 0..64 {
            let Some((el, depth)) = stack.pop() else {
                break;
            };
            if atspi_role_to_canonical(&self.get_role_name(&el)) == "menubar" {
                return Some(el);
            }
            if depth < 3 {
                let count = self.get_child_count(&el).min(12);
                for i in (0..count).rev() {
                    if let Some(child) = self.get_child_at(&el, i) {
                        stack.push((child, depth + 1));
                    }
                }
            }
        }
        None
    }

    pub(super) fn menu_action(
        &self,
        pid: u32,
        title: &str,
        bounds: [i32; 4],
        request: &Value,
    ) -> Value {
        let action = request["action"].as_str().unwrap_or_default();
        let target = if action == "menu_item" {
            let idx = request["index"].as_u64().unwrap_or(0) as usize;
            let Some(menu_val) = self.detect_shown_menu(pid, title, bounds) else {
                return json!({"error": "menu_item_changed"});
            };
            let Some(menu) = Self::acc_from_value(&menu_val) else {
                return json!({"error": "menu_item_changed"});
            };
            let Some(item) = self.get_child_at(&menu, idx) else {
                return json!({"error": "menu_item_changed"});
            };
            if self.menu_entry(&item, idx).as_ref() != request.get("expected_menu_item") {
                return json!({"error": "menu_item_changed"});
            }
            item
        } else {
            let Some(root) = self.find_window(pid, title, bounds) else {
                return json!({"error": "window_not_identified"});
            };
            let Some(mut parent) = self.find_menu_bar(&root) else {
                return json!({"error": "menu_item_not_found"});
            };
            let Some(path) = request["menu_path"].as_array() else {
                return json!({"error": "menu_item_not_found"});
            };
            let mut found = None;
            for (step, raw_title) in path.iter().enumerate() {
                let Some(wanted) = raw_title.as_str() else {
                    return json!({"error": "menu_item_not_found"});
                };
                let count = self.get_child_count(&parent);
                if count > 128 {
                    return json!({"error": "menu_too_large_use_visible_menu"});
                }
                let mut matched = None;
                for i in 0..count {
                    let Some(entry) = self.get_child_at(&parent, i) else {
                        continue;
                    };
                    if self.get_name(&entry) == wanted {
                        if matched.is_some() {
                            return json!({"error": "menu_item_ambiguous"});
                        }
                        matched = Some(entry);
                    }
                }
                let Some(item) = matched else {
                    return json!({"error": "menu_item_not_found"});
                };
                if step + 1 < path.len() {
                    let _ = self.do_action(&item, 0);
                    parent = item;
                } else {
                    found = Some(item);
                }
            }
            let Some(item) = found else {
                return json!({"error": "menu_item_not_found"});
            };
            item
        };
        let states = self.get_state_set(&target);
        if !Self::has_state(&states, ATSPI_STATE_ENABLED) {
            return json!({"error": "menu_item_disabled"});
        }
        if self.do_action(&target, 0) {
            json!({"delivered": true, "delivery": "background_atspi"})
        } else {
            json!({"error": "accessibility_action_unavailable"})
        }
    }
}
