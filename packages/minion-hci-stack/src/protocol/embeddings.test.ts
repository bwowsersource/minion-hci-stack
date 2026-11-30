import { test } from "node:test";
import { expect } from "../../test/expect.ts";
import {
  CLIP_CONTEXT_LENGTH,
  CLIP_EOS_TOKEN_ID,
  CLIP_IMAGE_MEAN,
  CLIP_IMAGE_STD,
  EMBEDDING_MODELS,
  EMBEDDING_SHARD_VECTORS,
  embeddingFileUrl,
  fitClipTokens,
  l2Normalize,
  rgbToClipPixels,
  truncateKeepingLast,
} from "./embeddings.ts";

test("l2Normalize gives unit length and leaves a zero vector alone", () => {
  const unit = l2Normalize(new Float32Array([3, 4]));
  expect(unit[0]).toBeCloseTo(0.6, 6);
  expect(unit[1]).toBeCloseTo(0.8, 6);
  expect([...l2Normalize(new Float32Array(3))]).toEqual([0, 0, 0]);
});

test("fitClipTokens pads short input with the masked pad token", () => {
  const { ids, mask } = fitClipTokens([49406, 320, 49407]);
  expect(ids.length).toBe(CLIP_CONTEXT_LENGTH);
  expect(ids.slice(0, 4)).toEqual([49406, 320, 49407, CLIP_EOS_TOKEN_ID]);
  expect(mask.slice(0, 4)).toEqual([1, 1, 1, 0]);
  expect(mask.reduce((a, b) => a + b, 0)).toBe(3);
});

test("fitClipTokens cuts long input but keeps end-of-text last", () => {
  const long = [49406, ...Array.from({ length: 200 }, (_, i) => 1000 + i), CLIP_EOS_TOKEN_ID];
  const { ids, mask } = fitClipTokens(long);
  expect(ids.length).toBe(CLIP_CONTEXT_LENGTH);
  expect(ids[CLIP_CONTEXT_LENGTH - 1]).toBe(CLIP_EOS_TOKEN_ID);
  expect(mask.every((m) => m === 1)).toBe(true);
});

test("truncateKeepingLast keeps the closing token", () => {
  expect(truncateKeepingLast([1, 2, 3], 5)).toEqual([1, 2, 3]);
  expect(truncateKeepingLast([101, 5, 6, 7, 102], 3)).toEqual([101, 5, 102]);
});

test("rgbToClipPixels is planar and normalized per channel", () => {
  // 2x2 image: every pixel (255, 0, 128)
  const rgb = new Uint8Array(2 * 2 * 3);
  for (let i = 0; i < 4; i++) rgb.set([255, 0, 128], i * 3);
  const px = rgbToClipPixels(rgb, 2);
  expect(px.length).toBe(12);
  const expected = [
    (1 - CLIP_IMAGE_MEAN[0]) / CLIP_IMAGE_STD[0],
    -CLIP_IMAGE_MEAN[1] / CLIP_IMAGE_STD[1],
    (128 / 255 - CLIP_IMAGE_MEAN[2]) / CLIP_IMAGE_STD[2],
  ];
  for (let c = 0; c < 3; c++) for (let i = 0; i < 4; i++) expect(px[c * 4 + i]).toBeCloseTo(expected[c]!, 5);
  expect(() => rgbToClipPixels(new Uint8Array(5), 2)).toThrow();
});

test("model specs are pinned and consistent with the shard vectors", () => {
  for (const spec of Object.values(EMBEDDING_MODELS)) {
    expect(/^[0-9a-f]{40}$/.test(spec.revision)).toBe(true);
    expect(spec.files.some((f) => f.name === spec.onnx)).toBe(true);
  }
  expect(EMBEDDING_SHARD_VECTORS.text.size).toBe(EMBEDDING_MODELS.text.dimensions);
  expect(EMBEDDING_SHARD_VECTORS.image.size).toBe(EMBEDDING_MODELS["clip-text"].dimensions);
  expect(EMBEDDING_MODELS["clip-text"].dimensions).toBe(EMBEDDING_MODELS["clip-vision"].dimensions);
  expect(embeddingFileUrl("clip-vision", "model.onnx")).toBe(
    "https://huggingface.co/Qdrant/clip-ViT-B-32-vision/resolve/e0c24ed0fa57fa3e4f97f30de74c51d944036ace/model.onnx",
  );
});
