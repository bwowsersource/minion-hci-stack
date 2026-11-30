/**
 * Builds the qdrant-edge-node binding for the host and stages its publishable
 * platform package: packages/qdrant-edge-node/npm/<platform-arch[-abi]>/, named
 * @bwowsersource/qdrant-edge-node-<platform-arch[-abi]> (napi-rs's naming). Its
 * manifest's `os`/`cpu`/`libc` make package managers skip it on other machines,
 * which is what lets the main package list all of them as optionalDependencies.
 *
 * Steps: `napi build --platform --release` (writes the .node file plus the
 * generated index.js / index.d.ts of the main package), `napi create-npm-dirs`,
 * then the host's .node file is copied into its platform directory.
 *
 * `--no-build` stages an already built .node file instead of rebuilding.
 * `--print-dir` only prints this host's platform package directory (and fails if
 * the host isn't a supported target); publish-platform.sh uses it.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PKG_DIR = join("packages", "qdrant-edge-node");
const isWindows = process.platform === "win32";

/** napi-rs's `platformArchABI` for this host, which names its npm/ directory and .node file. */
function hostDirName(): string {
  const { platform, arch } = process;
  if (platform === "darwin") return `darwin-${arch}`;
  if (platform === "win32") return `win32-${arch}-msvc`;
  if (platform === "linux") {
    const report = process.report?.getReport() as unknown as { header?: { glibcVersionRuntime?: string } } | undefined;
    return `linux-${arch}-${report?.header?.glibcVersionRuntime ? "gnu" : "musl"}`;
  }
  throw new Error(`Unsupported platform ${platform}-${arch}.`);
}

function npmRun(script: string): void {
  const result = spawnSync("npm", ["run", script], { cwd: PKG_DIR, stdio: "inherit", shell: isWindows });
  if (result.status !== 0) throw new Error(`\`npm run ${script}\` in ${PKG_DIR} exited with ${result.status}`);
}

const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf-8"));
const dirName = hostDirName();
const platformName = `${pkg.name}-${dirName}`;
const outDir = join(PKG_DIR, "npm", dirName);

const optional: Record<string, string> = pkg.optionalDependencies ?? {};
if (!(platformName in optional)) {
  throw new Error(`${platformName} is not listed in optionalDependencies of ${pkg.name}; add it (and its napi.targets entry) first.`);
}
if (process.argv.includes("--print-dir")) {
  console.log(outDir);
  process.exit(0);
}
// optionalDependencies must track the package version or installs resolve a stale binary
const stale = Object.entries(optional).filter(([, version]) => version !== pkg.version);
if (stale.length > 0) {
  throw new Error(`optionalDependencies of ${pkg.name} must all be ${pkg.version}; out of date: ${stale.map(([name]) => name).join(", ")}.`);
}

if (!process.argv.includes("--no-build")) {
  if (spawnSync("rustc", ["--version"], { stdio: "ignore", shell: isWindows }).status !== 0) {
    throw new Error("rustc not found on PATH; install a Rust toolchain (https://rustup.rs) to build qdrant-edge-node.");
  }
  npmRun("build");
}

const binary = `${pkg.napi.binaryName}.${dirName}.node`;
const built = join(PKG_DIR, binary);
if (!existsSync(built)) throw new Error(`${built} not found; run without --no-build.`);

npmRun("create-npm-dirs");
if (!existsSync(join(outDir, "package.json"))) throw new Error(`napi did not create ${outDir}; is ${dirName} in napi.targets?`);
copyFileSync(built, join(outDir, binary));
// The compiled crates are redistributed under this repo's license; npm packs LICENSE by itself but NOTICE must be listed.
for (const file of ["LICENSE", "NOTICE"]) copyFileSync(file, join(outDir, file));
const platformManifestPath = join(outDir, "package.json");
const platformManifest = JSON.parse(readFileSync(platformManifestPath, "utf-8"));
if (!platformManifest.files.includes("NOTICE")) platformManifest.files.push("NOTICE");
writeFileSync(platformManifestPath, `${JSON.stringify(platformManifest, null, 2)}\n`);
console.log(`[stage-qdrant-edge] ${platformName}@${pkg.version} -> ${outDir}`);
