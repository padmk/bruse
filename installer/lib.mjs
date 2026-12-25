// What setup, doctor and uninstall share: the product, where it is installed, the agent CLIs it
// registers with, and console output.

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { backUp, configFile, moreClients, registrationOf, replaceFile, runClient } from "./clients.mjs";
import { DATA_DIR, DATA_HOME } from "../browser/mcp/config.mjs";

export const MIN_NODE_MAJOR = 26;
const MCP_NAME = "bruse";

// The browser files this command ships with.
export const source = join(dirname(fileURLToPath(import.meta.url)), "..", "browser");
export const manifest = JSON.parse(readFileSync(join(source, "extension", "manifest.json"), "utf8"));
export const product = manifest.name;

// A stable per-user copy: the browser loads the extension from it, and agents start its server. The
// pairing state lives next to it.
export const installRoot = DATA_DIR;
export const installed = join(installRoot, "browser");
export const extensionDir = join(installed, "extension");
export const serverPath = join(installed, "mcp", "server.mjs");

export function installedVersion() {
  try {
    return JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")).version;
  } catch {
    return null;
  }
}

// Browsers ignore internal pages passed by `open`, but accept them from AppleScript. The first run asks
// the user to let the terminal control the browser.
export function showPage(app, page) {
  const script = `tell application ${JSON.stringify(app)}
    activate
    if (count of windows) = 0 then make new window
    make new tab at end of tabs of front window with properties {URL:${JSON.stringify(page)}}
  end tell`;
  const result = spawnSync("osascript", ["-e", script], { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) note(`(Could not open ${page} automatically; open it in ${app}.)`);
}

export const step = (text) => console.log(`\n\x1b[1m${text}\x1b[0m`);
export const note = (text) => console.log(`  ${text}`);

// Why an agent CLI's command failed. A crashed CLI prints nothing, so its output may be empty.
/** @param {{ stderr?: unknown, stdout?: unknown, signal?: string | null, error?: Error, status?: number | null }} result */
export function failureReason({ stderr, stdout, signal, error, status }) {
  const output = `${stderr ?? ""}`.trim() || `${stdout ?? ""}`.trim();
  if (output) return output;
  if (error) return error.message;
  return signal ? `its command was ended by ${signal}` : `its command exited with status ${status}`;
}

// Files in browser/ that only development uses (type-check settings, Finder metadata); setup and the
// package leave them out of their copies.
/** @param {string} path */
export const isDevelopmentFile = (path) => path.endsWith(".DS_Store") || path.endsWith("tsconfig.json");

/** @param {string} text @returns {never} */
export function fail(text) {
  console.error(`\n\x1b[31m${text}\x1b[0m`);
  process.exit(1);
}

// The problem a connected extension reports in its browser.info, which keeps it from running agent
// requests, and what to do about it.
export const problemMessage = (info) => `${info.name} refuses agent requests: ${info.problem} Update ${info.name}, then run \`bruse setup\` to check the extension.`;

export function requireNode() {
  if (Number(process.versions.node.split(".")[0]) < MIN_NODE_MAJOR) fail(`${product} needs Node.js ${MIN_NODE_MAJOR} or newer (this is ${process.version}).`);
}

export function onPath(command) {
  return spawnSync("/bin/sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).stdout.trim() || null;
}

// Short name of a client's choice for `bruse setup --clients`, such as claude or vs-code. Installations of
// one product (Claude Code and Claude Desktop) share a `choice` and are picked together.
export const clientId = (client) => (client.choice ?? client.name).toLowerCase().replace(/[^a-z0-9]+/g, "-");
// Choice names of earlier versions, still accepted by --clients.
export const FORMER_CLIENT_IDS = new Map([
  ["claude-code", "claude"],
  ["claude-desktop", "claude"],
]);

// A CLI's answer for a server it does not know; any other failure leaves the registration unknown.
const NOT_REGISTERED = /^(?:Error: )?No MCP server named\b/im;

/** @returns {{ state: import("./clients.mjs").Registration, command?: string[] }} the command only of an enabled entry */
function codexEntry(codex) {
  // Codex 0.177.3 reads project overrides in trusted folders, but add and remove
  // write the global entry. Query outside the caller's project and home directory.
  const home = process.env.CODEX_HOME;
  const result = runClient(resolve(codex), ["mcp", "get", MCP_NAME, "--json"], {
    cwd: "/",
    env: home ? { CODEX_HOME: resolve(home) } : {},
  });
  if (result.status !== 0) {
    return { state: result.status === 1 && NOT_REGISTERED.test(`${result.stdout}\n${result.stderr}`) ? "missing" : "unknown" };
  }
  try {
    const config = JSON.parse(result.stdout);
    const transport = config.transport ?? config;
    const state = registrationOf(transport, serverPath);
    return state === "installed" && config.enabled !== false ? { state, command: [transport.command, ...transport.args] } : { state };
  } catch {
    return { state: "unknown" };
  }
}

// In Codex's "code mode" the model may call a tool from a script of its own, which cuts the reply before the
// model has seen it. This line in the server's entry makes the tool a direct one. A value the user set
// stays, also an empty list.
const DIRECT_TOOLS = 'omit_tools_from = ["code_mode", "deferred"]';
// The options that survive when `codex mcp add` writes the entry anew; it has no flags for them.
const CODEX_OPTION = /^\s*(["']?)(omit_tools_from|default_tools_approval_mode|startup_timeout_sec|startup_timeout_ms|tool_timeout_sec)\1\s*=/;
const CODEX_TOOL_RULES = /^\s*\[\s*mcp_servers\s*\.\s*(["']?)bruse\1\s*\.\s*tools\b/m;
/** @param {string} line */
const optionName = (line) => CODEX_OPTION.exec(line)?.[2];

// Bruse's entry in the text of Codex's configuration: the index of its header, -1 without a single one, and
// its options.
/** @param {string} text */
function codexSection(text) {
  const lines = text.split("\n");
  const isEntry = (/** @type {string} */ line) => /^\s*\[\s*mcp_servers\s*\.\s*(["']?)bruse\1\s*\]\s*(#.*)?$/.test(line);
  const start = lines.filter(isEntry).length === 1 ? lines.findIndex(isEntry) : -1;
  if (start === -1) return { lines, start, options: [] };
  const next = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  return { lines, start, options: lines.slice(start + 1, next === -1 ? undefined : next).filter(optionName) };
}

// Adds the options the entry does not have, as text, and only if Codex still reads the entry afterwards.
/** @param {string} codex @param {string[]} command @param {string} file @param {string[]} options @returns {string | null} why it could not */
function setCodexOptions(codex, command, file, options) {
  try {
    const text = readFileSync(file, "utf8");
    const { lines, start, options: present } = codexSection(text);
    if (start === -1) return `no single [mcp_servers.${MCP_NAME}] section in ${file}`;
    const end = lines[start].endsWith("\r") ? "\r" : "";
    const missing = options.filter((option) => !present.some((line) => optionName(line) === optionName(option)));
    const changed = lines.toSpliced(start + 1, 0, ...missing.map((option) => option.trim() + end)).join("\n");
    replaceFile(file, changed);
    if (isDeepStrictEqual(codexEntry(codex).command, command)) return null;
    if (readFileSync(file, "utf8") === changed) replaceFile(file, text);
    return "Codex could not read the entry with them";
  } catch (error) {
    return error.message;
  }
}

// Registers the server with Codex. An entry that is already right stays as it is, with what the user set in
// it; otherwise `codex mcp add` replaces it in one operation. The configuration is backed up before a change.
/** @param {string} codex @param {string[]} command */
function addToCodex(codex, command) {
  const path = join(resolve(process.env.CODEX_HOME || join(homedir(), ".codex")), "config.toml");
  const { state, command: current } = codexEntry(codex);
  const kept = isDeepStrictEqual(current, command);
  /** @type {string[]} */
  let options = [];
  try {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (state === "installed") options = codexSection(text).options;
      if (kept && options.some((line) => optionName(line) === optionName(DIRECT_TOOLS))) return { status: 0 };
      // The rules for single tools go with the old entry, so the general one, which may be laxer, goes too.
      // A value that continues on the next line cannot be carried over by its first.
      if (!kept) options = options.filter((line) => !/\[[^\]]*$/.test(line) && !(optionName(line) === "default_tools_approval_mode" && CODEX_TOOL_RULES.test(text)));
      backUp(path, "Codex");
    }
  } catch (error) {
    return { status: 1, stdout: "", stderr: error.message };
  }
  const result = kept ? { status: 0 } : runClient(codex, ["mcp", "add", MCP_NAME, "--", ...command]);
  if (result.status !== 0) return result;
  if (!options.some((line) => optionName(line) === optionName(DIRECT_TOOLS))) options = [DIRECT_TOOLS, ...options];
  const problem = setCodexOptions(codex, command, configFile(path), options);
  return problem ? { status: 0, warning: `Could not add these options to its entry (${problem}): ${options.map((line) => line.trim()).join("; ")}` } : { status: 0 };
}

// The agent clients found on this machine, each with how to read, add and remove the registration.
// registration() distinguishes this installation, another server, a missing entry and a failed read.
export function agentClients() {
  const clients = [];
  const codex = onPath("codex");
  if (codex) {
    clients.push({
      name: "Codex",
      cli: codex,
      path: null,
      add: (command) => addToCodex(codex, command),
      remove: () => runClient(codex, ["mcp", "remove", MCP_NAME]),
      registration: () => codexEntry(codex).state,
    });
  }
  // By name, which keeps clients of the same family next to each other.
  return [...clients, ...moreClients(onPath, MCP_NAME, serverPath)].sort((a, b) => a.name.localeCompare(b.name));
}

// BROWSER_CONTROL_TRASH_DIR stands in for the Trash, so tests keep what they discard out of the user's Trash.
export function moveToTrash(path) {
  const standIn = process.env.BROWSER_CONTROL_TRASH_DIR;
  if (standIn) {
    mkdirSync(standIn, { recursive: true });
    renameSync(path, join(standIn, `${path.split("/").at(-1)}-${randomUUID()}`));
  } else if (platform() === "darwin") {
    execFileSync("osascript", ["-e", `tell application "Finder" to delete (POSIX file ${JSON.stringify(path)} as alias)`], { stdio: "ignore" });
  } else {
    const trash = join(DATA_HOME, "Trash");
    for (const dir of ["files", "info"]) mkdirSync(join(trash, dir), { recursive: true, mode: 0o700 });
    const name = `${product.toLowerCase()}-${randomUUID()}`;
    const info = join(trash, "info", name + ".trashinfo");
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
    const original = resolve(path).split("/").map(encodeURIComponent).join("/");
    writeFileSync(info, `[Trash Info]\nPath=${original}\nDeletionDate=${local}\n`, { flag: "wx", mode: 0o600 });
    try {
      renameSync(path, join(trash, "files", name));
    } catch (error) {
      unlinkSync(info);
      throw error;
    }
  }
}

// Moves `path` to the Trash and tells the user, with `why` after the path. Returns whether it went.
export function trashWithNote(path, why = "") {
  try {
    moveToTrash(path);
    note(`Moved ${path} to the Trash${why}`);
    return true;
  } catch (error) {
    note(`Could not move ${path} to the Trash: ${error.message}`);
    return false;
  }
}
