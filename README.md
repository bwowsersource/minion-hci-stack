# @bwowsersource/minion-hci-stack

The native inference stack behind prodash's minion, as one private package:

- **node-llama-cpp** — runs the minion GGUF (`MinionInferenceRuntime`)
- **cactus-needle** — the Needle and Whistle models (`CactusManager`)
- **omnivoice-tts** — text to speech (`OmniVoiceManager`)
- **onnxruntime-node** — text and image embeddings (`EmbeddingManager`)
- **qdrant-edge-node** — in-process vector search (`@bwowsersource/qdrant-edge-node`, a separate package in `packages/qdrant-edge-node`)

These are the parts with platform-specific builds. `omnivoice-tts` binaries ship in
per-platform packages (`@bwowsersource/minion-hci-stack-<os>-<arch>`) listed as
`optionalDependencies`; the package manager installs only the one matching the
machine and `src/runtime.ts` finds it. node-llama-cpp's own prebuilt binaries
arrive the same way through its optional dependencies.

## Use

```ts
import { configureStack, CactusManager, OmniVoiceManager, MinionInferenceRuntime } from "@bwowsersource/minion-hci-stack";

configureStack({ assetsDir: "/path/to/data" }); // before first use
```

Types shared with a UI (no native imports) live under `@bwowsersource/minion-hci-stack/protocol/{cactus,omnivoice,mic,embeddings}`.

## Embeddings

`EmbeddingManager` runs three ONNX models from Qdrant's FastEmbed list on onnxruntime-node (tokenizers are
pure JS, images are decoded with sharp). Weights (about 670 MB) download into `<modelsDir>/embed-*/`, pinned to a
commit and size-checked; `download(onProgress, models?)` can fetch just some of them.

| Method | Model | Dimensions | Use |
| --- | --- | --- | --- |
| `embedText` | BAAI/bge-small-en-v1.5 (int8) | 384 | text → text search |
| `embedImages` | CLIP ViT-B/32 vision | 512 | image → image search |
| `embedTextForImages` | CLIP ViT-B/32 text | 512 | text query against `embedImages` vectors |

Vectors are unit length (Cosine and Dot rank the same). `EMBEDDING_SHARD_VECTORS` in the protocol file is the
matching named-vector config for a `@bwowsersource/qdrant-edge-node` shard:

```ts
const shard = await EdgeShard.create(dir, { vectors: EMBEDDING_SHARD_VECTORS });
await shard.upsert([{ id: 1, vectors: { text: (await emb.embedText([note]))[0]! }, payload: { note } }]);
await shard.upsert([{ id: 2, vectors: { image: (await emb.embedImages([path]))[0]! }, payload: { path } }]);
const [q] = await emb.embedTextForImages(["two cats on a couch"]);
const hits = await shard.query(q!, { using: "image", limit: 5 });
```

## Vector search (Qdrant Edge)

`@bwowsersource/qdrant-edge-node` is a napi-rs binding for [Qdrant Edge](https://qdrant.tech/documentation/edge/),
the embedded vector search engine. It is published separately, with its own version and per-platform binaries,
and pairs with `EmbeddingManager`: embed with this stack, store and query in an `EdgeShard`. Vectors are
`Float32Array`; config, payloads and filters are plain JSON. Edge has no background optimizer, so call
`optimize()` after a batch of writes. See [packages/qdrant-edge-node](packages/qdrant-edge-node/README.md)
for the full API and build notes (a Rust toolchain is needed to build it from source).

## Runtime

Node.js **>= 22.18** only. The package is authored as TypeScript with explicit
`.ts` import specifiers and runs directly on Node's built-in type stripping — no
Bun, no loader, no build step for development. `tsc` compiles `dist/` (the `build`
script, run by `prepublishOnly`) with the specifiers rewritten to `.js`; the
published `exports` point at `dist/`, so consumers install plain ESM JavaScript.

The code sticks to `node:*` APIs. The tests use Node's built-in `node:test` runner
(`node --test`) with a small `expect` shim over `node:assert/strict`, and the
`scripts/` build tooling runs on Node too.

The demos import the package by name, so they need `dist/` built: `npm run demo`
and `npm run demo:scoring` build it first, then run the demo on Node.

## Where downloads go

`configureStack` takes `assetsDir` (or `$MINION_HCI_ASSETS_DIR`, else `~/.minion-hci-stack`); the rest default to subfolders of it and can each be overridden:

| option | default | holds |
| --- | --- | --- |
| `modelsDir` | `<assetsDir>/models` | all model weights, one folder per model (`minion/`, `omnivoice/`, `needle3/`, `whistle/`) |
| `cactusModelsDir` | `modelsDir` | parent of the `needle3/` and `whistle/` weight folders |
| `omnivoiceDir` | `<assetsDir>/omnivoice` | voice profiles, TTS cache, hand-built binary |
| `runtimeDir` | `<assetsDir>/runtime` | unpacked runtime archive (packaged apps) |
| `runtimeArchive` | none | tar produced by `packRuntime` (packaged apps) |

## Packaged apps

Bundlers such as Electrobun drop `node_modules`, so at build time call
`packRuntime(outFile)` from `@bwowsersource/minion-hci-stack/pack` and ship the tar;
at runtime set `runtimeArchive`/`runtimeDir` and the stack unpacks it once.

## Releasing

Publishing is driven by git hooks on each build machine, not CI, so bespoke or
embedded platforms can take part. Run `npm run githooks:install` once per clone.

- `pre-push` on `base` first runs `scripts/bump-versions.ts`: for each package (the main
  package, and `qdrant-edge-node` below) whose sources changed since its last version
  bump, it commits a patch bump (with the matching `optionalDependencies` and
  `package-lock.json`) as one separate commit. Git can't add a commit to a push already
  in flight, so that push is stopped; run `git push` again. The main package's sources
  are `packages/minion-hci-stack/src`, its `package.json` and `scripts/`.
  `SKIP_VERSION_BUMP=1 git push` skips only the bump.
- It then runs `scripts/publish-platform.sh`: it builds
  `omnivoice-tts` for *this* host, stages `@bwowsersource/minion-hci-stack-<os>-<arch>`
  and publishes it to npm, then publishes the main package if that
  version isn't there yet. Push the same commit from each platform's machine to
  fill in every platform package. `SKIP_PUBLISH_HOOK=1 git push` skips the bump and the publish.
- A new platform: add `<os>-<arch>` to `optionalDependencies` in
  `packages/minion-hci-stack/package.json` before pushing from that machine.
- Auth: the script prompts you to paste an npm access token that can publish to the
  `@bwowsersource` scope (or reads `NPM_PUBLISH_TOKEN` from the environment) and
  exports it as `NODE_AUTH_TOKEN` for its run, which is what `.npmrc` reads. Use a
  granular token with "bypass 2FA" or an automation token: the script can't enter
  one-time passwords. The packages are public, so installing needs no token.
- Caching: an existing `build/omnivoice` is reused; pass `--force` to rebuild.

- `@bwowsersource/qdrant-edge-node` (`packages/qdrant-edge-node`, a napi-rs binding) is
  published by the same hook, with its own version, which is bumped when its
  `src/`, `Cargo.toml`, `Cargo.lock`, `build.rs` or `package.json` change. `scripts/stage-qdrant-edge.ts`
  builds it for this host (needs a Rust toolchain; without one it is skipped with a
  warning) and stages `packages/qdrant-edge-node/npm/<platform>/`. A new platform: add
  its napi target and `optionalDependencies` entry in that package's `package.json`.

Local: `npm install && npm run build:package && npm test`;
`npm run publish -- --no-publish` builds and packs without publishing,
`npm run publish -- --force` rebuilds `omnivoice-tts` first.

## License

Apache License 2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Every published package
ships both files. The prebuilt binaries bundle third-party code under their own
permissive licenses (for example the `qdrant-edge` crate is Apache-2.0; ggml and
omnivoice.cpp are MIT). Model weights are not part of any package: they download from
Hugging Face on first use under their own terms.
