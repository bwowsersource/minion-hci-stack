# @bwowsersource/minion-hci-stack

Native inference stack behind prodash's minion: language model, speech, function calling and embeddings, running in-process on Node.js with no server.

| Component | Backed by | Entry point |
| --- | --- | --- |
| Minion LLM (GGUF) | [node-llama-cpp](https://github.com/withcatai/node-llama-cpp) | `MinionInferenceRuntime` |
| Needle and Whistle models | [cactus-needle](https://www.npmjs.com/package/cactus-needle) | `CactusManager` |
| Text to speech | omnivoice-tts | `OmniVoiceManager` |
| Text and image embeddings | onnxruntime-node | `EmbeddingManager` |

For vector storage and search, pair it with [`@bwowsersource/qdrant-edge-node`](https://www.npmjs.com/package/@bwowsersource/qdrant-edge-node).

## Install

```sh
npm install @bwowsersource/minion-hci-stack
```

Requires Node.js **>= 22.18**. The package is ESM only.

`omnivoice-tts` binaries ship in per-platform packages (`@bwowsersource/minion-hci-stack-<os>-<arch>`) declared as `optionalDependencies`. Your package manager installs only the one matching the machine. Supported: `darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`.

Model weights are not part of the package. They download from Hugging Face on first use, under their own terms.

## Usage

```ts
import {
  configureStack,
  MinionInferenceRuntime,
  CactusManager,
  OmniVoiceManager,
  EmbeddingManager,
} from "@bwowsersource/minion-hci-stack";

configureStack({ assetsDir: "/path/to/data" }); // call before first use
```

`demo/` in the [repository](https://github.com/bwowsersource/minion-hci-stack) runs every model end to end (text, speech, transcription, cross-check).

### Embeddings

`EmbeddingManager` runs three ONNX models from Qdrant's FastEmbed list. Weights (about 670 MB) are pinned to a commit, size-checked, and download into `<modelsDir>/embed-*/`. `download(onProgress, models?)` can fetch a subset.

| Method | Model | Dimensions | Use |
| --- | --- | --- | --- |
| `embedText` | BAAI/bge-small-en-v1.5 (int8) | 384 | text to text search |
| `embedImages` | CLIP ViT-B/32 vision | 512 | image to image search |
| `embedTextForImages` | CLIP ViT-B/32 text | 512 | text query against `embedImages` vectors |

Vectors are unit length, so Cosine and Dot rank the same.

## Configuration

`configureStack` takes `assetsDir` (or `$MINION_HCI_ASSETS_DIR`, else `~/.minion-hci-stack`). Everything else defaults to a subfolder of it and can be overridden:

| Option | Default | Holds |
| --- | --- | --- |
| `modelsDir` | `<assetsDir>/models` | model weights, one folder per model |
| `cactusModelsDir` | `modelsDir` | parent of the `needle3/` and `whistle/` folders |
| `omnivoiceDir` | `<assetsDir>/omnivoice` | voice profiles, TTS cache, hand-built binary |
| `runtimeDir` | `<assetsDir>/runtime` | unpacked runtime archive (packaged apps) |
| `runtimeArchive` | none | tar produced by `packRuntime` (packaged apps) |

`stackPaths()` returns the resolved paths.

## Subpath exports

- `@bwowsersource/minion-hci-stack/protocol/{cactus,omnivoice,mic,embeddings}`: message and request types shared with a UI. These have no native imports, so they are safe to bundle for a browser or renderer.
- `@bwowsersource/minion-hci-stack/pack`: `packRuntime(outFile)`.

## Packaged apps

Bundlers such as Electrobun drop `node_modules`. At build time, call `packRuntime(outFile)` and ship the tar. At runtime, set `runtimeArchive` and `runtimeDir`, and the stack unpacks it once.

```ts
import { packRuntime } from "@bwowsersource/minion-hci-stack/pack";
packRuntime("dist/runtime.tar");
```

## Development

From the monorepo root:

```sh
npm install
npm run build:package
npm test
```

The source is TypeScript with explicit `.ts` import specifiers and runs directly on Node's type stripping. `tsc` compiles `dist/` with the specifiers rewritten to `.js`.

## License

Apache-2.0. See `LICENSE` and `NOTICE`. The prebuilt binaries bundle third-party code under their own permissive licenses (for example ggml and omnivoice.cpp are MIT).
