import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, readFileSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { browserCopy, freePort, launchBrowser, until } from "./harness.mjs";
import { registrationOf } from "../installer/clients.mjs";

let copy, port, browser, home, installed, cli;
/** @type {NodeJS.ProcessEnv} */
let environment;
/** @type {NodeJS.ProcessEnv} */
let plain;
const children = new Map();
function run(command, ...args) {
  const child = spawn(process.execPath, [cli, command, ...args], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      children.delete(child);
      resolve({ code, output });
    });
  });
  children.set(child, done);
  return { child, done, output: () => output };
}
// Setup registers the pairing host only for installed browsers. These make Chromium and Vivaldi count
// as installed with `homeDir` as HOME, whatever the machine has: apps in ~/Applications on macOS,
// commands in `fakeBrowsers` on PATH on Linux.
const FAKE_BROWSERS = { darwin: ["Chromium", "Vivaldi"], linux: ["chromium", "vivaldi"] };
let fakeBrowsers;
function installFakeBrowsers(homeDir) {
  if (process.platform === "darwin") for (const app of FAKE_BROWSERS.darwin) mkdirSync(join(homeDir, "Applications", `${app}.app`), { recursive: true });
}
before(async () => {
  port = await freePort();
  copy = browserCopy(port);
  for (const name of ["bin", "installer", "package.json"]) cpSync(new URL(`../${name}`, import.meta.url), join(copy.dir, name), { recursive: true });
  home = join(copy.dir, "home");
  installed = join(home, ".local", "share", "bruse");
  cli = join(copy.dir, "bin", "bruse.mjs");
  fakeBrowsers = join(copy.dir, "fake-browsers");
  mkdirSync(fakeBrowsers);
  for (const command of FAKE_BROWSERS.linux) {
    writeFileSync(join(fakeBrowsers, command), "#!/bin/sh\n", { mode: 0o755 });
  }
  installFakeBrowsers(home);
  environment = {
    ...process.env,
    HOME: home,
    BRUSE_NO_OPEN: "1",
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    PATH: `${fakeBrowsers}:/usr/bin:/bin`,
    INSTALL_NODE: process.execPath,
  };
  if (process.platform === "darwin") environment.BROWSER_CONTROL_TRASH_DIR = join(home, "trash");
  delete environment.XDG_DATA_HOME;
  delete environment.XDG_CONFIG_HOME;
  delete environment.COPILOT_HOME;
  delete environment.BROWSER_CONTROL_STATE_DIR;
  plain = environment;
});
// Each test may change its copy.
beforeEach(() => (environment = { ...plain }));
after(async () => {
  const pending = [...children];
  for (const [child] of pending) child.kill("SIGKILL");
  await Promise.allSettled(pending.map(([, done]) => done));
  await browser?.close();
  copy?.remove();
});
const setPaused = (paused) => browser.inPopup(`chrome.storage.local.set({ paused: ${paused} })`);
const setEnabled = (enabled) => browser.inPage("chrome://extensions", `chrome.management.setEnabled(${JSON.stringify(browser.extensionId)}, ${enabled})`);

test("setup, reload, doctor and uninstall", { timeout: 180_000 }, async () => {
  const oldNode = join(fakeBrowsers, "node");
  writeFileSync(oldNode, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  delete environment.INSTALL_NODE;
  const setup = run("setup");
  environment.INSTALL_NODE = process.execPath;
  await until(() => setup.output().includes("Waiting for the extension to connect"), { timeoutMs: 60_000, message: "setup to wait" });
  renameSync(oldNode, oldNode + ".unused");
  assert.ok(setup.output().includes(process.execPath), setup.output());
  if (process.platform === "linux") assert.doesNotMatch(setup.output(), /Finder/);
  assert.match(setup.output(), /No supported agent client found/);
  // A first install says what agents can reach before any client gets the server.
  assert.match(setup.output(), /meant for agents you trust/);
  assert.ok(setup.output().indexOf("meant for agents you trust") < setup.output().indexOf("Registering the MCP server"), setup.output());
  assert.ok(setup.output().includes(join(installed, "browser", "mcp", "server.mjs")));
  // The secret exists before any extension connects, so an older hub still running accepts no offer.
  assert.equal(statSync(join(installed, "state", "extension-secret")).mode & 0o777, 0o600);
  assert.equal(statSync(join(installed, "state")).mode & 0o777, 0o700);
  browser = await launchBrowser(join(installed, "browser", "extension"), { pairing: { browserDir: join(installed, "browser"), stateDir: join(installed, "state") } });
  const first = await setup.done;
  assert.equal(first.code, 0, first.output);
  assert.match(first.output, /is ready/);
  const secretPath = join(installed, "state", "extension-secret");
  const secret = readFileSync(secretPath, "utf8");
  const second = await run("setup").done;
  assert.equal(second.code, 0, second.output);
  assert.doesNotMatch(second.output, /Reloaded in|clears manually shared tabs/);
  const css = join(copy.extensionDir, "popup.css");
  writeFileSync(css, readFileSync(css, "utf8") + "\n/* changed */\n");
  const changed = await run("setup").done;
  assert.equal(changed.code, 0, changed.output);
  assert.match(changed.output, /Reloaded in/);
  assert.match(changed.output, /clears manually shared tabs/);
  assert.doesNotMatch(second.output, /meant for agents you trust/);
  assert.match(second.output, /is ready/);
  assert.equal(readFileSync(secretPath, "utf8"), secret);
  // An extension that connects only while setup waits, already running this build, while paused.
  await setPaused(true);
  await setEnabled(false);
  const paused = run("setup");
  await until(() => paused.output().includes("Waiting for the extension to connect"), { timeoutMs: 60_000, message: "setup to wait" });
  await setEnabled(true);
  const stopped = await paused.done;
  assert.notEqual(stopped.code, 0, stopped.output);
  assert.match(stopped.output, /Agents are paused in .*Resume agents from the .* icon in the browser toolbar and run setup again/);
  assert.doesNotMatch(stopped.output, /is ready/);
  await setPaused(false);
  const doctor = await run("doctor").done;
  assert.equal(doctor.code, 0, doctor.output);
  assert.match(doctor.output, /Installed in/);
  assert.match(doctor.output, /MCP server listed js and js_reset/);
  assert.match(doctor.output, /Native pairing secret exists/);
  assert.match(doctor.output, /Connected to/);
  assert.match(doctor.output, /No supported agent client found/);
  assert.match(doctor.output, /Everything looks right/);
  const config = join(installed, "browser", "mcp", "config.mjs");
  renameSync(config, config + ".missing");
  const uninstall = await run("uninstall").done;
  assert.equal(uninstall.code, 0, uninstall.output);
  assert.equal(existsSync(installed), false);
  if (process.platform === "linux") {
    const trash = join(home, ".local", "share", "Trash");
    const entries = readdirSync(join(trash, "files"));
    assert.ok(entries.some((name) => {
      const info = readFileSync(join(trash, "info", name + ".trashinfo"), "utf8");
      return info.includes(`Path=${installed}\nDeletionDate=`);
    }));
  }
  assert.match(uninstall.output, /Remove the .* extension on the extensions page of the browser you loaded it in/);
});
test("setup reconnects a leftover extension", { timeout: 120_000 }, async () => {
  const result = await run("setup").done;
  assert.equal(result.code, 0, result.output);
});
test("file clients preserve configuration and reject comments", { timeout: 180_000 }, async () => {
  const app = process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config");
  const files = [
    ["Cursor", join(home, ".cursor", "mcp.json"), "mcpServers"],
    ["Claude Desktop", join(app, "Claude", "claude_desktop_config.json"), "mcpServers"],
    ["Devin Desktop", join(home, ".config", "devin", "mcp_config.json"), "mcpServers"],
    ["Windsurf", join(home, ".codeium", "windsurf", "mcp_config.json"), "mcpServers"],
    ["VS Code", join(app, "Code", "User", "mcp.json"), "servers"],
    ["VS Code Insiders", join(app, "Code - Insiders", "User", "mcp.json"), "servers"],
    ["GitHub Copilot CLI", join(home, ".copilot", "mcp-config.json"), "mcpServers"],
    ["Antigravity CLI", join(home, ".gemini", "config", "mcp_config.json"), "mcpServers"],
  ];
  for (const [, path, key] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ other: 42, [key]: { existing: { command: "other" } } }));
  }
  // Antigravity CLI can leave its file empty before any server is added.
  const empty = files[files.length - 1][1];
  writeFileSync(empty, "");
  const malformed = files[0][1];
  writeFileSync(malformed, "{ // comment\n}\n");
  // Without a terminal, setup registers only with the clients it is given.
  const clients = "cursor,claude,devin-desktop,windsurf,vs-code,vs-code-insiders,github-copilot-cli,antigravity-cli";
  // Setup registers clients in name order and then waits for the extension, so the test stops it once every client has a result.
  const allReported = (output) => files.every(([name]) => output.includes(`${name}: added`) || output.includes(`${name}: failed`));
  const result = await run("setup", "--clients", clients).done;
  assert.match(result.output, /Cursor: failed \(could not read its MCP configuration\)/);
  assert.equal(readFileSync(malformed, "utf8"), "{ // comment\n}\n");
  assert.equal(readFileSync(empty, "utf8"), "");
  writeFileSync(malformed, JSON.stringify({ other: 42, mcpServers: { existing: { command: "other" } } }));
  const setup = run("setup", "--clients", clients);
  await until(() => allReported(setup.output()), { timeoutMs: 60_000 });
  setup.child.kill("SIGTERM");
  await setup.done;
  for (const [, path, key] of files.slice(1)) {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (path !== empty) {
      assert.equal(value.other, 42);
      assert.equal(value[key].existing.command, "other");
    }
    assert.equal(value[key].bruse.args.at(-1), join(installed, "browser", "mcp", "server.mjs"));
  }
  // The clients that document a type field get it.
  const entry = (label) => {
    const file = files.find(([name]) => name === label);
    if (!file) throw new Error(`No client file for ${label}`);
    return JSON.parse(readFileSync(file[1], "utf8"))[file[2]].bruse;
  };
  const registered = entry("VS Code");
  assert.equal(registered.command, "/usr/bin/env");
  assert.equal(registered.args[0], `BROWSER_CONTROL_STATE_DIR=${join(installed, "state")}`);
  const changedEnvironment = spawnSync(registered.command, [...registered.args.slice(0, -1), "--input-type=module", "-e",
    `import { STATE_DIR } from ${JSON.stringify(join(installed, "browser", "mcp", "config.mjs"))}; console.log(STATE_DIR);`],
    { env: { ...environment, XDG_DATA_HOME: join(home, "different-data") }, encoding: "utf8" });
  assert.equal(changedEnvironment.status, 0, changedEnvironment.stderr);
  assert.equal(changedEnvironment.stdout.trim(), join(installed, "state"));
  assert.equal(entry("VS Code").type, "stdio");
  assert.equal(entry("GitHub Copilot CLI").type, "local");
  assert.deepEqual(entry("GitHub Copilot CLI").tools, ["*"]);
  assert.ok(readdirSync(join(installed, "backups")).length >= files.length - 1);
  writeFileSync(malformed, JSON.stringify({ other: 42, mcpServers: { existing: { command: "other" } } }));
  // A choice name of an earlier version still works.
  const retry = run("setup", "--clients", clients.replace("claude,", "claude-desktop,"));
  await until(() => allReported(retry.output()), { timeoutMs: 60_000 });
  retry.child.kill("SIGTERM");
  await retry.done;
  assert.equal(JSON.parse(readFileSync(malformed, "utf8")).mcpServers.bruse.args.at(-1), join(installed, "browser", "mcp", "server.mjs"));
  const doctor = await run("doctor").done;
  for (const [name] of files) assert.ok(doctor.output.includes(`${name}: registered`), doctor.output);
  writeFileSync(malformed, "{ // comment\n}\n");
  const blocked = await run("uninstall").done;
  assert.notEqual(blocked.code, 0);
  assert.ok(existsSync(installed));
  assert.equal(readFileSync(malformed, "utf8"), "{ // comment\n}\n");
  writeFileSync(malformed, JSON.stringify({ other: 42, mcpServers: { existing: { command: "other" } } }));
  const uninstall = await run("uninstall").done;
  assert.equal(uninstall.code, 0, uninstall.output);
  for (const [, path, key] of files) {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (path !== empty) {
      assert.equal(value.other, 42);
      assert.equal(value[key].existing.command, "other");
    }
    assert.equal(value[key].bruse, undefined);
  }
});

test("registrations identify the local launcher and server, including paths with spaces", () => {
  const server = "/home/a user/browser/mcp/server.mjs";
  /** @type {[string, string[], string][]} */
  const registrations = [
    ["node", [server], "installed"],
    ["/usr/bin/env", ["BROWSER_CONTROL_STATE_DIR=/home/a user/state", "/opt/Node JS/bin/node", server], "installed"],
    ["node", ["/other" + server], "other"],
    ["ssh", ["remote", "node", server], "other"],
    ["node", ["/other/server.mjs", server], "other"],
    ["/usr/bin/env", ["BROWSER_CONTROL_STATE_DIR=/other", "remote node", server], "other"],
  ];
  for (const [command, args, expected] of registrations) {
    assert.equal(registrationOf({ command, args }, server), expected);
  }
});

test("Codex uninstall reads the global registration even in a project that overrides it", async () => {
  const dir = join(home, "codex-project");
  mkdirSync(dir);
  const server = join(dir, ".local", "share", "bruse", "browser", "mcp", "server.mjs");
  const ours = JSON.stringify({ transport: { command: "node", args: [server] } });
  const other = JSON.stringify({ transport: { command: "node", args: ["/other/server.mjs"] } });
  writeFileSync(join(dir, "codex"), `#!/bin/sh
if [ "$2" = get ]; then
  if [ "$(pwd)" = / ] && [ "$CODEX_HOME" = "$EXPECTED" ]; then echo "$GLOBAL"; else echo "$PROJECT"; fi
else
  echo "$2" >> "$HOME/calls"
fi
`, { mode: 0o755 });
  environment = {
    ...plain, HOME: dir, PATH: `${dir}:${plain.PATH}`, GLOBAL: other, PROJECT: ours,
    CODEX_HOME: "./alternate", EXPECTED: join(process.cwd(), "alternate"),
  };
  const foreign = await run("uninstall").done;
  assert.equal(foreign.code, 0, foreign.output);
  assert.equal(existsSync(join(dir, "calls")), false);
  environment.GLOBAL = ours;
  environment.PROJECT = other;
  const local = await run("uninstall").done;
  assert.equal(local.code, 0, local.output);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "remove\n");
});

test("Claude user registrations are checked without starting servers or reading project overrides", async () => {
  const dir = join(home, "claude-user");
  const custom = join(dir, "custom");
  mkdirSync(custom, { recursive: true });
  const server = join(dir, ".local", "share", "bruse", "browser", "mcp", "server.mjs");
  const ours = { mcpServers: { bruse: { command: "node", args: [server] } } };
  const other = { mcpServers: { bruse: { command: "other" } }, projects: { [dir]: ours } };
  writeFileSync(join(dir, "claude"), `#!/bin/sh
echo "$*" >> "$HOME/calls"
`, { mode: 0o755 });
  environment = { ...plain, HOME: dir, PATH: `${dir}:${plain.PATH}` };
  delete environment.CLAUDE_CONFIG_DIR;
  writeFileSync(join(dir, ".claude.json"), JSON.stringify(other));
  const foreign = await run("uninstall").done;
  assert.equal(foreign.code, 0, foreign.output);
  assert.match(foreign.output, /Claude Code: kept another server/);
  assert.equal(existsSync(join(dir, "calls")), false);
  environment.CLAUDE_CONFIG_DIR = custom;
  writeFileSync(join(custom, ".claude.json"), JSON.stringify(ours));
  const local = await run("uninstall").done;
  assert.equal(local.code, 0, local.output);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "mcp remove -s user bruse\n");
  writeFileSync(join(custom, ".config.json"), JSON.stringify(other));
  const legacy = await run("uninstall").done;
  assert.equal(legacy.code, 0, legacy.output);
  assert.match(legacy.output, /Claude Code: kept another server/);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "mcp remove -s user bruse\n");
  writeFileSync(join(custom, ".config.json"), "{");
  const invalid = await run("uninstall").done;
  assert.equal(invalid.code, 1, invalid.output);
  assert.match(invalid.output, /Claude Code: could not read/);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "mcp remove -s user bruse\n");
});

test("an Antigravity HTTP server is a valid foreign registration", () => {
  assert.equal(registrationOf({ disabled: false, serverUrl: "https://example.invalid/mcp" }, "/local/server.mjs"), "other");
});

test("unattended updates and uninstall leave registrations of other copies alone", { timeout: 60_000 }, async () => {
  const dir = join(home, "two copies");
  const server = join(dir, ".local", "share", "bruse", "browser", "mcp", "server.mjs");
  const config = join(dir, ".cursor", "mcp.json");
  const foreign = JSON.stringify({ mcpServers: { bruse: { command: "ssh", args: ["remote", "node", server] } } });
  mkdirSync(dirname(config), { recursive: true });
  installFakeBrowsers(dir);
  writeFileSync(config, foreign);
  writeFileSync(join(dir, ".claude.json"), foreign);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh
touch "$HOME/wrong"
`, { mode: 0o755 });
  writeFileSync(join(bin, "codex"), `#!/bin/sh
echo "$2" >> "$HOME/calls"
if [ "$2" = get ]; then echo "$CONFIG"; fi
`, { mode: 0o755 });
  environment = { ...plain, HOME: dir, PATH: `${bin}:${plain.PATH}`, CLAUDE_CONFIG_DIR: dir, CONFIG: JSON.stringify({ transport: { command: "node", args: [server] } }) };
  const setup = run("setup");
  try {
    await until(() => setup.output().includes("Codex: added") && setup.output().includes("Cursor:"), { timeoutMs: 15_000 });
  } finally {
    setup.child.kill("SIGTERM");
    await setup.done;
  }
  assert.equal(readFileSync(config, "utf8"), foreign);
  assert.equal(existsSync(join(dir, "wrong")), false);
  const result = await run("uninstall").done;
  assert.equal(result.code, 0, result.output);
  assert.equal(readFileSync(config, "utf8"), foreign);
  assert.equal(readFileSync(join(dir, ".claude.json"), "utf8"), foreign);
  assert.equal(existsSync(join(dir, "wrong")), false);
  assert.match(readFileSync(join(dir, "calls"), "utf8"), /add\nget\nremove\n$/);
});

// A stand-in for Codex in `dir`: like the real one, "add" writes a new entry without the options of the old
// one. With OLD_CODEX it refuses a configuration that has omit_tools_from.
function fakeCodex(dir, codexHome = join(dir, ".codex")) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(codexHome);
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
import fs from "node:fs";
const { HOME, CODEX_HOME, OLD_CODEX } = process.env;
const config = (CODEX_HOME || HOME + "/.codex") + "/config.toml";
const [, verb, , , ...rest] = process.argv.slice(2);
fs.appendFileSync(HOME + "/calls", verb + "\\n");
if (verb === "get") {
  if (OLD_CODEX && fs.readFileSync(config, "utf8").includes("omit_tools_from")) process.exit(1);
  console.log(fs.readFileSync(HOME + "/entry.json", "utf8"));
} else if (verb === "add") {
  const [command, ...args] = rest;
  fs.writeFileSync(HOME + "/entry.json", JSON.stringify({ enabled: true, transport: { command, args } }));
  fs.writeFileSync(config, 'model = "m"\\n\\n[mcp_servers.bruse]\\ncommand = ' + JSON.stringify(command) + "\\n");
}
`, { mode: 0o755 });
  const calls = join(dir, "calls");
  return {
    entry: join(dir, "entry.json"),
    config: join(codexHome, "config.toml"),
    environment: { ...plain, HOME: dir, PATH: `${bin}:${plain.PATH}`, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: codexHome === join(dir, ".codex") ? "" : codexHome },
    // Whether "add" was called since the last time.
    added: () => {
      const text = readFileSync(calls, "utf8");
      writeFileSync(calls, "");
      return text.includes("add");
    },
  };
}

test("setup keeps a Codex registration that is already right, with the options the user set", { timeout: 60_000 }, async () => {
  const dir = join(home, "codex-options");
  installFakeBrowsers(dir);
  const codex = fakeCodex(dir);
  environment = codex.environment;
  writeFileSync(codex.entry, JSON.stringify({ enabled: true, transport: { command: "node", args: [join(dir, ".local", "share", "bruse", "browser", "mcp", "server.mjs")] } }));
  const setup = async () => {
    const { child, output, done } = run("setup");
    try {
      await until(() => output().includes("Codex: added"), { timeoutMs: 15_000 });
    } finally {
      child.kill("SIGTERM");
      await done;
    }
    return codex.added();
  };
  assert.equal(await setup(), true, "an entry of an older setup is replaced");
  const registered = JSON.parse(readFileSync(codex.entry, "utf8"));
  assert.match(readFileSync(codex.config, "utf8"), /omit_tools_from = \["code_mode", "deferred"\]/);
  assert.equal(await setup(), false, "the entry setup wrote stays");
  writeFileSync(codex.entry, JSON.stringify({ ...registered, enabled: false }));
  assert.equal(await setup(), true, "a disabled entry is replaced");
});

test("setup makes Bruse a direct tool in Codex, unless the user or an old Codex says otherwise", { timeout: 30_000 }, () => {
  const dir = join(home, "codex-direct");
  const codex = fakeCodex(dir, join(dir, "codex-home"));
  // A link into a dotfiles folder stays a link.
  const dotfile = join(dir, "dotfile.toml");
  writeFileSync(dotfile, "", { mode: 0o600 });
  symlinkSync(dotfile, codex.config);
  const command = ["node", join(dir, ".local", "share", "bruse", "browser", "mcp", "server.mjs")];
  const register = (/** @type {string} */ node) => writeFileSync(codex.entry, JSON.stringify({ enabled: true, transport: { command: node, args: command.slice(1) } }));
  register(command[0]);
  const script = `const { agentClients } = await import(${JSON.stringify(new URL("../installer/lib.mjs", import.meta.url).href)});
    console.log(JSON.stringify(agentClients().find((client) => client.name === "Codex").add(${JSON.stringify(command)})));`;
  // What the configuration is after setup met it as `text`, and what setup says about it.
  const after = (/** @type {string} */ text, more = {}) => {
    writeFileSync(codex.config, text, { mode: 0o600 });
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...codex.environment, ...more } });
    assert.equal(result.status, 0, result.stderr);
    const { status, warning } = JSON.parse(result.stdout);
    assert.equal(status, 0);
    return { text: readFileSync(codex.config, "utf8"), warning, added: codex.added() };
  };
  const direct = 'omit_tools_from = ["code_mode", "deferred"]';
  const rest = 'command = "node"\ndefault_tools_approval_mode = "approve"\n\n[mcp_servers.other]\nomit_tools_from = []\n';
  const missing = `model = "m"\n[mcp_servers.bruse] # mine\n${rest}`;
  assert.deepEqual(after(missing), { text: `model = "m"\n[mcp_servers.bruse] # mine\n${direct}\n${rest}`, warning: undefined, added: false });
  assert.equal(statSync(codex.config).mode & 0o777, 0o600);
  assert.ok(lstatSync(codex.config).isSymbolicLink());
  const backups = join(dir, ".local", "share", "bruse", "backups");
  const [backup, ...more] = readdirSync(backups);
  assert.deepEqual(more, []);
  assert.match(backup, /^codex-.*\.toml$/);
  assert.equal(readFileSync(join(backups, backup), "utf8"), missing);
  assert.equal(statSync(join(backups, backup)).mode & 0o777, 0o600);
  assert.equal(after('[mcp_servers."bruse"]\r\ncommand = "node"\r\n').text, `[mcp_servers."bruse"]\r\n${direct}\r\ncommand = "node"\r\n`);
  // The user's own value stays.
  const own = `[mcp_servers.bruse]\ncommand = "node"\nomit_tools_from = []\n`;
  assert.deepEqual(after(own), { text: own, warning: undefined, added: false });
  // Also when the entry has to be written anew, as after a move of Node.js; the backup has the entry before.
  register("/old/node");
  const moved = `[mcp_servers.bruse]\ncommand = "/old/node"\nomit_tools_from = []\ndefault_tools_approval_mode = "approve"\n`;
  const again = after(moved);
  assert.ok(again.added);
  assert.match(again.text, /^model = "m"\n\n\[mcp_servers\.bruse\]\nomit_tools_from = \[\]\ndefault_tools_approval_mode = "approve"\ncommand = "node"\n$/);
  assert.ok(readdirSync(backups).some((name) => readFileSync(join(backups, name), "utf8") === moved));
  register("/old/node");
  // The rules for single tools do not survive that, so a general approval must not either.
  const ruled = after(`${moved}tool_timeout_sec = 600\nstartup_timeout_ms = 20000\n[mcp_servers.bruse.tools.js]\napproval_mode = "prompt"\n`).text;
  assert.doesNotMatch(ruled, /approve/);
  assert.match(ruled, /tool_timeout_sec = 600\nstartup_timeout_ms = 20000\n/);
  register("/old/node");
  const wrapped = after('[mcp_servers.bruse]\nomit_tools_from = [\n  "code_mode",\n]\ntool_timeout_sec = 600\ncommand = "/old/node"\n');
  assert.equal(wrapped.warning, undefined);
  assert.match(wrapped.text, /omit_tools_from = \["code_mode", "deferred"\]\ntool_timeout_sec = 600\n/);
  // Another server of that name is replaced without its options.
  writeFileSync(codex.entry, JSON.stringify({ enabled: true, transport: { command: "node", args: ["other.mjs"] } }));
  assert.doesNotMatch(after(moved).text, /approve/);
  // An entry written another way is left alone, and a Codex that refuses the line gets its file back.
  const inline = 'mcp_servers = { bruse = { command = "node" } }\n';
  const odd = after(inline);
  assert.equal(odd.text, inline);
  assert.match(odd.warning, /no single \[mcp_servers\.bruse\] section/);
  const plainEntry = '[mcp_servers.bruse]\ncommand = "node"\n';
  const old = after(plainEntry, { OLD_CODEX: "1" });
  assert.equal(old.text, plainEntry);
  assert.match(old.warning, /could not read the entry/);
});

test("uninstall distinguishes an absent registration from an unreadable one", { timeout: 30_000 }, async () => {
  const dir = join(home, "unreadable");
  const root = join(dir, ".local", "share", "bruse");
  mkdirSync(root, { recursive: true });
  const config = join(dir, ".cursor", "mcp.json");
  mkdirSync(dirname(config));
  writeFileSync(config, JSON.stringify({ mcpServers: { bruse: { command: "node", args: {} } } }));
  writeFileSync(join(dir, "codex"), `#!/bin/sh
if [ "$2" = get ]; then echo "$ERROR" >&2; exit 1; fi
touch "$HOME/wrong"
`, { mode: 0o755 });
  environment = { ...plain, HOME: dir, PATH: `${dir}:${plain.PATH}`, ERROR: "could not read config" };
  const blocked = await run("uninstall").done;
  assert.equal(existsSync(join(dir, "wrong")), false);
  assert.equal(blocked.code, 1, blocked.output);
  assert.match(blocked.output, /Codex: .*could not read/);
  assert.match(blocked.output, /Cursor: .*could not read/);
  assert.ok(existsSync(root));
  writeFileSync(config, "{}");
  environment.ERROR = "Error: No MCP server named 'bruse' found.";
  const absent = await run("uninstall").done;
  assert.equal(absent.code, 0, absent.output);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(join(dir, "wrong")), false);
});

test("doctor reports a damaged installation", { timeout: 60_000 }, async () => {
  cpSync(copy.browserDir, join(installed, "browser"), { recursive: true });
  const removed = async (path) => {
    renameSync(path, `${path}.away`);
    const result = await run("doctor").done;
    renameSync(`${path}.away`, path);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /installation is damaged/);
    assert.doesNotMatch(result.output, /Connected to|ERR_MODULE_NOT_FOUND|at async/);
  };
  await removed(join(installed, "browser", "extension", "popup.js"));
  await removed(join(installed, "browser", "extension", "shared.js"));
  await removed(join(installed, "browser", "mcp", "websocket.mjs"));
  await removed(join(installed, "browser", "mcp", "server.mjs"));
  await removed(join(installed, "browser", "extension", "manifest.json"));
  const server = join(installed, "browser", "mcp", "server.mjs");
  renameSync(server, server + ".original");
  writeFileSync(server, "setInterval(() => {}, 1000);");
  const hung = await run("doctor").done;
  assert.equal(hung.code, 1, hung.output);
  assert.match(hung.output, /MCP server failed to list its tools/);
  renameSync(server + ".original", server);
  // The command's own copy, which it needs before it can look at anything.
  const own = join(copy.extensionDir, "shared.js");
  renameSync(own, `${own}.away`);
  const result = await run("doctor").done;
  renameSync(`${own}.away`, own);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /files of this bruse command are damaged/);
  assert.doesNotMatch(result.output, /at async/);
});
test("an uninstall that cannot move the installation keeps the pairing state", { timeout: 60_000, skip: process.platform !== "darwin" }, async () => {
  // Moves paths to a folder as the Finder would, except for the installation.
  const bin = join(home, "fake-bin");
  const trash = join(home, "fake-trash");
  mkdirSync(bin, { recursive: true });
  mkdirSync(trash, { recursive: true });
  writeFileSync(join(bin, "osascript"), `#!/bin/sh
case "$2" in *'${installed}"'*) exit 1 ;; esac
path=$(printf '%s' "$2" | sed -E 's/.*POSIX file "(.*)" as alias.*/\\1/')
exec /bin/mv "$path" '${trash}/'
`, { mode: 0o755 });
  environment = { ...plain, PATH: `${bin}:${plain.PATH}` };
  // The fake osascript stands in for the Finder here, so the Trash stand-in is off.
  delete environment.BROWSER_CONTROL_TRASH_DIR;
  const state = join(installed, "state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "extension-secret"), "s".repeat(64));
  const inside = await run("uninstall").done;
  assert.equal(inside.code, 1, inside.output);
  assert.equal(readFileSync(join(state, "extension-secret"), "utf8"), "s".repeat(64));
  assert.match(inside.output, /Kept .*state with the installation/);
  assert.match(inside.output, /left in place.*bruse/);
  // A state directory elsewhere still gets its own attempt.
  const elsewhere = join(home, "custom-state");
  mkdirSync(elsewhere);
  environment = { ...environment, BROWSER_CONTROL_STATE_DIR: elsewhere };
  const outside = await run("uninstall").done;
  assert.equal(outside.code, 1, outside.output);
  assert.equal(existsSync(elsewhere), false);
  assert.ok(existsSync(join(trash, "custom-state")));
  assert.ok(existsSync(state));
});
test("setup goes on without a browser directory it cannot write", { timeout: 120_000 }, async () => {
  const appDir = process.platform === "darwin" ? join("Library", "Application Support") : ".config";
  const blockedDir = process.platform === "darwin" ? "Vivaldi" : "vivaldi";
  const hostFile = join("NativeMessagingHosts", "org.bruse.pairing.json");
  // One directory blocked: the others are written, and setup goes on.
  const oneBlocked = join(home, "one-blocked");
  mkdirSync(join(oneBlocked, appDir), { recursive: true });
  installFakeBrowsers(oneBlocked);
  writeFileSync(join(oneBlocked, appDir, blockedDir), "");
  environment = { ...plain, HOME: oneBlocked };
  const partial = run("setup");
  await until(() => partial.output().includes("Registering the MCP server"), { timeoutMs: 60_000 });
  partial.child.kill("SIGTERM");
  const partialResult = await partial.done;
  assert.match(partialResult.output, new RegExp(`Could not register the native pairing host at .*${blockedDir}.*ENOTDIR`));
  assert.ok(existsSync(join(oneBlocked, appDir, process.platform === "darwin" ? "Chromium" : "chromium", hostFile)));
  // Every directory blocked: setup stops at once.
  const allBlocked = join(home, "all-blocked");
  mkdirSync(allBlocked);
  installFakeBrowsers(allBlocked);
  writeFileSync(join(allBlocked, appDir.split("/")[0]), "");
  environment = { ...plain, HOME: allBlocked };
  const none = await run("setup").done;
  assert.equal(none.code, 1, none.output);
  assert.equal(existsSync(join(allBlocked, ".local", "share", "bruse")), false);
  assert.match(none.output, /No browser directory could take the native pairing host/);
  assert.doesNotMatch(none.output, /Waiting for the extension|at async/);
  // A launcher that cannot start: setup stops instead of waiting for an extension that cannot pair.
  installFakeBrowsers(join(home, "bad-node"));
  environment = { ...plain, HOME: join(home, "bad-node"), INSTALL_NODE: "/nonexistent/node" };
  const badNode = await run("setup").done;
  assert.equal(badNode.code, 1, badNode.output);
  assert.equal(existsSync(join(home, "bad-node", ".local", "share", "bruse")), false);
  assert.match(badNode.output, /native pairing host would not start.*\/nonexistent\/node/);
  assert.doesNotMatch(badNode.output, /Waiting for the extension/);
});
test("unknown command prints usage and exits 2", async () => {
  const result = await run("unknown").done;
  assert.equal(result.code, 2);
  assert.match(result.output, /Usage: bruse/);
});

test("setup checks a CLI before installing and restores a removed entry after add fails", { timeout: 60_000 }, async () => {
  const dir = join(home, "rollback");
  mkdirSync(dir);
  installFakeBrowsers(dir);
  const config = join(dir, ".claude.json");
  const previous = { command: "node", args: ["old server"], env: { KEY: "value" } };
  writeFileSync(config, JSON.stringify({ mcpServers: { bruse: previous } }));
  writeFileSync(join(dir, "claude"), `#!/bin/sh
case "$1 $2" in
  "--version ") exit "$PROBE" ;;
  "mcp remove") echo '{"newKey":1,"mcpServers":{}}' > "$HOME/.claude.json" ;;
  "mcp add") exit 1 ;;
esac
`, { mode: 0o755 });
  environment = { ...plain, HOME: dir, PATH: `${dir}:${plain.PATH}`, CLAUDE_CONFIG_DIR: dir, PROBE: "1" };
  const failed = await run("setup", "--clients", "claude").done;
  assert.equal(failed.code, 1);
  assert.match(failed.output, /did not answer/);
  assert.equal(existsSync(join(dir, ".local", "share", "bruse")), false);
  environment.PROBE = "0";
  const attempt = run("setup", "--clients", "claude");
  try {
    await until(() => attempt.output().includes("Previous registration restored."));
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { newKey: 1, mcpServers: { bruse: previous } });
  } finally {
    attempt.child.kill("SIGTERM");
    await attempt.done;
  }
});
