#!/usr/bin/env node
/**
 * CHANNEL RUNG — the npm package, exercised the way a stranger consumes it.
 *
 * A test suite is one channel; it is never the artifact's channel. This one
 * packs the real tarball, installs it into a throwaway project with no clone
 * and no source on disk, spawns the installed binary as a child process, and
 * speaks MCP JSON-RPC to it over stdio.
 *
 * It exists because on 2026-07-29 this package had a green suite, a passing
 * smoke, and a binary that could not start: index.ts carried a
 * `#!/usr/bin/env -S npx tsx` shebang, and npm's generated shim resolved
 * `npx-cli.js` inside the CONSUMER's node_modules, which does not exist.
 * Nothing in the repo could have caught that, because nothing ran the artifact.
 *
 * Run: npm run verify:pack
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath, not import.meta.dirname: the latter is Node 20.11+ and is
// `undefined` on 18, where resolve() then throws ERR_INVALID_ARG_TYPE before
// this script reaches the tarball at all. That made consume(18) fail on the
// PROBE and read as "the package does not support Node 18" — a measurement
// about the instrument, not the artifact (2026-07-30).
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };
const ok = (m) => console.log(`  ok  ${m}`);

console.log(`pack-probe: ${pkg.name}@${pkg.version}`);

// CONSUME-ONLY MODE. With PACK_PROBE_TARBALL set, skip build+pack and exercise a
// tarball someone else produced. This exists so the published package can be
// tested on a Node the BUILD cannot run on: vitest 4 pulls vite 8 (Node
// ^20.19 || >=22.12), so `npm ci` dies on 18 -- but the shipped tarball is only
// dist/ plus the MCP SDK and may well run there. A single-stage probe conflated
// the toolchain's floor with the package's, and asserting a floor nobody has
// measured is exactly what this repo keeps catching elsewhere.
const provided = process.env.PACK_PROBE_TARBALL;
let tgz;
if (provided) {
  if (!existsSync(provided)) fail(`PACK_PROBE_TARBALL does not exist: ${provided}`);
  tgz = resolve(provided);
  ok(`consuming prebuilt tarball on node ${process.version}`);
} else {
// --- 1. build + pack -------------------------------------------------------
if (spawnSync("npm", ["run", "build"], { cwd: repo, shell: true }).status !== 0) fail("build");
const packed = spawnSync("npm", ["pack", "--silent"], { cwd: repo, shell: true, encoding: "utf8" });
if (packed.status !== 0) fail("npm pack");
  tgz = packed.stdout.trim().split("\n").pop().trim();
ok(`packed ${tgz}`);

// The tarball must not carry sources, tests or tooling.
const listing = spawnSync("npm", ["pack", "--dry-run", "--json"], { cwd: repo, shell: true, encoding: "utf8" });
// npm's --json shape differs by version: an ARRAY of results on older npm,
// an OBJECT keyed by package name on newer (observed npm 11, 2026-08-22).
// Some configs also wrap stdout in notice lines. Parse the JSON span and
// accept either shape.
const rawListing = listing.stdout;
const jsonStart = Math.min(...["[", "{"].map((c) => rawListing.indexOf(c)).filter((i) => i >= 0));
const jsonEnd = Math.max(rawListing.lastIndexOf("]"), rawListing.lastIndexOf("}"));
if (!Number.isFinite(jsonStart) || jsonEnd < 0) fail("npm pack --dry-run --json produced no JSON");
const parsedListing = JSON.parse(rawListing.slice(jsonStart, jsonEnd + 1));
const listingEntry = Array.isArray(parsedListing) ? parsedListing[0] : Object.values(parsedListing)[0];
const files = listingEntry.files.map((f) => f.path);
const leaked = files.filter((f) => /^(test|smoke|tsconfig|\.env|server\.ts|index\.ts)/.test(f));
if (leaked.length) fail(`tarball leaks non-shippable files: ${leaked.join(", ")}`);
ok(`tarball is ${files.length} files, no sources or tests`);
}

// --- 2. install cold, no clone --------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "packprobe-"));
try {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "packprobe", version: "1.0.0", private: true }));
  // shell: true joins argv with spaces and no quoting, so a tarball path with a
  // space in it (a home directory, a supplied PACK_PROBE_TARBALL) reached npm
  // as two arguments. Quote it.
  const tarballArg = `"${provided ? tgz : join(repo, tgz)}"`;
  const inst = spawnSync("npm", ["install", "--silent", tarballArg], { cwd: dir, shell: true, encoding: "utf8" });
  if (inst.status !== 0) fail(`cold install failed: ${inst.stderr?.slice(0, 400)}`);
  ok("installed into a clean project");

  const binName = Object.keys(pkg.bin ?? {})[0];
  if (!binName) fail("package declares no bin — npx cannot run it");

  // Launch through the INSTALLED BIN SHIM, not `node <path>`. This is the whole
  // point: the 2026-07-29 defect lived in the shim, and a probe that spawns the
  // entry file directly bypasses the shebang and passes against a broken package.
  // (That toothless version was written first and caught by mutation-probing it.)
  const isWin = process.platform === "win32";
  const shim = resolve(dir, "node_modules", ".bin", isWin ? `${binName}.cmd` : binName);
  const child = spawn(`"${shim}"`, [], { stdio: ["pipe", "pipe", "pipe"], cwd: dir, shell: true });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");

  send({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "pack-probe", version: "1.0.0" } } });
  await new Promise((r) => setTimeout(r, 1200));
  // The lifecycle a real client follows: initialized after the initialize
  // response, then requests.
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  await new Promise((r) => setTimeout(r, 2000));
  // Shut the server down through its own transport: closing stdin ends a stdio
  // server. child.kill() alone kills the SHELL this was spawned through, and on
  // Windows the server under it kept running and holding the install dir, so
  // teardown's rmSync failed quietly and left the directory behind.
  const exited = new Promise((r) => child.once("exit", r));
  const within = (ms) => Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
  child.stdin.end();
  if (!(await within(5000))) {
    child.kill();
    await within(3000);
  }

  const msgs = out.split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const init = msgs.find((m) => m.id === 1);
  const tools = msgs.find((m) => m.id === 2);

  if (!init?.result) fail(`no initialize response. stderr: ${err.slice(0, 500)}`);
  ok(`initialize -> ${init.result.serverInfo?.name}@${init.result.serverInfo?.version}`);

  const list = tools?.result?.tools;
  if (!Array.isArray(list) || list.length === 0) fail(`tools/list returned nothing. stderr: ${err.slice(0, 500)}`);
  const malformed = list.filter((t) => !t.name || !t.description || !t.inputSchema);
  if (malformed.length) fail(`tools missing name/description/inputSchema: ${malformed.map((t) => t.name).join(", ")}`);
  ok(`tools/list -> ${list.length}: ${list.map((t) => t.name).join(", ")}`);

  // Same literal list as scripts/mcpb-probe.mjs and GAUNTLET §1. A non-empty,
  // well-formed list is not the documented set: a renamed or dropped tool
  // passed the checks above (WW-R3, 2026-09-25).
  const served = list.map((t) => t.name).sort();
  const documented = [
    "back_wages_summary",
    "case_detail",
    "employer_violations",
    "flagged_employers",
    "top_cases",
    "violations_by_state",
  ];
  if (JSON.stringify(served) !== JSON.stringify(documented)) {
    fail(`tools/list served ${served.join(", ")}; the six documented are ${documented.join(", ")}`);
  }
  ok("tools/list -> the six documented tools");

  console.log("PASS — the published artifact starts and serves its tools.");
} finally {
  // Teardown is best-effort and must never decide the verdict: an EBUSY on a
  // temp directory is not a failure of the artifact under test.
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* leave it to the OS */ }
  // Only remove a tarball WE created; in consume mode it belongs to the caller.
  if (!provided) { try { rmSync(join(repo, tgz ?? ""), { force: true }); } catch { /* ignore */ } }
}
