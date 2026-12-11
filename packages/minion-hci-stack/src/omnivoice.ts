import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64ToFloat32 } from "./protocol/cactus.ts";
import {
  OMNIVOICE_GGUF_REPO,
  OMNIVOICE_WEIGHTS,
  buildTtsArgs,
  encodeWav16,
  omniVoiceFingerprint,
} from "./protocol/omnivoice.ts";
import type { OmniVoiceProgressMessage, OmniVoiceRequest, OmniVoiceResponse } from "./protocol/omnivoice.ts";
import { stackPaths } from "./config.ts";
import { HuggingfaceModelRuntime } from "./huggingface.ts";
import { TtsDiskCache } from "./ttsCache.ts";
import { bundledOmniVoiceBinaries } from "./runtime.ts";
import { whichSync } from "./which.ts";

// Backs the "OmniVoice" example tab with omnivoice.cpp, a C++/GGML port of
// k2-fsa/OmniVoice. The two GGUF weight files download into the stack's models
// folder (see config.ts) on first use; the `omnivoice-tts` binary is found, in order, at
//   1. $MINION_HCI_OMNIVOICE_COMMAND (a full command, whitespace-separated)
//   2. the binaries in this machine's platform package
//      (@bwowsersource/minion-hci-stack-<os>-<arch>): the Vulkan build first, then the CPU build
//   3. <omnivoiceDir>/omnivoice-tts[.exe]   (a hand-built copy)
//   4. `omnivoice-tts` on PATH
// Shipped builds rank above the local one so a stale CPU-only build can't shadow the GPU build. If a candidate fails (no Vulkan
// loader, GPU error), the next one is tried.

export const OMNIVOICE_COMMAND_ENV = "MINION_HCI_OMNIVOICE_COMMAND";

/** Reads a child process stream to a string. */
function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => (data += chunk));
    stream.on("end", () => resolve(data));
    stream.on("error", reject);
  });
}

/** The child's exit code; rejects when the binary could not be started. */
function exitCode(proc: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", resolve);
  });
}

/** Resolves once the child has fully exited (or failed to start). */
function waitClose(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("close", () => resolve());
    proc.once("error", () => resolve());
  });
}

// How many synthesized recordings to keep cached: the most recently accessed
// 100. The cache key is the text itself (see ttsCache.ts).
const TTS_CACHE_MAX_ENTRIES = 100;

const BUILD_HINT = (dir: string) =>
  process.platform === "win32"
    ? `omnivoice-tts was not found. Build it once (needs git, cmake and Visual Studio Build Tools with "Desktop development with C++"):\n` +
      `  git clone --recurse-submodules https://github.com/ServeurpersoCom/omnivoice.cpp.git\n` +
      `  cd omnivoice.cpp && cmake -S . -B build && cmake --build build --config Release   # or buildvulkan.cmd / buildcuda.cmd\n` +
      `then copy omnivoice-tts.exe and the .dll files from build\\ (Release\\ or bin\\Release\\) to ${dir} (or put it on PATH, or set ${OMNIVOICE_COMMAND_ENV}).\n` +
      `Or install the @bwowsersource/minion-hci-stack-win32-x64 package, which ships prebuilt binaries.`
    : `omnivoice-tts was not found. Build it once (needs git, cmake and a C++17 compiler):\n` +
      `  git clone --recurse-submodules https://github.com/ServeurpersoCom/omnivoice.cpp.git\n` +
      `  cd omnivoice.cpp && ./buildcpu.sh   # or buildcuda.sh / buildvulkan.sh\n` +
      `then copy build/omnivoice-tts to ${dir} (or put it on PATH, or set ${OMNIVOICE_COMMAND_ENV}).`;

export class OmniVoiceManager {
  private current: ChildProcess | null = null;
  private cancelled = false;
  private readonly weights;
  private readonly ttsCache: TtsDiskCache;

  private readonly sendProgress: (message: OmniVoiceProgressMessage) => void;

  constructor(sendProgress: (message: OmniVoiceProgressMessage) => void) {
    this.sendProgress = sendProgress;
    this.ttsCache = new TtsDiskCache(join(stackPaths().omnivoiceDir, "tts-cache"), TTS_CACHE_MAX_ENTRIES);
    this.weights = OMNIVOICE_WEIGHTS.map((w) => ({
      filename: w.filename,
      runtime: new HuggingfaceModelRuntime({
        slotId: w.slotId,
        subdir: "omnivoice",
        filename: w.filename,
        url: `${OMNIVOICE_GGUF_REPO}/${w.filename}`,
      }),
    }));
  }

  private get binDir(): string {
    return stackPaths().omnivoiceDir;
  }

  private async resolveCommands(): Promise<string[][]> {
    const override = process.env[OMNIVOICE_COMMAND_ENV]?.trim();
    if (override) return [override.split(/\s+/)];
    const commands = (await bundledOmniVoiceBinaries()).map((path) => [path]);
    const local = join(this.binDir, process.platform === "win32" ? "omnivoice-tts.exe" : "omnivoice-tts");
    if (existsSync(local)) commands.push([local]);
    const onPath = whichSync("omnivoice-tts");
    if (onPath) commands.push([onPath]);
    return commands;
  }

  /** Downloads any missing TTS weight files. Idempotent (skips present files). */
  async downloadModels(): Promise<void> {
    await this.ensureWeights();
  }

  private async ensureWeights(): Promise<void> {
    for (const { filename, runtime } of this.weights) {
      if (runtime.isDownloaded()) continue;
      await runtime.download((percentage) => this.sendProgress({ file: filename, percentage }));
    }
  }

  async generate(request: OmniVoiceRequest): Promise<OmniVoiceResponse> {
    const cacheKey = request.text.trim();
    const fingerprint = omniVoiceFingerprint(request);
    const cached = this.ttsCache.get(cacheKey, fingerprint);
    if (cached) return { ok: true, wavBase64: cached.wavBase64, ms: 0, cached: true };
    if (this.current) return { ok: false, error: "A generation is already running." };
    const commands = await this.resolveCommands();
    if (commands.length === 0) return { ok: false, error: BUILD_HINT(this.binDir) };
    this.cancelled = false;

    const dir = mkdtempSync(join(tmpdir(), "minion-hci-omnivoice-"));
    try {
      await this.ensureWeights();
      const [base, codec] = this.weights.map((w) => w.runtime.localFilePath) as [string, string];
      const output = join(dir, "out.wav");

      let refWav: string | undefined;
      let refTextPath: string | undefined;
      if (request.mode === "clone" && request.refPcm && request.refText?.trim()) {
        refWav = join(dir, "ref.wav");
        refTextPath = join(dir, "ref.txt");
        await writeFile(refWav, encodeWav16(base64ToFloat32(request.refPcm.base64), request.refPcm.sampleRate));
        await writeFile(refTextPath, request.refText.trim());
      }
      const args = buildTtsArgs(request, { model: base, codec, output, refWav, refTextPath });

      const started = performance.now();
      // Candidates in preference order (GPU build first). One that can't start
      // (e.g. no Vulkan loader) or fails (GPU error) falls through to the next,
      // unless the user cancelled — that kill must not trigger a retry.
      let stdout = "";
      let stderr = "";
      let failure = BUILD_HINT(this.binDir);
      let succeeded = false;
      for (const [i, command] of commands.entries()) {
        let proc: ChildProcess;
        try {
          proc = spawn(command[0]!, command.slice(1).concat(args), { stdio: ["pipe", "pipe", "pipe"] });
        } catch {
          continue;
        }
        this.current = proc;
        // Writing can raise EPIPE when the binary can't start; the exit code
        // (or the spawn error) below is what decides whether to retry.
        proc.stdin?.on("error", () => {});
        proc.stdin?.end(request.text.trim());
        let code: number | null;
        try {
          [stdout, stderr, code] = await Promise.all([
            readStream(proc.stdout!),
            readStream(proc.stderr!),
            exitCode(proc),
          ]);
        } catch (err) {
          stdout = "";
          stderr = err instanceof Error ? err.message : String(err);
          code = null;
        }
        if (code === 0) {
          succeeded = true;
          break;
        }
        const tail = (stderr || stdout).trim().split("\n").slice(-12).join("\n");
        failure = `omnivoice-tts exited with code ${code}.\n${tail}`;
        if (this.cancelled) break;
        const next = commands[i + 1];
        if (next) console.warn(`[omnivoice] ${command[0]} failed (code ${code}); trying ${next[0]}\n${tail}`);
      }
      if (!succeeded) return { ok: false, error: failure };
      // Which backend ran (e.g. "[Load] TTS backend: CPU (CPU threads: 8)"):
      // the first thing to check when synthesis is slow.
      for (const line of `${stderr}\n${stdout}`.split(/\r?\n/)) {
        if (/backend:/i.test(line)) console.log(`[omnivoice] ${line.trim()}`);
      }
      console.log(`[omnivoice] synthesized in ${Math.round(performance.now() - started)} ms`);
      let wavBytes: Buffer;
      try {
        wavBytes = await readFile(output);
      } catch {
        return { ok: false, error: "omnivoice-tts finished but wrote no audio file." };
      }
      this.ttsCache.set(cacheKey, fingerprint, wavBytes);
      return { ok: true, wavBase64: Buffer.from(wavBytes).toString("base64"), ms: Math.round(performance.now() - started) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      this.current = null;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    const proc = this.current;
    proc?.kill();
    for (const { runtime } of this.weights) runtime.cancel();
    if (proc) {
      // Wait for the killed process to be reaped so an immediate re-generate
      // (e.g. "Start over" replaying the welcome) doesn't race the "already
      // running" guard in generate().
      await waitClose(proc);
    }
  }

  dispose(): void {
    void this.cancel();
  }
}
