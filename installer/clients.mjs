// Agent clients beyond Claude Code and Codex. A client with a CLI that adds and removes MCP servers is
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
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DATA_DIR } from "../browser/mcp/config.mjs";

const UNREADABLE = { status: 1, stdout: "", stderr: "could not read its MCP configuration" };

// Runs an agent client's CLI. Many are Node scripts that start whichever `node` comes first on PATH,
// which can be missing or broken, so they get the Node.js that runs this command first.
export const runClient = (path, args, options) =>
  spawnSync(path, args, {
    encoding: "utf8",
    ...options,
    env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` },
  });

export function moreClients(onPath, name) {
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
  // A client counts as installed when its CLI is on PATH or its configuration folder exists.
  return files.filter((file) => file.cli || existsSync(dirname(file.path))).map((file) => configClient(file, name));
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
function backUp(path, label) {
  mkdirSync(BACKUPS, { recursive: true, mode: 0o700 });
  // A link in place of the folder would put the copy somewhere else.
  if (!lstatSync(BACKUPS).isDirectory()) throw new Error(`${BACKUPS} is not a folder`);
  protectBackups();
  const name = `${label.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}-${Date.now()}-${randomBytes(4).toString("hex")}.json`;
  writeFileSync(join(BACKUPS, name), readFileSync(path), { mode: 0o600, flag: "wx" });
}

/**
 * @param {{ label: string, choice?: string, path: string, key: string, entry: (command: string[]) => object, cli?: { path: string, add: string[], remove: string[] } | "" | false | null }} file
 * @param {string} name
 */
function configClient({ label, choice, path, key, entry, cli }, name) {
  // The configuration, or null when it cannot be read as a JSON object with an object at `key`.
  const read = () => {
    try {
      // An empty file holds no servers yet.
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      const config = text.trim() ? JSON.parse(text) : {};
      const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
      return isObject(config) && (config[key] === undefined || isObject(config[key])) ? config : null;
    } catch {
      return null;
    }
  };

  const write = (change) => {
    const config = read();
    if (!config) return UNREADABLE;
    try {
      if (existsSync(path)) backUp(path, label);
      change(config);
      const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
      const temp = join(dirname(path), `.${name}-${process.pid}-${Date.now()}.tmp`);
      writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode, flag: "wx" });
      renameSync(temp, path);
      return { status: 0, stdout: "", stderr: "" };
    } catch (error) {
      return { status: 1, stdout: "", stderr: error.message };
    }
  };

  /** @param {{ path: string }} commandLine @param {string[]} args */
  const run = (commandLine, args) => (read() ? runClient(commandLine.path, args) : UNREADABLE);

  const registration = () => {
    const config = read();
    if (!config) return null;
    const existing = config[key]?.[name];
    return { path: existing ? (existing.args?.at(-1) ?? "unknown") : null };
  };

  const remove = () => {
    if (cli) return registration()?.path === null ? { status: 0, stdout: "", stderr: "" } : run(cli, cli.remove);
    return registration()?.path === null ? { status: 0, stdout: "", stderr: "" } : write((config) => delete config[key][name]);
  };

  // Adding replaces an earlier registration.
  const add = (command) => {
    if (cli) {
      remove();
      return run(cli, [...cli.add, ...command]);
    }
    return write((config) => {
      config[key] = { ...config[key], [name]: entry(command) };
    });
  };

  return { name: label, choice, add, remove, registration };
}
