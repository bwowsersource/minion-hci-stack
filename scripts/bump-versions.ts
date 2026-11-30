/**
 * Bumps the patch version of every releasable package whose sources changed since
 * its last version bump, as ONE separate commit on top of the current one. Run by
 * the pre-push hook (scripts/hooks/pre-push) on pushes to base.
 *
 *   node scripts/bump-versions.ts [--dry-run] <local-sha>
 *
 * "Last version bump" is the latest commit that changed the `version` line of the
 * package's package.json (for a new package, the commit that added it). The package
 * is bumped when anything it is built from changed between that commit and
 * `local-sha`. A bump rewrites the package's own optionalDependencies to the new
 * version and mirrors both into package-lock.json. The bump commit is then the new
 * "last version bump", so running this again right after changes nothing.
 *
 * Git can't add a commit to a push that is already in flight, so the caller must
 * stop that push when this made a commit (HEAD moved); the next push carries it.
 *
 * Nothing is committed (a warning is printed) unless HEAD is `local-sha` and the
 * files it would touch have no uncommitted changes. SKIP_VERSION_BUMP=1 disables it.
 * It always says what it decided for each package; --dry-run only says, and commits nothing.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

type Releasable = { dir: string; watch: string[] };

const RELEASABLE: Releasable[] = [
  {
    dir: "packages/minion-hci-stack",
    watch: ["packages/minion-hci-stack/src", "packages/minion-hci-stack/package.json", "scripts"],
  },
  {
    dir: "packages/qdrant-edge-node",
    watch: [
      "packages/qdrant-edge-node/src",
      "packages/qdrant-edge-node/Cargo.toml",
      "packages/qdrant-edge-node/Cargo.lock",
      "packages/qdrant-edge-node/build.rs",
      "packages/qdrant-edge-node/package.json",
    ],
  },
];

const LOCKFILE = "package-lock.json";
const ZERO_SHA = /^0+$/;

function git(...args: string[]): { status: number; out: string } {
  const result = spawnSync("git", args, { encoding: "utf-8" });
  return { status: result.status ?? 1, out: result.stdout.trim() };
}

/** The latest commit (reachable from `sha`) that added or removed a `"version"` line in the package's manifest. */
function lastVersionBump(sha: string, dir: string): string | null {
  const { out } = git("log", "-1", "--format=%H", "-G", '^\\s*"version":', sha, "--", `${dir}/package.json`);
  return out || null;
}

function versionAt(sha: string, dir: string): string | null {
  const { status, out } = git("show", `${sha}:${dir}/package.json`);
  return status === 0 ? (JSON.parse(out).version ?? null) : null;
}

function nextPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Not a plain x.y.z version: ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/** Sets `version` and points every optionalDependency at it. */
function applyVersion(manifest: { version?: string; optionalDependencies?: Record<string, string> }, version: string): void {
  manifest.version = version;
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) manifest.optionalDependencies![name] = version;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function main(): void {
  if (process.env.SKIP_VERSION_BUMP === "1") return console.log("[release] SKIP_VERSION_BUMP=1");
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const localSha = args.find((arg) => !arg.startsWith("--"));
  if (!localSha) throw new Error("usage: bump-versions.ts [--dry-run] <local-sha>");
  if (ZERO_SHA.test(localSha)) return; // a branch deletion

  const due: { pkg: Releasable; name: string; from: string; to: string }[] = [];
  for (const pkg of RELEASABLE) {
    const version = versionAt(localSha, pkg.dir);
    const since = lastVersionBump(localSha, pkg.dir);
    if (!version || !since) continue; // the package doesn't exist at this commit
    const name = JSON.parse(git("show", `${localSha}:${pkg.dir}/package.json`).out).name;
    const changed = git("diff", "--name-only", since, localSha, "--", ...pkg.watch).out.split("\n").filter(Boolean);
    if (changed.length === 0) {
      console.log(`[release] ${name} ${version}: no changes since its last version bump (${since.slice(0, 7)})`);
      continue;
    }
    console.log(`[release] ${name} ${version}: ${changed.length} changed file(s) since its last version bump (${since.slice(0, 7)}), e.g. ${changed[0]}`);
    due.push({ pkg, name, from: version, to: nextPatch(version) });
  }
  if (due.length === 0) return;
  if (dryRun) return console.log(`[release] dry run: would bump ${due.map(({ name, from, to }) => `${name} ${from} -> ${to}`).join(", ")}`);

  const files = [...due.map(({ pkg }) => `${pkg.dir}/package.json`), LOCKFILE];
  if (git("rev-parse", "HEAD").out !== localSha) {
    return console.warn("[release] HEAD is not the commit being pushed, so the version bump can't be committed; bump versions by hand if needed");
  }
  if (git("status", "--porcelain", "--", ...files).out !== "") {
    return console.warn(`[release] ${files.join(", ")} have uncommitted changes; skipping the version bump`);
  }

  const lock = JSON.parse(readFileSync(LOCKFILE, "utf-8"));
  for (const { pkg, to } of due) {
    const manifestPath = `${pkg.dir}/package.json`;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    applyVersion(manifest, to);
    writeJson(manifestPath, manifest);
    if (lock.packages?.[pkg.dir]) applyVersion(lock.packages[pkg.dir], to);
  }
  writeJson(LOCKFILE, lock);

  const summary = due.map(({ name, from, to }) => `${name} ${from} -> ${to}`);
  const commit = git("commit", "--no-verify", "-m", `chore(release): bump versions\n\n${summary.join("\n")}`, "--", ...files);
  if (commit.status !== 0) throw new Error(`git commit failed:\n${commit.out}`);
  for (const line of summary) console.log(`[release] bumped ${line}`);
}

main();
