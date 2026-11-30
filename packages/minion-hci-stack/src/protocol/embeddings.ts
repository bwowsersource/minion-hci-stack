// Wire types and model facts for the embedding models (no native imports, so a UI can use them).
//
// Two kinds of search, three ONNX models, all from Qdrant's FastEmbed model list
// (https://qdrant.tech/documentation/embeddings/fastembed/):
//   - "text":        BAAI/bge-small-en-v1.5 (384-d, MIT), the int8 build FastEmbed ships.
//                    For text-to-text search.
//   - "clip-text" + "clip-vision": CLIP ViT-B/32 (512-d, MIT), one model split into two
//                    towers that share a vector space, so a text query can find images.
// Vectors are L2-normalized, so Cosine and Dot give the same ranking.

export type EmbeddingModelId = "text" | "clip-text" | "clip-vision";

export type EmbeddingModelSpec = {
  /** Hugging Face repo. */
  repo: string;
  /** Pinned commit; the files below are fetched from exactly this revision. */
  revision: string;
  /** Folder under the stack's models dir. */
  subdir: string;
  dimensions: number;
  /** Files the runtime needs, with their sizes in bytes (for download progress). */
  files: { name: string; size: number }[];
  /** The graph file inside `files`. */
  onnx: string;
};

export const EMBEDDING_MODELS: Record<EmbeddingModelId, EmbeddingModelSpec> = {
  text: {
    repo: "Qdrant/bge-small-en-v1.5-onnx-Q",
    revision: "aa8f8b060edb00e03bfdd08813a2949946c8ba55",
    subdir: "embed-text",
    dimensions: 384,
    onnx: "model_optimized.onnx",
    files: [
      { name: "model_optimized.onnx", size: 66465124 },
      { name: "tokenizer.json", size: 711396 },
      { name: "tokenizer_config.json", size: 1242 },
    ],
  },
  "clip-text": {
    repo: "Qdrant/clip-ViT-B-32-text",
    revision: "48ca1db27cb4063eb311ec2aa7f087a808112876",
    subdir: "embed-clip-text",
    dimensions: 512,
    onnx: "model.onnx",
    files: [
      { name: "model.onnx", size: 254102519 },
      { name: "tokenizer.json", size: 2224147 },
      { name: "tokenizer_config.json", size: 705 },
    ],
  },
  "clip-vision": {
    repo: "Qdrant/clip-ViT-B-32-vision",
    revision: "e0c24ed0fa57fa3e4f97f30de74c51d944036ace",
    subdir: "embed-clip-vision",
    dimensions: 512,
    onnx: "model.onnx",
    files: [{ name: "model.onnx", size: 351686194 }],
  },
};

export const EMBEDDING_MODEL_IDS = Object.keys(EMBEDDING_MODELS) as EmbeddingModelId[];

export function embeddingFileUrl(model: EmbeddingModelId, file: string): string {
  const { repo, revision } = EMBEDDING_MODELS[model];
  return `https://huggingface.co/${repo}/resolve/${revision}/${file}`;
}

/**
 * Named vectors for a Qdrant Edge shard that holds both kinds of embedding:
 * `text` takes `embedText` output, `image` takes `embedImages` output and is the
 * vector to search with `embedTextForImages`.
 */
export const EMBEDDING_SHARD_VECTORS = {
  text: { size: EMBEDDING_MODELS.text.dimensions, distance: "Cosine" },
  image: { size: EMBEDDING_MODELS["clip-vision"].dimensions, distance: "Cosine" },
} as const;

/** bge-small-en-v1.5's maximum sequence length. */
export const TEXT_MAX_TOKENS = 512;

/** CLIP's text tower takes exactly 77 tokens: padded, with the end-of-text token last of the real ones. */
export const CLIP_CONTEXT_LENGTH = 77;
/** `<|endoftext|>`: CLIP's end-of-text token, which is also its pad token. */
export const CLIP_EOS_TOKEN_ID = 49407;

export const CLIP_IMAGE_SIZE = 224;
export const CLIP_IMAGE_MEAN = [0.48145466, 0.4578275, 0.40821073] as const;
export const CLIP_IMAGE_STD = [0.26862954, 0.26130258, 0.27577711] as const;

/** Scales a vector to unit length. A zero vector comes back unchanged. */
export function l2Normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const x of vector) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm === 0) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! / norm;
  return out;
}

/**
 * Fits token ids to CLIP's context length. Longer inputs are cut and keep the
 * end-of-text token as their last id (otherwise the model would have nothing to
 * pool from); shorter ones are padded with the pad token and masked out.
 */
export function fitClipTokens(ids: readonly number[]): { ids: number[]; mask: number[] } {
  let fitted = ids.slice(0, CLIP_CONTEXT_LENGTH);
  if (ids.length > CLIP_CONTEXT_LENGTH) fitted[CLIP_CONTEXT_LENGTH - 1] = CLIP_EOS_TOKEN_ID;
  const mask = fitted.map(() => 1);
  while (fitted.length < CLIP_CONTEXT_LENGTH) {
    fitted.push(CLIP_EOS_TOKEN_ID);
    mask.push(0);
  }
  return { ids: fitted, mask };
}

/**
 * Interleaved 8-bit RGB pixels (`size`×`size`, already resized and cropped) as
 * the planar, normalized float tensor CLIP's vision tower expects: [3, size, size].
 */
export function rgbToClipPixels(rgb: Uint8Array, size: number = CLIP_IMAGE_SIZE): Float32Array {
  const plane = size * size;
  if (rgb.length !== plane * 3) throw new Error(`Expected ${plane * 3} RGB bytes for a ${size}x${size} image, got ${rgb.length}.`);
  const out = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      out[c * plane + i] = (rgb[i * 3 + c]! / 255 - CLIP_IMAGE_MEAN[c]!) / CLIP_IMAGE_STD[c]!;
    }
  }
  return out;
}

/** Cuts `ids` to `max`, keeping the last id (the end-of-sequence marker) in place, as the tokenizers' own truncation does. */
export function truncateKeepingLast(ids: readonly number[], max: number): number[] {
  if (ids.length <= max) return [...ids];
  const cut = ids.slice(0, max);
  cut[max - 1] = ids[ids.length - 1]!;
  return cut;
}
