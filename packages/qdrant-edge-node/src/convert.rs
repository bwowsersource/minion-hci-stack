use napi::bindgen_prelude::Either;
use qdrant_edge::{PointId, Filter};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::error::js_err;

/// A point id as JS sees it: a number (u64 ids up to 2^53) or a UUID string.
pub type JsId = Either<f64, String>;

const MAX_SAFE_ID: f64 = 9_007_199_254_740_991.0;

pub fn to_point_id(id: &JsId) -> napi::Result<PointId> {
    let value = match id {
        Either::A(n) => {
            if !n.is_finite() || n.fract() != 0.0 || *n < 0.0 || *n > MAX_SAFE_ID {
                return Err(js_err(format!("Point id {n} is not a safe non-negative integer; use a UUID string instead.")));
            }
            json!(*n as u64)
        }
        Either::B(s) => json!(s),
    };
    from_json(value, "point id")
}

pub fn from_point_id(id: PointId) -> JsId {
    match id {
        PointId::NumId(n) => Either::A(n as f64),
        PointId::Uuid(u) => Either::B(u.to_string()),
    }
}

pub fn from_json<T: DeserializeOwned>(value: Value, what: &str) -> napi::Result<T> {
    serde_json::from_value(value).map_err(|e| js_err(format!("Invalid {what}: {e}")))
}

pub fn to_filter(filter: Option<Value>) -> napi::Result<Option<Filter>> {
    filter.map(|f| from_json(f, "filter")).transpose()
}
