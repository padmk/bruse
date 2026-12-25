// Agent clients with JSON settings. A client with a CLI that adds and removes MCP servers is
// registered through it; the others through their user configuration file. A file is changed only when
// it parses as JSON (a file with comments is reported, not rewritten), keeps every other key, is backed
// up first and is replaced atomically. Each client has the shape agentClients() in lib.mjs describes.
//
// Formats, as documented on 2026-10-28:
// - Cursor: ~/.cursor/mcp.json, "mcpServers" with "type": "stdio" (https://cursor.com/docs/context/mcp)
// - Claude Desktop: claude_desktop_config.json, "mcpServers" (https://modelcontextprotocol.io/quickstart/user)
// - Devin Desktop, formerly Windsurf: ~/.config/devin/mcp_config.json, "mcpServers"
//   (https://docs.devin.ai/desktop/cascade/mcp); Windsurf installs keep ~/.codeium/windsurf/mcp_config.json
// - VS Code: mcp.json in the user profile, "servers" with "type": "stdio"
//   (https://code.visualstudio.com/docs/copilot/reference/mcp-configuration)
// - GitHub Copilot CLI: `copilot mcp add|remove`, or ~/.copilot/mcp-config.json with "type": "local"
//   (https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)
// - Antigravity CLI, which replaced Gemini CLI: `agy mcp add|remove`, or ~/.gemini/config/mcp_config.json,
//   "mcpServers" (https://antigravity.google/docs/mcp?tab=cli). Observed with agy 1.5.16 on 2026-11-25: it
//   keeps a "--" in the command as an argument, so none is passed, and it can leave that file empty.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, extname, join } from "node:path";
import { DATA_DIR } from "../browser/mcp/config.mjs";

const UNREADABLE = { status: 1, stdout: "", stderr: "could not read its MCP configuration" };

// Runs an agent client's CLI. Many are Node scripts that start whichever `node` comes first on PATH,
// which can be missing or broken, so they get the Node.js that runs this command first.
export const runClient = (path, args, options) =>
  spawnSync(path, args, {
    encoding: "utf8",
    timeout: 30_000,
    ...options,
    env: { ...process.env, ...options?.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` },
  });

/** @typedef {"unknown" | "missing" | "installed" | "other"} Registration */

// A server name can also refer to another installation or a remote server. Only a
// well-formed argument list identifies our stdio server. Do not print other arguments.
/** @returns {Registration} */
export function registrationOf(entry, serverPath) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "unknown";
  if (typeof entry.url === "string" || typeof entry.serverUrl === "string") return "other";
  if (typeof entry.command !== "string" || !entry.command) return "unknown";
  if (entry.args === undefined) return "other";
  if (!Array.isArray(entry.args) || !entry.args.every((arg) => typeof arg === "string")) return "unknown";
  if (entry.args.at(-1) !== serverPath) return "other";
  // Setup launches Node directly in older installations and through env in newer ones.
  const { command, args } = entry;
  const node = /(^|\/)node$/;
  if (args.length === 1 && node.test(command)) return "installed";
  if (command === "/usr/bin/env" && args.length === 3 && args[0].startsWith("BROWSER_CONTROL_STATE_DIR=") && node.test(args[1])) return "installed";
  return "other";
}

export function moreClients(onPath, name, serverPath) {
  const home = homedir();
  const appData = platform() === "darwin" ? join(home, "Library", "Application Support") : process.env.XDG_CONFIG_HOME || join(home, ".config");
  const stdio = (command) => ({ command: command[0], args: command.slice(1) });
  const files = [
    { label: "Cursor", path: join(home, ".cursor", "mcp.json"), key: "mcpServers", entry: (command) => ({ type: "stdio", ...stdio(command) }) },
    { label: "Claude Desktop", choice: "Claude", path: join(appData, "Claude", "claude_desktop_config.json"), key: "mcpServers", entry: stdio },
    { label: "Devin Desktop", path: join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "devin", "mcp_config.json"), key: "mcpServers", entry: stdio },
    { label: "Windsurf", path: join(home, ".codeium", "windsurf", "mcp_config.json"), key: "mcpServers", entry: stdio },
    { label: "VS Code", path: join(appData, "Code", "User", "mcp.json"), key: "servers", entry: (command) => ({ type: "stdio", ...stdio(command) }) },
    {
      label: "VS Code Insiders",
      path: join(appData, "Code - Insiders", "User", "mcp.json"),
      key: "servers",
      entry: (command) => ({ type: "stdio", ...stdio(command) }),
    },
    {
      label: "GitHub Copilot CLI",
      path: join(process.env.COPILOT_HOME || join(home, ".copilot"), "mcp-config.json"),
      key: "mcpServers",
      entry: (command) => ({ type: "local", ...stdio(command), tools: ["*"] }),
      cli: onPath("copilot") && { path: onPath("copilot"), add: ["mcp", "add", "--tools", "*", name, "--"], remove: ["mcp", "remove", name] },
    },
    {
      label: "Antigravity CLI",
      path: join(home, ".gemini", "config", "mcp_config.json"),
      key: "mcpServers",
      entry: stdio,
      cli: onPath("agy") && { path: onPath("agy"), add: ["mcp", "add", name], remove: ["mcp", "remove", name] },
    },
  ];
  // These clients support direct JSON edits when the CLI isn't installed.
  const clients = files.filter((file) => file.cli || existsSync(dirname(file.path))).map((file) => configClient(file, name, serverPath));
  const claude = onPath("claude") ?? [join(home, ".local", "bin", "claude"), join(home, ".claude", "local", "claude")].find(existsSync);
  if (claude) {
    // Claude Code 2.1.346 can start a server for a health check during `mcp get`.
    // Read only the user registration that `-s user` writes. An existing legacy
    // .config.json takes precedence even with a custom CLAUDE_CONFIG_DIR.
    const dir = process.env.CLAUDE_CONFIG_DIR;
    const legacy = join(dir || join(home, ".claude"), ".config.json");
    clients.push(configClient({
      label: "Claude Code",
      choice: "Claude",
      path: existsSync(legacy) ? legacy : join(dir || home, ".claude.json"),
      key: "mcpServers",
      entry: stdio,
      cli: { path: claude, add: ["mcp", "add", "-s", "user", name, "--"], remove: ["mcp", "remove", "-s", "user", name] },
    }, name, serverPath));
  }
  return clients;
}

const BACKUPS = join(DATA_DIR, "backups");

// The copies of client configurations are the user's only, like everything Bruse writes: the folder is
// 0700 and each copy 0600, also when earlier versions made them with wider permissions. Setup calls this
// on every run, also when it changes no configuration file.
// Only the folder and the regular files in it change: a link is left alone, so nothing outside changes.
export function protectBackups() {
  if (!lstatSync(BACKUPS, { throwIfNoEntry: false })?.isDirectory()) return;
  chmodSync(BACKUPS, 0o700);
  for (const name of readdirSync(BACKUPS)) {
    const path = join(BACKUPS, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) chmodSync(path, 0o600);
  }
}

// Keeps a copy of a client's configuration before it changes, private from its creation.
export function backUp(path, label) {
  mkdirSync(BACKUPS, { recursive: true, mode: 0o700 });
  // A link in place of the folder would put the copy somewhere else.
  if (!lstatSync(BACKUPS).isDirectory()) throw new Error(`${BACKUPS} is not a folder`);
  protectBackups();
  const name = `${label.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}-${Date.now()}-${randomBytes(4).toString("hex")}${extname(path)}`;
  writeFileSync(join(BACKUPS, name), readFileSync(path), { mode: 0o600, flag: "wx" });
}

// The file behind a client's configuration path: a link into a dotfiles folder stays a link.
export const configFile = (/** @type {string} */ path) => (existsSync(path) ? realpathSync(path) : path);

// Writes a client's configuration in one step, with the mode it had.
/** @param {string} file @param {string} text */
export function replaceFile(file, text) {
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  const temp = join(dirname(file), `.bruse-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(temp, text, { mode, flag: "wx" });
  renameSync(temp, file);
}

/**
 * @param {{ label: string, choice?: string, path: string, key: string, entry: (command: string[]) => object, cli?: { path: string, add: string[], remove: string[] } | "" | false | null }} file
 * @param {string} name
 * @param {string} serverPath
 */
function configClient({ label, choice, path, key, entry, cli }, name, serverPath) {
  // The configuration, or null when it cannot be read as a JSON object with an object at `key`.
  const read = (file = path) => {
    try {
      // An empty file holds no servers yet.
      const text = readFileSync(file, "utf8");
      const config = text.trim() ? JSON.parse(text) : {};
      const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
      return isObject(config) && (config[key] === undefined || isObject(config[key])) ? config : null;
    } catch (error) {
      // A link to a missing file is not a missing configuration: writing would replace the link.
      return error.code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false }) ? {} : null;
    }
  };

  /** @returns {Registration} */
  const registration = (config = read()) => {
    if (!config) return "unknown";
    const existing = config[key]?.[name];
    return existing === undefined ? "missing" : registrationOf(existing, serverPath);
  };

  const write = (expected, change) => {
    // Resolved once, so that a link changed meanwhile cannot send one file's content into another.
    const file = configFile(path);
    const config = read(file);
    if (!config) return UNREADABLE;
    if (registration(config) !== expected) return { status: 1, stdout: "", stderr: "the registration changed, try again" };
    try {
      if (existsSync(file)) backUp(file, label);
      change(config);
      replaceFile(file, `${JSON.stringify(config, null, 2)}\n`);
      return { status: 0, stdout: "", stderr: "" };
    } catch (error) {
      return { status: 1, stdout: "", stderr: error.message };
    }
  };

  if (cli) {
    const remove = () => runClient(cli.path, cli.remove);
    const add = (command, state) => {
      const config = read();
      if (!config || registration(config) !== state) return UNREADABLE;
      if (state === "missing") return runClient(cli.path, [...cli.add, ...command]);
      const previous = config[key][name];
      try {
        backUp(path, label);
      } catch (error) {
        return { status: 1, stdout: "", stderr: error.message };
      }
      const removed = remove();
      if (removed.status !== 0) return removed;
      const result = runClient(cli.path, [...cli.add, ...command]);
      if (result.status === 0) return result;
      // Restore just this entry, including settings the CLI cannot express. Never
      // overwrite a concurrent replacement or roll back unrelated config edits.
      const restored = write("missing", (current) => {
        current[key] = { ...current[key], [name]: previous };
      });
      return { ...result, recovery: restored.status === 0 ? "Previous registration restored." : `Could not restore the previous registration: ${restored.stderr}.` };
    };
    return { name: label, choice, path, cli: cli.path, add, remove, registration };
  }

  const remove = () => write("installed", (config) => delete config[key][name]);
  const add = (command, state = registration()) => write(state, (config) => {
    config[key] = { ...config[key], [name]: entry(command) };
  });

  return { name: label, choice, path, cli: null, add, remove, registration };
}
