#![allow(non_upper_case_globals)]
//! Bounded UI Automation (UIA) MTA session for Windows: control tree paging,
//! background semantic actions (Invoke/Toggle/Select/Expand/Value/Text/Scroll),
//! menu bar & popup menu enumeration/selection, and password protection checks.
use super::super::protocol::{utf16_page, utf16_replace};
use super::win32;
use serde_json::{json, Value};
use windows::core::BSTR;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern, IUIAutomationRangeValuePattern,
    IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern, IUIAutomationTextPattern,
    IUIAutomationTogglePattern, IUIAutomationTreeWalker, IUIAutomationValuePattern, ScrollAmount,
    ScrollAmount_LargeDecrement, ScrollAmount_LargeIncrement, ScrollAmount_NoAmount,
    ScrollAmount_SmallDecrement, ScrollAmount_SmallIncrement, ToggleState_On,
    UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_ExpandCollapsePatternId,
    UIA_HyperlinkControlTypeId, UIA_InvokePatternId, UIA_ListItemControlTypeId,
    UIA_MenuBarControlTypeId, UIA_MenuControlTypeId, UIA_MenuItemControlTypeId,
    UIA_PaneControlTypeId, UIA_RadioButtonControlTypeId, UIA_RangeValuePatternId,
    UIA_ScrollBarControlTypeId, UIA_ScrollPatternId, UIA_SelectionItemPatternId,
    UIA_SliderControlTypeId, UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_TextPatternId,
    UIA_TogglePatternId, UIA_TreeItemControlTypeId, UIA_ValuePatternId, UIA_WindowControlTypeId,
    UIA_CONTROLTYPE_ID,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetWindow, PostMessageW, GA_ROOT, GW_OWNER, WM_CONTEXTMENU,
};

const MAX_CONTROLS_PAGE: usize = 24;
const MAX_TREE_DEPTH: usize = 24;
const MAX_WALK_STEPS: usize = 256;
const MAX_MENU_PAGE: usize = 24;
const MAX_UIA_TEXT_CHARS: i32 = 65_536;
const MAX_HIT_DEPTH: usize = 16;

pub(super) struct UiaSession {
    automation: IUIAutomation,
    walker: IUIAutomationTreeWalker,
    com_initialized: bool,
}

impl Drop for UiaSession {
    fn drop(&mut self) {
        if self.com_initialized {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

impl UiaSession {
    pub(super) fn new() -> Option<Self> {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            let com_initialized = hr.is_ok();
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                    .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
                    .ok()?;
            let walker = automation.ControlViewWalker().ok()?;
            Some(Self {
                automation,
                walker,
                com_initialized,
            })
        }
    }

    fn root(&self, hwnd: HWND) -> Option<IUIAutomationElement> {
        unsafe { self.automation.ElementFromHandle(hwnd).ok() }
    }

    fn short_str(s: BSTR) -> String {
        let text = s.to_string();
        if text.chars().count() <= 256 {
            text
        } else {
            let mut out: String = text.chars().take(255).collect();
            out.push('…');
            out
        }
    }

    fn role_name(ct: UIA_CONTROLTYPE_ID) -> &'static str {
        match ct {
            UIA_ButtonControlTypeId => "button",
            UIA_CheckBoxControlTypeId => "checkbox",
            UIA_ComboBoxControlTypeId => "combobox",
            UIA_DocumentControlTypeId => "document",
            UIA_EditControlTypeId => "textbox",
            UIA_HyperlinkControlTypeId => "link",
            UIA_ListItemControlTypeId => "listitem",
            UIA_MenuBarControlTypeId => "menubar",
            UIA_MenuControlTypeId => "menu",
            UIA_MenuItemControlTypeId => "menuitem",
            UIA_PaneControlTypeId => "pane",
            UIA_RadioButtonControlTypeId => "radio",
            UIA_ScrollBarControlTypeId => "scrollbar",
            UIA_SliderControlTypeId => "slider",
            UIA_TabItemControlTypeId => "tab",
            UIA_TextControlTypeId => "text",
            UIA_TreeItemControlTypeId => "treeitem",
            UIA_WindowControlTypeId => "window",
            _ => "control",
        }
    }

    fn is_password(el: &IUIAutomationElement) -> bool {
        unsafe { el.CurrentIsPassword().is_ok_and(|b| b.as_bool()) }
    }

    fn element_belongs_to_window(&self, el: &IUIAutomationElement, hwnd: HWND) -> bool {
        unsafe {
            let mut current = el.clone();
            for _ in 0..48 {
                if let Ok(native) = current.CurrentNativeWindowHandle() {
                    if !native.is_invalid() && !native.0.is_null() {
                        return native == hwnd || GetAncestor(native, GA_ROOT) == hwnd;
                    }
                }
                match self.walker.GetParentElement(&current) {
                    Ok(parent) => current = parent,
                    Err(_) => break,
                }
            }
            false
        }
    }

    fn child_at(
        &self,
        parent: &IUIAutomationElement,
        target_index: usize,
    ) -> Option<IUIAutomationElement> {
        unsafe {
            let mut child = self.walker.GetFirstChildElement(parent).ok()?;
            for _ in 0..target_index {
                child = self.walker.GetNextSiblingElement(&child).ok()?;
            }
            Some(child)
        }
    }

    fn resolve_path(
        &self,
        root: &IUIAutomationElement,
        path: &str,
    ) -> Option<IUIAutomationElement> {
        if path.is_empty() {
            return Some(root.clone());
        }
        let mut current = root.clone();
        for part in path.split('.') {
            let index: usize = part.parse().ok()?;
            current = self.child_at(&current, index)?;
            if Self::is_password(&current) {
                return None;
            }
        }
        Some(current)
    }

    fn truncate_utf16(text: String, max_units: usize) -> (String, bool) {
        let mut units = 0usize;
        let mut byte_end = 0usize;
        for ch in text.chars() {
            let need = ch.len_utf16();
            if units + need > max_units {
                return (text[..byte_end].to_owned(), true);
            }
            units += need;
            byte_end += ch.len_utf8();
        }
        (text, false)
    }

    fn read_bounded_text(el: &IUIAutomationElement, max_chars: i32) -> Option<(String, bool)> {
        let max_units = max_chars.max(1) as usize;
        unsafe {
            if let Ok(pattern) =
                el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            {
                if let Ok(range) = pattern.DocumentRange() {
                    if let Ok(text) = range.GetText(max_chars.saturating_add(1)) {
                        return Some(Self::truncate_utf16(text.to_string(), max_units));
                    }
                }
            }
            if let Ok(pattern) =
                el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            {
                if let Ok(text) = pattern.CurrentValue() {
                    return Some(Self::truncate_utf16(text.to_string(), max_units));
                }
            }
            None
        }
    }

    fn is_writable(el: &IUIAutomationElement) -> bool {
        unsafe {
            if let Ok(pattern) =
                el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            {
                return pattern.CurrentIsReadOnly().is_ok_and(|ro| !ro.as_bool());
            }
            if let Ok(pattern) =
                el.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
            {
                return pattern.CurrentIsReadOnly().is_ok_and(|ro| !ro.as_bool());
            }
            false
        }
    }

    fn describe_element(el: &IUIAutomationElement, path: &str) -> Value {
        unsafe {
            let ct = el.CurrentControlType().unwrap_or(UIA_CONTROLTYPE_ID(0));
            let role = Self::role_name(ct);
            let label = el.CurrentName().map(Self::short_str).unwrap_or_default();
            let identifier = el
                .CurrentAutomationId()
                .map(Self::short_str)
                .unwrap_or_default();
            let bounds = el
                .CurrentBoundingRectangle()
                .ok()
                .filter(|r| r.right > r.left && r.bottom > r.top)
                .map(|r| json!([r.left, r.top, r.right - r.left, r.bottom - r.top]))
                .unwrap_or_else(|| json!([]));
            let enabled = el
                .CurrentIsEnabled()
                .map(|b| json!(b.as_bool()))
                .unwrap_or(Value::Null);
            let writable = Self::is_writable(el);
            let mut record = json!({
                "element": path,
                "role": role,
                "label": label,
                "identifier": identifier,
                "bounds": bounds,
                "enabled": enabled,
                "writable": writable,
            });
            if let Ok(focused) = el.CurrentHasKeyboardFocus() {
                record["focused"] = json!(focused.as_bool());
            }
            if let Ok(sel) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            ) {
                if let Ok(selected) = sel.CurrentIsSelected() {
                    record["selected"] = json!(selected.as_bool());
                }
            }
            if let Ok(toggle) =
                el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            {
                if let Ok(state) = toggle.CurrentToggleState() {
                    record["value"] = json!(if state == ToggleState_On { 1 } else { 0 });
                }
            } else if let Ok(range) =
                el.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
            {
                if let Ok(val) = range.CurrentValue() {
                    record["value"] = json!(val);
                }
            }
            if matches!(
                ct,
                UIA_EditControlTypeId | UIA_DocumentControlTypeId | UIA_ComboBoxControlTypeId
            ) {
                if let Some((text, truncated)) = Self::read_bounded_text(el, MAX_UIA_TEXT_CHARS) {
                    record["text_length"] = json!(text.encode_utf16().count());
                    record["range_editable"] = json!(writable && !truncated);
                    if truncated {
                        record["text_truncated"] = json!(true);
                    }
                }
            } else if ct == UIA_ScrollBarControlTypeId {
                if let Ok(scroll) =
                    el.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                {
                    let v = scroll.CurrentVerticalScrollPercent().ok();
                    let h = scroll.CurrentHorizontalScrollPercent().ok();
                    if let Some(val) = v.filter(|p| (0.0..=100.0).contains(p)) {
                        record["orientation"] = json!("vertical");
                        record["position"] = json!(val / 100.0);
                    } else if let Some(val) = h.filter(|p| (0.0..=100.0).contains(p)) {
                        record["orientation"] = json!("horizontal");
                        record["position"] = json!(val / 100.0);
                    }
                }
            }
            record
        }
    }

    pub(super) fn controls(&self, hwnd: HWND, cursor: Option<&str>) -> Value {
        let Some(root) = self.root(hwnd) else {
            return json!({"error": "window_not_identified"});
        };
        let mut stack: Vec<IUIAutomationElement> = vec![root];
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
                let Some(child) = self.child_at(stack.last().unwrap(), prev) else {
                    return json!({"error": "element_cursor_expired"});
                };
                if Self::is_password(&child) {
                    return json!({"error": "element_cursor_expired"});
                }
                stack.push(child);
            }
            indices.push(idx);
        }

        let mut page: Vec<Value> = Vec::new();
        let mut limited = false;
        for _ in 0..MAX_WALK_STEPS {
            if stack.is_empty() || page.len() >= MAX_CONTROLS_PAGE {
                break;
            }
            let idx = *indices.last().unwrap();
            let Some(el) = self.child_at(stack.last().unwrap(), idx) else {
                stack.pop();
                indices.pop();
                if let Some(last) = indices.last_mut() {
                    *last += 1;
                }
                continue;
            };
            if !Self::is_password(&el) {
                let path = indices
                    .iter()
                    .map(|i| i.to_string())
                    .collect::<Vec<_>>()
                    .join(".");
                page.push(Self::describe_element(&el, &path));
                if indices.len() < MAX_TREE_DEPTH {
                    stack.push(el);
                    indices.push(0);
                    continue;
                }
                limited = true;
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

    fn trigger_element(el: &IUIAutomationElement) -> bool {
        unsafe {
            if let Ok(invoke) =
                el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            {
                return invoke.Invoke().is_ok();
            }
            if let Ok(toggle) =
                el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            {
                return toggle.Toggle().is_ok();
            }
            if let Ok(sel) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            ) {
                return sel.Select().is_ok();
            }
            if let Ok(ec) = el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                UIA_ExpandCollapsePatternId,
            ) {
                return ec.Expand().is_ok();
            }
            false
        }
    }

    fn point_in_element(el: &IUIAutomationElement, screen_pt: (i32, i32)) -> bool {
        unsafe {
            el.CurrentBoundingRectangle().is_ok_and(|r| {
                r.right > r.left
                    && r.bottom > r.top
                    && screen_pt.0 >= r.left
                    && screen_pt.0 < r.right
                    && screen_pt.1 >= r.top
                    && screen_pt.1 < r.bottom
            })
        }
    }

    fn find_deepest_element_at_point(
        &self,
        hwnd: HWND,
        screen_pt: (i32, i32),
    ) -> Result<Option<IUIAutomationElement>, &'static str> {
        let Some(root) = self.root(hwnd) else {
            return Ok(None);
        };
        let mut stack: Vec<(IUIAutomationElement, usize)> = vec![(root, 0)];
        let mut best: Option<(usize, IUIAutomationElement)> = None;
        let mut steps = 0usize;
        while let Some((el, depth)) = stack.pop() {
            steps += 1;
            if steps > MAX_WALK_STEPS {
                break;
            }
            if !Self::point_in_element(&el, screen_pt) {
                continue;
            }
            if Self::is_password(&el) {
                return Err("point_unavailable");
            }
            let enabled = unsafe { el.CurrentIsEnabled().is_ok_and(|b| b.as_bool()) };
            if depth > 0 && enabled {
                match &best {
                    Some((best_depth, _)) if depth < *best_depth => {}
                    _ => best = Some((depth, el.clone())),
                }
            }
            if depth >= MAX_HIT_DEPTH {
                continue;
            }
            unsafe {
                if let Ok(mut child) = self.walker.GetFirstChildElement(&el) {
                    let mut children = Vec::new();
                    for _ in 0..64 {
                        children.push(child.clone());
                        match self.walker.GetNextSiblingElement(&child) {
                            Ok(next) => child = next,
                            Err(_) => break,
                        }
                    }
                    for c in children.into_iter().rev() {
                        stack.push((c, depth + 1));
                    }
                }
            }
        }
        Ok(best.map(|(_, el)| el))
    }

    fn trigger_with_ancestors(
        &self,
        hwnd: HWND,
        start: IUIAutomationElement,
    ) -> Result<bool, &'static str> {
        let mut current = start;
        for _ in 0..4 {
            if Self::is_password(&current) {
                return Err("point_unavailable");
            }
            if !self.element_belongs_to_window(&current, hwnd) {
                return Ok(false);
            }
            let enabled = unsafe { current.CurrentIsEnabled().is_ok_and(|b| b.as_bool()) };
            if enabled && Self::trigger_element(&current) {
                return Ok(true);
            }
            match unsafe { self.walker.GetParentElement(&current) } {
                Ok(parent) => current = parent,
                Err(_) => break,
            }
        }
        Ok(false)
    }

    pub(super) fn try_background_click(
        &self,
        hwnd: HWND,
        screen_pt: (i32, i32),
    ) -> Result<bool, &'static str> {
        let pt = POINT {
            x: screen_pt.0,
            y: screen_pt.1,
        };
        if let Ok(hit) = unsafe { self.automation.ElementFromPoint(pt) } {
            if self.element_belongs_to_window(&hit, hwnd) {
                return self.trigger_with_ancestors(hwnd, hit);
            }
        }
        // Fallback for occluded windows where ElementFromPoint returns the covering window.
        let Some(hit) = self.find_deepest_element_at_point(hwnd, screen_pt)? else {
            return Ok(false);
        };
        self.trigger_with_ancestors(hwnd, hit)
    }

    pub(super) fn try_background_scroll(
        &self,
        hwnd: HWND,
        screen_pt: (i32, i32),
        horizontal: bool,
        delta: i32,
    ) -> bool {
        let pt = POINT {
            x: screen_pt.0,
            y: screen_pt.1,
        };
        let mut start = unsafe { self.automation.ElementFromPoint(pt) }
            .ok()
            .filter(|hit| self.element_belongs_to_window(hit, hwnd));
        if start.is_none() {
            start = self
                .find_deepest_element_at_point(hwnd, screen_pt)
                .ok()
                .flatten();
        }
        let Some(mut current) = start else {
            return false;
        };
        let amount = if delta.abs() >= 240 {
            if delta > 0 {
                ScrollAmount_LargeDecrement
            } else {
                ScrollAmount_LargeIncrement
            }
        } else if delta > 0 {
            ScrollAmount_SmallDecrement
        } else {
            ScrollAmount_SmallIncrement
        };
        for _ in 0..8 {
            if !self.element_belongs_to_window(&current, hwnd) {
                return false;
            }
            if let Ok(scroll) = unsafe {
                current.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            } {
                let (h, v): (ScrollAmount, ScrollAmount) = if horizontal {
                    (amount, ScrollAmount_NoAmount)
                } else {
                    (ScrollAmount_NoAmount, amount)
                };
                if unsafe { scroll.Scroll(h, v) }.is_ok() {
                    return true;
                }
            }
            match unsafe { self.walker.GetParentElement(&current) } {
                Ok(parent) => current = parent,
                Err(_) => break,
            }
        }
        false
    }

    pub(super) fn is_focused_password(&self, hwnd: HWND) -> bool {
        let Ok(focused) = (unsafe { self.automation.GetFocusedElement() }) else {
            return false;
        };
        self.element_belongs_to_window(&focused, hwnd) && Self::is_password(&focused)
    }

    pub(super) fn is_focused_text_input(&self, hwnd: HWND) -> bool {
        let Ok(focused) = (unsafe { self.automation.GetFocusedElement() }) else {
            return false;
        };
        if !self.element_belongs_to_window(&focused, hwnd) || Self::is_password(&focused) {
            return false;
        }
        let ct = unsafe {
            focused
                .CurrentControlType()
                .unwrap_or(UIA_CONTROLTYPE_ID(0))
        };
        matches!(
            ct,
            UIA_EditControlTypeId | UIA_DocumentControlTypeId | UIA_ComboBoxControlTypeId
        ) && unsafe { focused.CurrentIsEnabled().is_ok_and(|b| b.as_bool()) }
            && Self::is_writable(&focused)
    }

    pub(super) fn element_action(&self, hwnd: HWND, win: &Value, request: &Value) -> Value {
        let action = request["action"].as_str().unwrap_or_default();
        let path = request["element"].as_str().unwrap_or_default();
        let Some(root) = self.root(hwnd) else {
            return json!({"error": "window_not_identified"});
        };
        let Some(el) = self.resolve_path(&root, path) else {
            return json!({"error": "element_changed"});
        };
        if Self::is_password(&el)
            || Self::describe_element(&el, path) != request["expected_element"]
        {
            return json!({"error": "element_changed"});
        }
        if !win32::is_desktop_unlocked()
            || win32::lookup_window(win["window"].as_str().unwrap_or_default()).is_none()
        {
            return json!({"error": "window_changed"});
        }
        let enabled = unsafe { el.CurrentIsEnabled().is_ok_and(|b| b.as_bool()) };
        match action {
            "read_text" => {
                let Some((text, truncated)) = Self::read_bounded_text(&el, MAX_UIA_TEXT_CHARS)
                else {
                    return json!({"error": "text_range_unavailable"});
                };
                let offset = request["offset"].as_u64().unwrap_or(0) as usize;
                let limit = request["limit"].as_u64().unwrap_or(2048) as usize;
                if truncated && offset.saturating_add(limit) >= text.encode_utf16().count() {
                    return json!({"error": "text_range_unavailable"});
                }
                let mut page = match utf16_page(&text, offset, limit) {
                    Ok(v) => v,
                    Err(e) => return json!({"error": e.to_string()}),
                };
                if truncated {
                    page["truncated"] = json!(true);
                }
                page
            }
            "replace_text" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                let Some((text, truncated)) = Self::read_bounded_text(&el, MAX_UIA_TEXT_CHARS)
                else {
                    return json!({"error": "text_range_unavailable"});
                };
                if truncated {
                    return json!({"error": "text_too_large_use_focus_edit"});
                }
                let offset = request["offset"].as_u64().unwrap_or(0) as usize;
                let old = request["old_text"].as_str().unwrap_or_default();
                let replacement = request["text"].as_str().unwrap_or_default();
                let updated = match utf16_replace(&text, offset, old, replacement) {
                    Ok(v) => v,
                    Err(e) => return json!({"error": e.to_string()}),
                };
                unsafe {
                    let Ok(val) =
                        el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    else {
                        return json!({"error": "range_edit_unavailable"});
                    };
                    if val.CurrentIsReadOnly().is_ok_and(|ro| ro.as_bool()) {
                        return json!({"error": "element_read_only"});
                    }
                    if val.SetValue(&BSTR::from(updated)).is_ok() {
                        json!({"delivered": true, "delivery": "background_uia"})
                    } else {
                        json!({"error": "accessibility_action_unavailable"})
                    }
                }
            }
            "press" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                if Self::trigger_element(&el) {
                    json!({"delivered": true, "delivery": "background_uia"})
                } else {
                    json!({"error": "accessibility_action_unavailable"})
                }
            }
            "show_menu" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                unsafe {
                    if let Ok(ec) = el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                        UIA_ExpandCollapsePatternId,
                    ) {
                        if ec.Expand().is_ok() {
                            return json!({"delivered": true, "delivery": "background_uia"});
                        }
                    }
                    if let Ok(r) = el.CurrentBoundingRectangle() {
                        let cx = (r.left + r.right) / 2;
                        let cy = (r.top + r.bottom) / 2;
                        let lparam = LPARAM(((cy & 0xffff) << 16 | (cx & 0xffff)) as isize);
                        let _ = PostMessageW(hwnd, WM_CONTEXTMENU, WPARAM(hwnd.0 as usize), lparam);
                        return json!({"delivered": true, "delivery": "background_uia"});
                    }
                    json!({"error": "accessibility_action_unavailable"})
                }
            }
            "set_value" => {
                if !enabled {
                    return json!({"error": "element_disabled"});
                }
                let Some(text) = request["text"].as_str() else {
                    return json!({"error": "invalid_element_action"});
                };
                unsafe {
                    let Ok(val) =
                        el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    else {
                        return json!({"error": "element_read_only"});
                    };
                    if val.CurrentIsReadOnly().is_ok_and(|ro| ro.as_bool()) {
                        return json!({"error": "element_read_only"});
                    }
                    if val.SetValue(&BSTR::from(text)).is_ok() {
                        json!({"delivered": true, "delivery": "background_uia"})
                    } else {
                        json!({"error": "accessibility_action_unavailable"})
                    }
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
                let horizontal =
                    request["expected_element"]["orientation"].as_str() == Some("horizontal");
                let (h, v) = if horizontal {
                    (pos * 100.0, -1.0)
                } else {
                    (-1.0, pos * 100.0)
                };
                unsafe {
                    let Ok(scroll) =
                        el.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                    else {
                        return json!({"error": "accessibility_action_unavailable"});
                    };
                    if scroll.SetScrollPercent(h, v).is_ok() {
                        json!({"delivered": true, "delivery": "background_uia"})
                    } else {
                        json!({"error": "accessibility_action_unavailable"})
                    }
                }
            }
            _ => json!({"error": "invalid_element_action"}),
        }
    }

    fn menu_children(&self, menu: &IUIAutomationElement) -> Vec<IUIAutomationElement> {
        let mut items = Vec::new();
        unsafe {
            let Ok(mut child) = self.walker.GetFirstChildElement(menu) else {
                return items;
            };
            for _ in 0..129 {
                items.push(child.clone());
                match self.walker.GetNextSiblingElement(&child) {
                    Ok(next) => child = next,
                    Err(_) => break,
                }
            }
        }
        items
    }

    fn menu_entry(item: &IUIAutomationElement, index: usize) -> Option<Value> {
        unsafe {
            let title = item.CurrentName().map(Self::short_str).unwrap_or_default();
            if title.is_empty() {
                return None;
            }
            let enabled = item.CurrentIsEnabled().is_ok_and(|b| b.as_bool());
            let bounds = item
                .CurrentBoundingRectangle()
                .ok()
                .filter(|r| r.right > r.left && r.bottom > r.top)
                .map(|r| json!([r.left, r.top, r.right - r.left, r.bottom - r.top]))
                .unwrap_or_else(|| json!([]));
            Some(json!({
                "index": index,
                "title": title,
                "enabled": enabled,
                "bounds": bounds,
            }))
        }
    }

    pub(super) fn detect_shown_menu(&self, hwnd: HWND, pid: u32) -> Option<IUIAutomationElement> {
        let Ok(focused) = (unsafe { self.automation.GetFocusedElement() }) else {
            return None;
        };
        let focused_pid = unsafe { focused.CurrentProcessId().unwrap_or(0) } as u32;
        if focused_pid != pid {
            return None;
        }
        let ct = unsafe {
            focused
                .CurrentControlType()
                .unwrap_or(UIA_CONTROLTYPE_ID(0))
        };
        let menu = if ct == UIA_MenuControlTypeId {
            focused
        } else if ct == UIA_MenuItemControlTypeId {
            unsafe { self.walker.GetParentElement(&focused).ok()? }
        } else {
            return None;
        };
        if unsafe { menu.CurrentControlType().ok() } == Some(UIA_MenuControlTypeId) {
            if let Ok(menu_hwnd) = unsafe { menu.CurrentNativeWindowHandle() } {
                if !menu_hwnd.is_invalid() && !menu_hwnd.0.is_null() {
                    let owner = unsafe { GetWindow(menu_hwnd, GW_OWNER).unwrap_or_default() };
                    if !owner.is_invalid() && !owner.0.is_null() && owner != hwnd {
                        return None;
                    }
                }
            }
            Some(menu)
        } else {
            None
        }
    }

    pub(super) fn menu_page(&self, out: &mut Value, menu: &IUIAutomationElement, offset: usize) {
        let all = self.menu_children(menu);
        let mut entries = Vec::new();
        for (i, item) in all.iter().enumerate().skip(offset).take(MAX_MENU_PAGE) {
            if let Some(entry) = Self::menu_entry(item, i) {
                entries.push(entry);
            }
        }
        out["menu"] = json!(entries);
        out["menu_offset"] = json!(offset);
        if all.len() > offset + MAX_MENU_PAGE {
            out["menu_next"] = json!(offset + MAX_MENU_PAGE);
        }
    }

    fn find_menu_bar(&self, root: &IUIAutomationElement) -> Option<IUIAutomationElement> {
        let mut stack = vec![(root.clone(), 0usize)];
        for _ in 0..64 {
            let Some((el, depth)) = stack.pop() else {
                break;
            };
            if unsafe { el.CurrentControlType().ok() } == Some(UIA_MenuBarControlTypeId) {
                return Some(el);
            }
            if depth < 3 {
                for child in self.menu_children(&el).into_iter().take(12).rev() {
                    stack.push((child, depth + 1));
                }
            }
        }
        None
    }

    pub(super) fn menu_action(&self, hwnd: HWND, pid: u32, request: &Value) -> Value {
        let action = request["action"].as_str().unwrap_or_default();
        let target_item = if action == "menu_item" {
            let idx = request["index"].as_u64().unwrap_or(0) as usize;
            let Some(menu) = self.detect_shown_menu(hwnd, pid) else {
                return json!({"error": "menu_item_changed"});
            };
            let items = self.menu_children(&menu);
            let Some(item) = items.get(idx) else {
                return json!({"error": "menu_item_changed"});
            };
            if Self::menu_entry(item, idx).as_ref() != request.get("expected_menu_item") {
                return json!({"error": "menu_item_changed"});
            }
            item.clone()
        } else {
            let Some(root) = self.root(hwnd) else {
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
                let Some(title) = raw_title.as_str() else {
                    return json!({"error": "menu_item_not_found"});
                };
                let entries = self.menu_children(&parent);
                if entries.len() > 128 {
                    return json!({"error": "menu_too_large_use_visible_menu"});
                }
                let mut matched = None;
                for entry in entries {
                    let name = unsafe {
                        entry
                            .CurrentName()
                            .map(|b| b.to_string())
                            .unwrap_or_default()
                    };
                    if name == title {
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
                    // Expand intermediate menu item if needed before reading submenu.
                    unsafe {
                        if let Ok(ec) = item
                            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                                UIA_ExpandCollapsePatternId,
                            )
                        {
                            let _ = ec.Expand();
                        }
                    }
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
        if !unsafe { target_item.CurrentIsEnabled().is_ok_and(|b| b.as_bool()) } {
            return json!({"error": "menu_item_disabled"});
        }
        if Self::trigger_element(&target_item) {
            json!({"delivered": true, "delivery": "background_uia"})
        } else {
            json!({"error": "accessibility_action_unavailable"})
        }
    }
}
