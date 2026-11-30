//! Node.js binding for Qdrant Edge (the in-process vector search engine).
//!
//! The surface is deliberately thin: vectors cross the boundary as `Float32Array`,
//! everything else (config, payloads, filters) as plain JSON that is parsed by the
//! `qdrant-edge` serde types, so the binding doesn't mirror the Rust API type by type.

mod convert;
mod error;
mod shard;
