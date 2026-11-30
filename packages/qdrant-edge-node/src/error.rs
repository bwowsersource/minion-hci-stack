use std::fmt::Display;

/// Any displayable error becomes a JS `Error` with the same message.
pub fn js_err(err: impl Display) -> napi::Error {
    napi::Error::from_reason(err.to_string())
}

pub fn closed() -> napi::Error {
    napi::Error::from_reason("The shard is closed.")
}
