import { after, before, describe, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect } from "../test/expect.ts";
import { configureStack } from "./config.ts";
import { EmbeddingManager } from "./embeddings.ts";

// Runs the real models. They live in ~/.propane/models (override with
// MINION_HCI_TEST_MODELS_DIR) and are downloaded there on the first run (about 670 MB).
const modelsDir = process.env.MINION_HCI_TEST_MODELS_DIR?.trim() || join(homedir(), ".propane", "models");

const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
const length = (a: Float32Array) => Math.sqrt(dot(a, a));
const solid = (r: number, g: number, b: number) =>
  sharp({ create: { width: 256, height: 192, channels: 3, background: { r, g, b } } }).png().toBuffer();

describe("EmbeddingManager", () => {
  const manager = new EmbeddingManager();
  let dir: string;

  before(
    async () => {
      configureStack({ modelsDir });
      dir = mkdtempSync(join(tmpdir(), "minion-embeddings-"));
      if (manager.isDownloaded()) return;
      let last = -1;
      await manager.download((percent) => {
        if (percent % 10 === 0 && percent !== last) process.stderr.write(`[embeddings] downloading models to ${modelsDir}: ${(last = percent)}%\n`);
      });
    },
    { timeout: 30 * 60_000 },
  );

  after(async () => {
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the models are on disk", () => {
    expect(manager.isDownloaded()).toBe(true);
  });

  test("embedText gives unit 384-d vectors that rank related text higher", async () => {
    const [query, related, unrelated] = await manager.embedText(["How do I reset my password?", "Steps to recover account access", "Best pizza dough recipe"]);
    expect(query!.length).toBe(384);
    expect(length(query!)).toBeCloseTo(1, 4);
    expect(dot(query!, related!)).toBeGreaterThan(dot(query!, unrelated!));
  });

  test("embedText and embedTextForImages accept text far over the token limits", async () => {
    expect((await manager.embedText(["word ".repeat(2000)]))[0]!.length).toBe(384);
    expect((await manager.embedTextForImages(["a ".repeat(500)]))[0]!.length).toBe(512);
  });

  test("a text query finds the matching image, from a path or from bytes", async () => {
    const red = await solid(220, 20, 20);
    const blue = await solid(20, 20, 220);
    const redPath = join(dir, "red.png");
    writeFileSync(redPath, red);

    const [fromPath, fromBytes, blueVector] = await manager.embedImages([redPath, new Uint8Array(red), blue]);
    expect(fromPath!.length).toBe(512);
    expect(length(fromPath!)).toBeCloseTo(1, 4);
    expect(dot(fromPath!, fromBytes!)).toBeCloseTo(1, 5);

    const [redQuery, blueQuery] = await manager.embedTextForImages(["a solid red image", "a solid blue image"]);
    expect(dot(fromPath!, redQuery!)).toBeGreaterThan(dot(fromPath!, blueQuery!));
    expect(dot(blueVector!, blueQuery!)).toBeGreaterThan(dot(blueVector!, redQuery!));
  });

  test("grayscale and transparent images embed", async () => {
    const gray = await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 128, g: 128, b: 128 } } }).grayscale().png().toBuffer();
    const translucent = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
    const vectors = await manager.embedImages([gray, translucent]);
    expect(vectors.map((v) => v.length)).toEqual([512, 512]);
  });

  test("an undecodable image rejects", async () => {
    let rejected = false;
    await manager.embedImages([new Uint8Array([1, 2, 3])]).catch(() => (rejected = true));
    expect(rejected).toBe(true);
  });
});
