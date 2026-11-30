# @bwowsersource/qdrant-edge-node

Node.js binding for [Qdrant Edge](https://qdrant.tech/documentation/edge/), the in-process
vector search engine, built with napi-rs on the `qdrant-edge` crate (pinned in `Cargo.toml`).

Vectors cross the boundary as `Float32Array`. Config, payloads and filters are plain JSON,
parsed by the crate's own serde types, so anything the Rust API accepts as JSON works here.

```ts
const { EdgeShard } = require("@bwowsersource/qdrant-edge-node");

const shard = await EdgeShard.create(dir, { vectors: { text: { size: 384, distance: "Cosine" } } });
await shard.upsert([{ id: 1, vectors: { text: new Float32Array(384) }, payload: { kind: "note" } }]);
const hits = await shard.query(query, { using: "text", limit: 10, filter: { must: [{ key: "kind", match: { value: "note" } }] } });
shard.close();
```

Numeric ids must be safe integers (≤ 2^53); use UUID strings otherwise. Edge has no
background optimizer: call `optimize()` after a batch of writes.

## Build

Needs a Rust toolchain. `npm run build` runs `napi build --platform --release`, which writes
`qdrant-edge-node.<platform>.node`, `index.js` and `index.d.ts` (all git-ignored).
`npm run create-npm-dirs` generates `npm/<triple>/` platform packages for publishing.
`npm test` runs against the built binary.
