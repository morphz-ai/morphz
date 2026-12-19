use super::{Result, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct BackendCapabilities {
    pub(crate) platform: &'static str,
    pub(crate) installed: bool,
    pub(crate) background_input: bool,
    pub(crate) background_physical_input: bool,
    pub(crate) menu_bar: bool,
    pub(crate) rtc_stream: bool,
}

#[allow(dead_code)]
pub(crate) trait ComputerBackend: Send + Sync {
    fn capabilities(&self) -> BackendCapabilities;
    fn perform(&self, request: Value) -> Result<Value>;
}

pub(crate) fn capabilities() -> BackendCapabilities {
    #[cfg(target_os = "macos")]
    {
        BackendCapabilities {
            platform: "macos",
            installed: installed(),
            background_input: true,
            background_physical_input: true,
            menu_bar: true,
            rtc_stream: true,
        }
    }
    #[cfg(target_os = "windows")]
    {
        BackendCapabilities {
            platform: "windows",
            installed: installed(),
            background_input: true,
            background_physical_input: false,
            menu_bar: true,
            rtc_stream: true,
        }
    }
    #[cfg(target_os = "linux")]
    {
        BackendCapabilities {
            platform: "linux",
            installed: installed(),
            background_input: true,
            background_physical_input: false,
            menu_bar: true,
            rtc_stream: true,
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        BackendCapabilities {
            platform: "unknown",
            installed: false,
            background_input: false,
            background_physical_input: false,
            menu_bar: false,
            rtc_stream: false,
        }
    }
}

pub(crate) fn installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        super::helper::app().is_some_and(|app| super::helper::compatible(&app))
    }
    #[cfg(target_os = "windows")]
    {
        super::windows::installed()
    }
    #[cfg(target_os = "linux")]
    {
        super::linux::installed()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
pub(super) fn perform(request: Value) -> Result<Value> {
    let path = super::helper::app().ok_or("install Morphz Computer Use on this execution node")?;
    let response = super::helper::perform(&path, &request)?;
    if let Some(error) = response["error"].as_str() {
        return Err(error.to_string().into());
    }
    Ok(response)
}
#[cfg(target_os = "windows")]
pub(super) fn perform(request: Value) -> Result<Value> {
    super::windows::perform(request)
}
#[cfg(target_os = "linux")]
pub(super) fn perform(request: Value) -> Result<Value> {
    super::linux::perform(request)
}
#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub(super) fn perform(_: Value) -> Result<Value> {
    Err("computer_use native backend is not yet available on this platform".into())
}
