use super::{Result, Value};

pub(crate) fn installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        super::helper::app().is_some_and(|app| super::helper::compatible(&app))
    }
    #[cfg(not(target_os = "macos"))]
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
#[cfg(not(target_os = "macos"))]
pub(super) fn perform(_: Value) -> Result<Value> {
    Err("this execution node does not provide macOS windows".into())
}
