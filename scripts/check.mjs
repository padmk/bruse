// Repository checks that need no browser: every module parses, the release version agrees across
// files, the bruse command runs, the MCP server answers initialize and tools/list over stdio, every
// TypeScript project (tsconfig.json) type-checks and ESLint finds no errors. The last two use the
// development dependencies that `npm ci` installs.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
  if (!ok) failures++;
};

const PARSE_CONCURRENCY = 8;
const COMMAND_TIMEOUT_MS = 120_000;

/**
 * Runs a child process asynchronously with a hard timeout and returns its exit code and captured output.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string, error?: string }>}
 */
function runCommand(command, args, { cwd, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ status: null, stdout, stderr, error: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => finish({ status: null, stdout, stderr, error: error.message }));
    child.on("close", (status) => finish({ status, stdout, stderr }));
  });
}

/**
 * Runs `task` over `items` with at most `limit` in flight, preserving output order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} task
 * @returns {Promise<R[]>}
 */
async function mapBounded(items, limit, task) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) results[i] = await task(items[i]);
    }),
  );
  return results;
}

const files = spawnSync("git", ["ls-files", "*.js", "*.mjs"], { cwd: root, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
const parsed = await mapBounded(files, PARSE_CONCURRENCY, async (file) => ({
  file,
  result: await runCommand(process.execPath, ["--check", join(root, file)], { timeoutMs: 30_000 }),
}));
for (const { file, result } of parsed) {
  const detail = result.error ? `\n${result.error}` : result.stderr ? `\n${result.stderr}` : "";
  check(result.status === 0, `parses: ${file}${result.status === 0 ? "" : detail}`);
}

// Each tsconfig.json is a project with its own strictness; tsconfig.base.json holds what they share.
const tsc = join(root, "node_modules/typescript/bin/tsc");
const eslint = join(root, "node_modules/eslint/bin/eslint.js");
if (!existsSync(tsc) || !existsSync(eslint)) {
  check(false, "type check and lint: the development dependencies are missing; run `npm ci`");
} else {
  const projects = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "tsconfig.json", "*/tsconfig.json"], { cwd: root, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  check(projects.includes("tsconfig.json"), `TypeScript projects: ${projects.join(", ")}`);
  const [typeResults, lint] = await Promise.all([
    Promise.all(projects.map(async (project) => ({ project, result: await runCommand(process.execPath, [tsc, "-p", project, "--pretty", "false"], { cwd: root }) }))),
    runCommand(process.execPath, [eslint, "."], { cwd: root }),
  ]);
  for (const { project, result } of typeResults) {
    const detail = [result.error, result.stdout, result.stderr].filter(Boolean).join("\n");
    check(result.status === 0, `types: ${project}${result.status === 0 ? "" : `\n${detail}`}`);
  }
  const lintDetail = [lint.error, lint.stdout.trim(), lint.stderr.trim()].filter(Boolean).join("\n");
  check(lint.status === 0, `lint: eslint .${lintDetail ? `\n${lintDetail}` : ""}`);
}

const version = JSON.parse(readFileSync(join(root, "browser/extension/manifest.json"), "utf8")).version;
const packageVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
check(packageVersion === version, `package.json version ${packageVersion} matches the manifest's ${version}`);

const cli = spawnSync(process.execPath, [join(root, "bin/bruse.mjs"), "version"], { encoding: "utf8" });
check(cli.status === 0 && cli.stdout.trim() === `bruse ${version}`, `bruse version prints ${version}`);

// The server must survive a line that is not a request and answer the ones that follow.
const stateDir = mkdtempSync(join(tmpdir(), "bruse-check-"));
const server = spawn(process.execPath, [join(root, "browser/mcp/server.mjs")], {
  env: { ...process.env, BROWSER_CONTROL_STATE_DIR: stateDir },
  stdio: ["pipe", "pipe", "inherit"],
});
const replies = new Map();
createInterface({ input: server.stdout }).on("line", (line) => {
  const message = JSON.parse(line);
  replies.get(message.id)?.(message);
});
const request = (id, method, params = {}) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} got no reply`)), 10_000);
    replies.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
try {
  try {
    const init = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } });
    check(init.result?.serverInfo?.version === version, `MCP initialize reports version ${version}`);
    server.stdin.write("null\n");
    const tools = await request(2, "tools/list");
    const names = tools.result?.tools?.map((tool) => tool.name) ?? [];
    check(names.includes("js") && names.includes("js_reset"), `MCP tools/list has js and js_reset (${names.join(", ")})`);
  } catch (error) {
    check(false, `MCP server: ${error.message}`);
  }
  server.stdin.end();
  // The server exits once its input closes; its state directory goes after it.
  const exited = once(server, "exit");
  const exitedInTime = await Promise.race([exited.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 5_000))]);
  if (!exitedInTime) {
    server.kill();
    await exited;
  }
  check(exitedInTime, "MCP server exits when its input closes");
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check${failures === 1 ? "" : "s"} failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
