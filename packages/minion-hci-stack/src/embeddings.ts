import { statSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Tokenizer } from "@huggingface/tokenizers";
import {
  CLIP_IMAGE_SIZE,
  EMBEDDING_MODELS,
  EMBEDDING_MODEL_IDS,
  TEXT_MAX_TOKENS,
  embeddingFileUrl,
  fitClipTokens,
  l2Normalize,
  rgbToClipPixels,
  truncateKeepingLast,
} from "./protocol/embeddings.ts";
import type { EmbeddingModelId } from "./protocol/embeddings.ts";
import { HuggingfaceModelRuntime } from "./huggingface.ts";
import { loadRuntimeModule } from "./runtime.ts";

// Text and image embeddings on onnxruntime-node (see protocol/embeddings.ts for the models).
// Weights download into <modelsDir>/<subdir>/ on first use, pinned to a commit. The tokenizers
// are pure JS and images are decoded with sharp, so there is no Python and no server.
//
//   embedText          bge-small-en-v1.5 (384-d)         text  -> text search
//   embedImages        CLIP ViT-B/32 vision (512-d)      image -> image search
//   embedTextForImages CLIP ViT-B/32 text (512-d)        text  -> searches embedImages' vectors
//
// Each model loads lazily on first use. Items in one call run one after the other.

type Ort = typeof import("onnxruntime-node");
type SharpModule = typeof import("sharp");

type Loaded = { ort: Ort; session: import("onnxruntime-node").InferenceSession; tokenizer?: Tokenizer };

const ort = () => loadRuntimeModule<Ort>("onnxruntime-node");
const sharpLib = async () => (await loadRuntimeModule<SharpModule>("sharp")).default;

export class EmbeddingManager {
  private readonly files = Object.fromEntries(
    EMBEDDING_MODEL_IDS.map((id) => {
      const spec = EMBEDDING_MODELS[id];
      return [
        id,
        spec.files.map((file) => ({
          ...file,
          runtime: new HuggingfaceModelRuntime({
            slotId: spec.subdir,
            filename: file.name,
            url: embeddingFileUrl(id, file.name),
          }),
        })),
      ];
    }),
  ) as Record<EmbeddingModelId, { name: string; size: number; runtime: HuggingfaceModelRuntime }[]>;

  private readonly loaded = new Map<EmbeddingModelId, Promise<Loaded>>();

  /** True when every file of the given models (default: all three) is on disk. */
  isDownloaded(models: readonly EmbeddingModelId[] = EMBEDDING_MODEL_IDS): boolean {
    return models.every((id) => this.files[id].every((file) => file.runtime.isDownloaded()));
  }

  /**
   * Downloads the missing files of the given models (default: all three, about 670 MB).
   * Idempotent. `onProgress` gets 0-100 across everything still to fetch.
   */
  async download(onProgress: (progress: number) => void = () => {}, models: readonly EmbeddingModelId[] = EMBEDDING_MODEL_IDS): Promise<void> {
    const missing = models.flatMap((id) => this.files[id].filter((file) => !file.runtime.isDownloaded()));
    const total = missing.reduce((sum, file) => sum + file.size, 0);
    let done = 0;
    for (const file of missing) {
      await file.runtime.download((percent) => onProgress(Math.min(99, Math.round(((done + (file.size * percent) / 100) / total) * 100))));
      // A pinned revision has a fixed size; anything else is a truncated or wrong file.
      const actual = statSync(file.runtime.localFilePath).size;
      if (actual !== file.size) {
        rmSync(file.runtime.localFilePath, { force: true });
        throw new Error(`${file.name} downloaded with ${actual} bytes, expected ${file.size}.`);
      }
      done += file.size;
    }
    onProgress(100);
  }

  /** Aborts a download in progress. */
  cancel(): void {
    for (const id of EMBEDDING_MODEL_IDS) for (const file of this.files[id]) file.runtime.cancel();
  }

  /** bge-small-en-v1.5 embeddings (384-d, unit length) for text-to-text search. */
  async embedText(texts: readonly string[]): Promise<Float32Array[]> {
    const { ort, session, tokenizer } = await this.load("text");
    const dimensions = EMBEDDING_MODELS.text.dimensions;
    const out: Float32Array[] = [];
    for (const text of texts) {
      const ids = truncateKeepingLast(tokenizer!.encode(text).ids, TEXT_MAX_TOKENS);
      const tensor = (values: number[]) => new ort.Tensor("int64", BigInt64Array.from(values, (n) => BigInt(n)), [1, values.length]);
      const result = await session.run({
        input_ids: tensor(ids),
        attention_mask: tensor(ids.map(() => 1)),
        token_type_ids: tensor(ids.map(() => 0)),
      });
      // CLS pooling: the first token's hidden state is the sentence vector.
      out.push(l2Normalize((result.last_hidden_state!.data as Float32Array).slice(0, dimensions)));
    }
    return out;
  }

  /** CLIP text embeddings (512-d, unit length) to query the vectors `embedImages` produced. */
  async embedTextForImages(texts: readonly string[]): Promise<Float32Array[]> {
    const { ort, session, tokenizer } = await this.load("clip-text");
    const out: Float32Array[] = [];
    for (const text of texts) {
      const { ids, mask } = fitClipTokens(tokenizer!.encode(text).ids);
      const tensor = (values: number[]) => new ort.Tensor("int64", BigInt64Array.from(values, (n) => BigInt(n)), [1, values.length]);
      const result = await session.run({ input_ids: tensor(ids), attention_mask: tensor(mask) });
      out.push(l2Normalize(Float32Array.from(result.text_embeds!.data as Float32Array)));
    }
    return out;
  }

  /** CLIP image embeddings (512-d, unit length). Each image is a file path or the encoded bytes (JPEG, PNG, WebP, ...). */
  async embedImages(images: readonly (string | Uint8Array)[]): Promise<Float32Array[]> {
    const { ort, session } = await this.load("clip-vision");
    const sharp = await sharpLib();
    const out: Float32Array[] = [];
    for (const image of images) {
      // CLIP's preprocessing: shortest edge to 224 (bicubic), then a centre crop.
      const { data } = await sharp(image)
        .rotate() // apply EXIF orientation
        .removeAlpha()
        .toColourspace("srgb")
        .resize(CLIP_IMAGE_SIZE, CLIP_IMAGE_SIZE, { fit: "cover", position: "centre", kernel: "cubic" })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pixels = rgbToClipPixels(data);
      const result = await session.run({ pixel_values: new ort.Tensor("float32", pixels, [1, 3, CLIP_IMAGE_SIZE, CLIP_IMAGE_SIZE]) });
      out.push(l2Normalize(Float32Array.from(result.image_embeds!.data as Float32Array)));
    }
    return out;
  }

  /** Frees the loaded models. The manager can be used again afterwards. */
  async dispose(): Promise<void> {
    const pending = [...this.loaded.values()];
    this.loaded.clear();
    await Promise.all(pending.map(async (p) => (await p.catch(() => null))?.session.release()));
  }

  private load(model: EmbeddingModelId): Promise<Loaded> {
    let pending = this.loaded.get(model);
    if (!pending) {
      pending = this.open(model);
      this.loaded.set(model, pending);
      pending.catch(() => this.loaded.delete(model)); // retry on the next call instead of caching the failure
    }
    return pending;
  }

  private async open(model: EmbeddingModelId): Promise<Loaded> {
    if (!this.isDownloaded([model])) throw new Error(`The "${model}" embedding model is not downloaded; call download() first.`);
    const spec = EMBEDDING_MODELS[model];
    const files = this.files[model];
    const graph = files.find((file) => file.name === spec.onnx)!.runtime.localFilePath;
    const ortLib = await ort();
    const session = await ortLib.InferenceSession.create(graph, { logSeverityLevel: 3 });
    if (!files.some((file) => file.name === "tokenizer.json")) return { ort: ortLib, session };
    const readJson = async (name: string) => JSON.parse(await readFile(join(dirname(graph), name), "utf-8"));
    const { Tokenizer } = await loadRuntimeModule<typeof import("@huggingface/tokenizers")>("@huggingface/tokenizers");
    return { ort: ortLib, session, tokenizer: new Tokenizer(await readJson("tokenizer.json"), await readJson("tokenizer_config.json")) };
  }
}
