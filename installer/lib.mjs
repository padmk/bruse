// What setup, doctor and uninstall share: the product, where it is installed, the agent CLIs it
// registers with, and console output.

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { moreClients, registrationOf, runClient } from "./clients.mjs";
import { DATA_DIR } from "../browser/mcp/config.mjs";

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

/** @returns {import("./clients.mjs").Registration} */
function codexRegistration(codex) {
  // Codex 0.177.3 reads project overrides in trusted folders, but add and remove
  // write the global entry. Query outside the caller's project and home directory.
  const home = process.env.CODEX_HOME;
  const result = runClient(resolve(codex), ["mcp", "get", MCP_NAME, "--json"], {
    cwd: "/",
    env: home ? { CODEX_HOME: resolve(home) } : {},
  });
  if (result.status !== 0) {
    return result.status === 1 && NOT_REGISTERED.test(`${result.stdout}\n${result.stderr}`) ? "missing" : "unknown";
  }
  try {
    const config = JSON.parse(result.stdout);
    return registrationOf(config.transport ?? config, serverPath);
  } catch {
    return "unknown";
  }
}

// The agent clients found on this machine, each with how to read, add and remove the registration.
// registration() distinguishes this installation, another server, a missing entry and a failed read.
export function agentClients() {
  const clients = [];
  const codex = onPath("codex");
  if (codex) {
    clients.push({
      name: "Codex",
      // Codex mcp add replaces an existing registration in one operation.
      cli: codex,
      path: null,
      add: (command) => runClient(codex, ["mcp", "add", MCP_NAME, "--", ...command]),
      remove: () => runClient(codex, ["mcp", "remove", MCP_NAME]),
      registration: () => codexRegistration(codex),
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
    const data = process.env.XDG_DATA_HOME;
    const trash = join(data && isAbsolute(data) ? data : join(homedir(), ".local", "share"), "Trash");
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
