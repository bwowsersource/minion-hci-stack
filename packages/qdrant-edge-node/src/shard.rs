use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::Float32Array;
use napi_derive::napi;
use qdrant_edge::{
    CountRequestBuilder, CreateIndex, EdgeConfig, EdgeShard as Shard, FieldIndexOperations, NamedQuery, PayloadFieldSchema,
    PayloadSchemaType, PointOperations, PointStruct, PointStructPersisted, QueryEnum, QueryRequestBuilder, RetrieveRequestBuilder,
    ScoringQuery, UpdateOperation, Vectors, WithPayloadInterface, WithVector,
};
use serde_json::Value;

use crate::convert::{from_json, from_point_id, to_filter, to_point_id, JsId};
use crate::error::{closed, js_err};

/// One point to upsert. `vectors` maps a named vector (as declared in the shard
/// config) to its values; `payload`, when given, must be a JSON object.
#[napi(object)]
pub struct PointInput {
    pub id: JsId,
    pub vectors: HashMap<String, Float32Array>,
    pub payload: Option<Value>,
}

#[napi(object)]
pub struct Hit {
    pub id: JsId,
    pub score: f64,
    pub payload: Option<Value>,
}

#[napi(object)]
pub struct QueryOptions {
    /// The named vector to search; may be omitted when the shard has a single unnamed one.
    pub using: Option<String>,
    pub limit: u32,
    /// A Qdrant filter as JSON, e.g. `{ must: [{ key: "color", match: { value: "red" } }] }`.
    pub filter: Option<Value>,
    pub score_threshold: Option<f64>,
    /// Return payloads with the hits. Default true.
    pub with_payload: Option<bool>,
}

#[napi(object)]
pub struct Record {
    pub id: JsId,
    pub payload: Option<Value>,
}

/// An Edge shard: a vector collection stored in a local directory. Calls run on
/// the libuv/tokio pool, so they don't block the event loop.
#[napi]
pub struct EdgeShard {
    // `None` once closed. Dropping the last `Arc` is what flushes the shard.
    inner: Mutex<Option<Arc<Shard>>>,
}

impl EdgeShard {
    fn shard(&self) -> napi::Result<Arc<Shard>> {
        self.inner.lock().map_err(js_err)?.clone().ok_or_else(closed)
    }
}

/// Runs blocking shard work off the JS thread.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> napi::Result<T> + Send + 'static) -> napi::Result<T> {
    napi::tokio::task::spawn_blocking(work).await.map_err(js_err)?
}

#[napi]
impl EdgeShard {
    /// Creates a new shard in `path`. Fails if the directory already holds data; use `load` for that.
    /// `config` is an `EdgeConfig` as JSON, e.g. `{ vectors: { text: { size: 384, distance: "Cosine" } } }`.
    #[napi(factory)]
    pub async fn create(path: String, config: Value) -> napi::Result<EdgeShard> {
        let config: EdgeConfig = from_json(config, "shard config")?;
        let shard = blocking(move || {
            std::fs::create_dir_all(&path).map_err(js_err)?;
            Shard::new(Path::new(&path), config).map_err(js_err)
        })
        .await?;
        Ok(EdgeShard { inner: Mutex::new(Some(Arc::new(shard))) })
    }

    /// Reopens a shard from disk; its config is read from the directory.
    #[napi(factory)]
    pub async fn load(path: String) -> napi::Result<EdgeShard> {
        let shard = blocking(move || Shard::load(Path::new(&path), None).map_err(js_err)).await?;
        Ok(EdgeShard { inner: Mutex::new(Some(Arc::new(shard))) })
    }

    /// Inserts or replaces points.
    #[napi]
    pub async fn upsert(&self, points: Vec<PointInput>) -> napi::Result<()> {
        let shard = self.shard()?;
        let points = points.into_iter().map(into_point).collect::<napi::Result<Vec<PointStructPersisted>>>()?;
        blocking(move || {
            shard
                .update(UpdateOperation::PointOperation(PointOperations::UpsertPoints(
                    qdrant_edge::PointInsertOperations::PointsList(points),
                )))
                .map_err(js_err)
        })
        .await
    }

    /// Nearest-neighbour search over one named vector.
    #[napi]
    pub async fn query(&self, vector: Float32Array, options: QueryOptions) -> napi::Result<Vec<Hit>> {
        let shard = self.shard()?;
        let mut builder = QueryRequestBuilder::new(options.limit as usize)
            .query(ScoringQuery::Vector(QueryEnum::Nearest(NamedQuery { query: vector.to_vec().into(), using: options.using })))
            .with_payload(WithPayloadInterface::Bool(options.with_payload.unwrap_or(true)));
        if let Some(filter) = to_filter(options.filter)? {
            builder = builder.filter(filter);
        }
        if let Some(threshold) = options.score_threshold {
            builder = builder.score_threshold(threshold as f32);
        }
        let request = builder.build();
        blocking(move || {
            let scored = shard.query(request).map_err(js_err)?;
            Ok(scored
                .into_iter()
                .map(|p| Hit {
                    id: from_point_id(p.id),
                    score: p.score as f64,
                    payload: p.payload.map(|payload| Value::Object(payload.0.into_iter().collect())),
                })
                .collect())
        })
        .await
    }

    /// Reads points by id; ids that don't exist are omitted.
    #[napi]
    pub async fn retrieve(&self, ids: Vec<JsId>, with_payload: Option<bool>) -> napi::Result<Vec<Record>> {
        let shard = self.shard()?;
        let ids = ids.iter().map(to_point_id).collect::<napi::Result<Vec<_>>>()?;
        let request = RetrieveRequestBuilder::new(ids)
            .with_payload(WithPayloadInterface::Bool(with_payload.unwrap_or(true)))
            .with_vector(WithVector::Bool(false))
            .build();
        blocking(move || {
            let records = shard.retrieve(request).map_err(js_err)?;
            Ok(records
                .into_iter()
                .map(|r| Record { id: from_point_id(r.id), payload: r.payload.map(|p| Value::Object(p.0.into_iter().collect())) })
                .collect())
        })
        .await
    }

    #[napi]
    pub async fn delete(&self, ids: Vec<JsId>) -> napi::Result<()> {
        let shard = self.shard()?;
        let ids = ids.iter().map(to_point_id).collect::<napi::Result<Vec<_>>>()?;
        blocking(move || {
            shard.update(UpdateOperation::PointOperation(PointOperations::DeletePoints { ids })).map_err(js_err)
        })
        .await
    }

    /// Deletes every point matching a filter.
    #[napi]
    pub async fn delete_by_filter(&self, filter: Value) -> napi::Result<()> {
        let shard = self.shard()?;
        let filter = from_json(filter, "filter")?;
        blocking(move || {
            shard.update(UpdateOperation::PointOperation(PointOperations::DeletePointsByFilter(filter))).map_err(js_err)
        })
        .await
    }

    /// Number of points, optionally only those matching a filter.
    #[napi]
    pub async fn count(&self, filter: Option<Value>, exact: Option<bool>) -> napi::Result<f64> {
        let shard = self.shard()?;
        let mut builder = CountRequestBuilder::new().exact(exact.unwrap_or(true));
        if let Some(filter) = to_filter(filter)? {
            builder = builder.filter(filter);
        }
        let request = builder.build();
        blocking(move || shard.count(request).map(|n| n as f64).map_err(js_err)).await
    }

    /// Indexes a payload field so filters on it are fast. `schema` is a
    /// `PayloadSchemaType` name in snake_case: `keyword`, `integer`, `float`, `bool`, ...
    #[napi]
    pub async fn create_field_index(&self, field: String, schema: String) -> napi::Result<()> {
        let shard = self.shard()?;
        let schema_type: PayloadSchemaType = from_json(Value::String(schema), "payload schema type")?;
        let field_name = field.as_str().try_into().map_err(|_| js_err(format!("Invalid payload field name `{field}`.")))?;
        blocking(move || {
            shard
                .update(UpdateOperation::FieldIndexOperation(FieldIndexOperations::CreateIndex(CreateIndex {
                    field_name,
                    field_schema: Some(PayloadFieldSchema::FieldType(schema_type)),
                })))
                .map_err(js_err)
        })
        .await
    }

    /// Writes pending changes to disk.
    #[napi]
    pub async fn flush(&self) -> napi::Result<()> {
        let shard = self.shard()?;
        blocking(move || shard.flush().map_err(js_err)).await
    }

    /// Merges segments, drops deleted data and builds indexes. Edge has no
    /// background optimizer; call this after a batch of writes. Resolves true if it changed anything.
    #[napi]
    pub async fn optimize(&self) -> napi::Result<bool> {
        let shard = self.shard()?;
        blocking(move || shard.optimize().map_err(js_err)).await
    }

    /// Releases the shard. In-flight calls finish first; later calls reject.
    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        self.inner.lock().map_err(js_err)?.take();
        Ok(())
    }
}

fn into_point(point: PointInput) -> napi::Result<PointStructPersisted> {
    let id = to_point_id(&point.id)?;
    let payload = match point.payload {
        None => Value::Object(Default::default()),
        Some(value @ Value::Object(_)) => value,
        Some(other) => return Err(js_err(format!("A point payload must be an object, got {other}."))),
    };
    let vectors = point.vectors.into_iter().map(|(name, values)| (name, values.to_vec()));
    // `PointStruct::new` panics on a non-object payload, which is why it is checked above.
    Ok(PointStruct::new(id, Vectors::new_named(vectors), payload).into())
}
