// Installs the browser extension files and the MCP server to a stable per-user location, registers the
// server with the agent clients the user picks, opens the browser's extensions page for the one manual
// step (Load unpacked), and waits until the extension connects and pairs. An extension that is already
// connected needs a reload only if its code differs.

import { hostManifestPath, installPairingHost, installedPairingHosts, pairingHostProblems, shellQuote } from "./native-host.mjs";
import { installedBrowser, installedBrowserDataDirs, supportedBrowserNames } from "./browsers.mjs";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { accessSync, constants, statSync, cpSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_DIR, HUB_VERSION_MISMATCH, UPDATE_SOURCE_FILE } from "../browser/mcp/config.mjs";
import { configFile, protectBackups, runClient } from "./clients.mjs";
import { MIN_NODE_MAJOR, FORMER_CLIENT_IDS, agentClients, clientId, showPage, extensionDir, fail, failureReason, installRoot, installed, isDevelopmentFile, manifest, note, onPath, problemMessage, product, requireNode, serverPath, source, step, moveToTrash, trashWithNote } from "./lib.mjs";
import { HUB_PORT, ignore } from "../browser/extension/shared.js";

const PAIR_WAIT_MS = 10 * 60_000;
const PAIR_HINT_MS = 45_000;
const RELOAD_WAIT_MS = 30_000;
// Homebrew installs leave SECURITY.md out, so the notice links to this version's copy in the repository.
const SECURITY_URL = `${manifest.homepage_url}/blob/v${manifest.version}/SECURITY.md`;

// Copies next to the target first, so a failed copy leaves the previous installation working. The
// previous copy is set aside and put back when the new one cannot take its place; a process killed
// between the two renames still leaves no copy at the installed path. `rename` and `trash` let tests make a
// rename or the move to the Trash fail.
export function installFiles({ rename = renameSync, trash = moveToTrash } = {}) {
  step(`Installing ${product} ${manifest.version}`);
  if (source === installed) {
    note(`Already running from ${installRoot}`);
    return;
  }
  mkdirSync(installRoot, { recursive: true });
  const staged = join(installRoot, `browser.new-${process.pid}`);
  cpSync(source, staged, { recursive: true, filter: (path) => !isDevelopmentFile(path) });
  // INSTALL_SOURCE names a path that later versions replace in place, such as Homebrew's opt path; the
  // server compares its version with the one there (see update-notice.mjs).
  writeFileSync(join(staged, UPDATE_SOURCE_FILE), `${JSON.stringify({ browserDir: process.env.INSTALL_SOURCE || source })}\n`);
  if (existsSync(installed)) {
    const previous = join(installRoot, `browser.previous-${Date.now()}`);
    rename(installed, previous);
    try {
      rename(staged, installed);
    } catch (error) {
      discard(staged);
      try {
        rename(previous, installed);
      } catch (restoreError) {
        fail(
          `Could not install the new copy (${error.message}) or put the previous one back (${restoreError.message}). ` +
            `The previous installation is kept in ${previous}; to restore it, run:\n  mv ${shellQuote(previous)} ${shellQuote(installed)}`,
        );
      }
      fail(`Could not install the new copy (${error.message}); the previous installation in ${installed} is unchanged.`);
    }
    // The new copy is in place, so a previous copy left behind is only clutter.
    try {
      trash(previous);
    } catch (error) {
      note(`(Could not move the previous installation to the Trash: ${error.message}. It is left in ${previous} and can be removed.)`);
    }
  } else {
    rename(staged, installed);
  }
  note(installed);
}

// Moves a leftover staged copy to the Trash; a failure here must not hide the error that left it.
function discard(path) {
  try {
    moveToTrash(path);
  } catch {
    note(`(Could not move ${path} to the Trash; remove it by hand.)`);
  }
}

// Shown once, on the first install, before any agent client gets the server.
function trustNotice() {
  step(`${product} is meant for agents you trust`);
  note("Code an agent runs in the `js` tool runs with your user account's permissions: your files, programs and network.");
  note("Agents act in your browser profile and can use the accounts you are signed in to there.");
  note("A separate browser profile keeps those sign-ins out of reach, but it is not a sandbox for this computer.");
  note(`More in SECURITY.md: ${SECURITY_URL}`);
}

// fnm puts a per-shell link to the active Node.js first on PATH (.../fnm_multishells/<id>/bin/node) and
// removes it later, so registrations use the installation the link points to.
const stableNode = (path) => (path?.includes("/fnm_multishells/") ? realpathSync(path) : path);

// A stable path such as /opt/homebrew/bin/node keeps working after Node upgrades; process.execPath is versioned.
function nodePath() {
  if (process.env.INSTALL_NODE) return stableNode(process.env.INSTALL_NODE);
  const candidate = onPath("node");
  // Only keep a stable alias for the runtime that passed requireNode().
  return candidate && realpathSync(candidate) === realpathSync(process.execPath) ? stableNode(candidate) : process.execPath;
}

// The clients to register with: --clients names them; in a terminal the user picks from the list.
// Without a terminal (an agent or a script runs setup), an update keeps the clients that already have the
// server, and a first install stops with the list, because registering with every client unasked is the
// user's decision.
// The user picks choices (`clientId`); a choice covers every installation of its product found here.
async function chooseClients(clients, requested) {
  const choices = [...new Set(clients.map(clientId))];
  const of = (/** @type {string[]} */ picked) => clients.filter((client) => picked.includes(clientId(client)));
  if (requested !== undefined) {
    const ids = requested.split(",").map((id) => id.trim()).filter(Boolean).map((id) => FORMER_CLIENT_IDS.get(id) ?? id);
    if (!ids.length) fail(`--clients needs client names, such as ${choices.join(",") || "claude,codex"}.`);
    const unknown = ids.filter((id) => !choices.includes(id));
    if (unknown.length) fail(`Unknown or not installed client: ${unknown.join(", ")}. Found: ${choices.join(", ") || "none"}.`);
    return of(ids);
  }
  // Without a selection, preflight picks only existing registrations for unattended updates.
  if (!process.stdin.isTTY || clients.length < 2) return null;
  step("Agent clients found");
  choices.forEach((id, i) => note(`${i + 1}. ${of([id]).map((client) => client.name).join(" and ")}`));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await prompt.question("  Register with which? Enter for all, numbers such as 1,3, or 0 for none: ")).trim();
  prompt.close();
  if (!answer) return clients;
  const picked = answer.split(/[\s,]+/).map(Number);
  if (picked.some((n) => !Number.isInteger(n) || n < 0 || n > choices.length)) fail(`Expected numbers from 1 to ${choices.length}.`);
  return of(choices.filter((_, i) => picked.includes(i + 1)));
}

// Test existing targets or the nearest parent that must allow their creation.
function writable(path, directory = false) {
  try {
    let target = path;
    while (!existsSync(target)) {
      if (dirname(target) === target) return false;
      target = dirname(target);
      directory = true;
    }
    const stat = statSync(target);
    if (directory ? !stat.isDirectory() : !stat.isFile()) return false;
    accessSync(target, constants.W_OK | (directory ? constants.X_OK : 0));
    return true;
  } catch {
    return false;
  }
}

async function preflight(requested) {
  requireNode();
  const node = nodePath();
  const version = spawnSync(node, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
  if (version.status !== 0 || !(Number(version.stdout.split(".")[0]) >= MIN_NODE_MAJOR)) fail(`The native pairing host would not start with ${node}. Check that it runs Node.js ${MIN_NODE_MAJOR} or newer.`);
  for (const dir of [installRoot, STATE_DIR]) if (!writable(dir, true)) fail(`Cannot write to ${dir}.`);
  const dataDirs = installedBrowserDataDirs();
  if (!dataDirs.length) fail(`No supported browser is installed (${supportedBrowserNames().join(", ")}). Install one and run setup again.`);
  if (!dataDirs.some((dir) => writable(hostManifestPath(dir)))) fail("No browser directory could take the native pairing host. Check write permissions and run setup again.");
  const found = agentClients();
  const clients = await chooseClients(found, requested);
  const selected = new Map();
  for (const client of found) {
    if (clients && !clients.includes(client)) continue;
    const state = client.registration();
    if (state === "unknown") fail(`${client.name}: failed (could not read its MCP configuration)`);
    if (!clients && state !== "installed" && !(process.stdin.isTTY && state === "missing")) continue;
    if (client.path && existsSync(client.path) && !writable(join(installRoot, "backups"), true)) fail(`Cannot write client backups in ${installRoot}.`);
    if (client.path && (!writable(client.path) || !writable(dirname(configFile(client.path)), true))) fail(`Cannot write to ${client.path}.`);
    // Codex already answered mcp get. Other clients are read from JSON.
    if (client.cli && client.path && runClient(client.cli, ["--version"], { timeout: 5000, killSignal: "SIGKILL" }).status !== 0) fail(`${client.name}: its CLI did not answer --version.`);
    selected.set(client, state);
  }
  if (found.length && !clients && !selected.size) {
    const choices = [...new Set(found.map(clientId))];
    fail(`Choose the agent clients to register with: bruse setup --clients ${choices.join(",")} (any subset of these).`);
  }
  return { found, selected, dataDirs };
}

function registerServer({ found, selected }) {
  const command = ["/usr/bin/env", `BROWSER_CONTROL_STATE_DIR=${STATE_DIR}`, nodePath(), serverPath];
  step("Registering the MCP server");
  let failed = 0;
  for (const client of found) {
    const state = selected.get(client);
    if (!state) {
      note(`${client.name}: skipped (add it later with \`bruse setup --clients ${clientId(client)}\`)`);
      continue;
    }
    const current = client.registration();
    // Two clients can share one configuration through links; the first one's registration serves both.
    if (state !== "installed" && current === "installed") {
      note(`${client.name}: added`);
      continue;
    }
    if (current !== state) {
      failed++;
      note(`${client.name}: failed (registration changed, try again)`);
      continue;
    }
    const result = client.add(command, state);
    if (result.status === 0) {
      note(`${client.name}: added`);
      if (result.warning) note(result.warning);
    } else {
      failed++;
      note(`${client.name}: failed (${failureReason(result)})`);
      if (result.recovery) note(result.recovery);
    }
  }
  if (!found.length) {
    note("No supported agent client found. Add this stdio server to your MCP client:");
    note(`  ${command.map((part) => JSON.stringify(part)).join(" ")}`);
  }
  return failed === 0;
}

function openExtensionsPage() {
  step("Load the extension (once)");
  const browser = installedBrowser();
  const page = browser?.page ?? "chrome://extensions";
  // Agents and scripts read the path below; only someone at the terminal expects the clipboard to change.
  const copied = platform() === "darwin" && process.stdout.isTTY && spawnSync("pbcopy", { input: extensionDir }).status === 0;
  note(`1. In ${page}, turn on Developer mode (top right).`);
  note(`2. Click Load unpacked and select this folder:`);
  note(`   ${extensionDir}`);
  if (copied) note(`   Its path is on your clipboard: in the dialog press Cmd+Shift+G, Cmd+V, Return, then Select.`);
  if (platform() === "darwin") note(`   Or drag the "extension" folder from the Finder window onto the page.`);
  note(`Setup continues by itself once the extension connects.`);
  if (platform() !== "darwin" || process.env.BRUSE_NO_OPEN) return;
  spawnSync("open", ["-R", extensionDir]);
  if (browser) showPage(browser.app, page);
}

// Registers the pairing host with the installed browsers and moves this installation's manifests of
// browsers that are no longer installed to the Trash. Setup goes on without a browser directory it
// cannot write, but not when no extension could pair.
async function registerPairingHost(dataDirs) {
  const { written, failed } = await installPairingHost({ browserDir: installed, node: nodePath(), dataDirs }).catch((error) => fail(`Could not set up the native pairing host: ${error.message}`));
  for (const { path, reason } of failed) note(`Could not register the native pairing host at ${path}: ${reason}`);
  for (const host of installedPairingHosts(installed)) {
    if (!dataDirs.includes(host.dataDir)) trashWithNote(host.path, ": its browser is not installed");
  }
  if (!written.length) fail("No browser directory could take the native pairing host (see above), so the extension could not pair. Fix these directories and run setup again.");
  const [problem] = pairingHostProblems(installed, written);
  if (problem) fail(`The native pairing host would not start, so the extension could not pair: ${problem}`);
}

// An extension of a version before native pairing that never paired cannot connect, and setup cannot reload it.
const RELOAD_HINT = "If the extension is already loaded, click Reload on it on the extensions page.";

async function waitForExtension(callBrowser) {
  step("Waiting for the extension to connect");
  const started = Date.now();
  let hinted = false;
  for (;;) {
    try {
      const info = await callBrowser("browser.info");
      note(`Connected to ${info.name}.`);
      return info;
    } catch (error) {
      if (error.code === HUB_VERSION_MISMATCH) fail(error.message);
      const waited = Date.now() - started;
      if (waited > PAIR_WAIT_MS) fail(`The extension did not connect within ${PAIR_WAIT_MS / 60_000} minutes. ${error.message} ${RELOAD_HINT}`);
      if (waited > PAIR_HINT_MS && !hinted) {
        hinted = true;
        note(`Still waiting. ${error.message} ${RELOAD_HINT}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

const pausedMessage = (info, consequence) =>
  `Agents are paused in ${info.name}, ${consequence}. Resume agents from the ${product} icon in the browser toolbar and run setup again.`;

// The reloaded extension reconnects within moments; it reports its version from then on. Returns the
// reloaded extension's browser.info. A paused extension refuses the reload, which would end the user's
// tab shares.
async function reloadExtension(callBrowser, connected, build) {
  step("Updating the extension");
  if (connected.paused) fail(pausedMessage(connected, "so the extension cannot be updated"));
  note("Reloading clears manually shared tabs. Use Share this tab again for each one you still want to share.");
  // The reload ends the extension's connection, so the call may fail although the reload happened;
  // the wait below decides by what the extension reports afterwards.
  await callBrowser("extension.reload").catch(ignore("the wait below checks the reload"));
  const deadline = Date.now() + RELOAD_WAIT_MS;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  let info = null;
  while (Date.now() < deadline) {
    info = await callBrowser("browser.info").catch(() => null);
    if (runsThisCode(info, build)) {
      note(`Reloaded in ${info.name}.`);
      return info;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (!info) fail(`The extension did not reconnect after the reload. On the extensions page of ${connected.name}, check that Developer mode and the ${product} extension are turned on. If both are, quit and reopen ${connected.name} (a browser that installed an update of itself but was not restarted may fail to start the reloaded extension), then run setup again.`);
  fail(
    info.version === manifest.version
      ? `The connected extension runs other code than ${extensionDir}, though its version is ${manifest.version}. It is probably loaded from another folder: remove it on the extensions page and load ${extensionDir}.`
      : `The connected extension is version ${info.version}, not ${manifest.version}. It is probably loaded from another folder: remove it on the extensions page and load ${extensionDir}.`,
  );
}

// A paused extension, or one with a problem, refuses every agent request, so setup is not done until
// that changes. Exported for tests.
export function requireReady(info) {
  if (info.problem) fail(problemMessage(info));
  if (info.paused) fail(pausedMessage(info, "so agents cannot use it"));
}

// The process listening on the hub port and its command line, when the system can tell.
function portHolder() {
  const lsof = spawnSync("lsof", ["-nP", "-t", `-iTCP:${HUB_PORT}`, "-sTCP:LISTEN"], { encoding: "utf8" });
  const pid = lsof.stdout?.trim().split("\n")[0];
  if (!pid) return null;
  return { pid, command: spawnSync("ps", ["-o", "command=", "-p", pid], { encoding: "utf8" }).stdout?.trim() ?? "" };
}

function portTaken(error) {
  const holder = portHolder();
  // Such a server outlives an uninstall, which takes the token it could prove itself with.
  if (holder?.command.includes(join("mcp", "server.mjs"))) return `An agent session started earlier still holds 127.0.0.1:${HUB_PORT} with its ${product} server (process ${holder.pid}), and setup cannot verify it (${error.message}). Restart or end the agent sessions that use ${product}, then run setup again. Do not load the extension before that.`;
  return `No ${product} hub that knows the hub token answers on 127.0.0.1:${HUB_PORT} (${error.message}). Find the program with \`lsof -nP -iTCP:${HUB_PORT} -sTCP:LISTEN\`, stop it and run setup again.`;
}

// The version stays the same between releases, so the extension must also report this copy's code
// fingerprint (`build`, see shared.js) to count as updated.
const runsThisCode = (info, build) => info?.version === manifest.version && Boolean(build) && info.build === build;

/** @param {{ clients?: string }} [options] `clients`: the comma-separated client IDs of --clients. */
export async function setup({ clients } = {}) {
  const plan = await preflight(clients);
  const firstInstall = !existsSync(installed);
  installFiles();
  protectBackups();
  await registerPairingHost(plan.dataDirs);
  if (firstInstall) trustNotice();
  const build = await import(join(installed, "extension", "shared.js"))
    .then(({ extensionBuild }) => extensionBuild((file) => readFile(join(extensionDir, file), "utf8")))
    .then(({ hash }) => hash, () => null);
  if (!build) fail(`The installation is damaged: the code in ${extensionDir} cannot be read in full. Reinstall ${product} from Homebrew or a new release zip, then run setup again.`);
  const registered = registerServer(plan);
  const { callBrowser, isNotConnected } = await import(join(installed, "mcp", "browser-link.mjs"));
  // A hub of an older version, run by an agent session started before the update, cannot be reached.
  const connected = await callBrowser("browser.info").catch((error) => {
    if (error.code === HUB_VERSION_MISMATCH) fail(error.message);
    if (!isNotConnected(error)) fail(portTaken(error));
    return null;
  });
  if (connected) {
    if (runsThisCode(connected, build)) note(`Connected to ${connected.name}. The extension is up to date.`);
    else await reloadExtension(callBrowser, connected, build);
  } else {
    openExtensionsPage();
    const info = await waitForExtension(callBrowser);
    // An extension enabled from another folder, or an older copy, connects too; it must run this version.
    if (!runsThisCode(info, build)) await reloadExtension(callBrowser, info, build);
  }
  // The user may pause agents while setup runs, so the extension's state counts as of now.
  requireReady(await callBrowser("browser.info").catch((error) => fail(`The extension stopped answering: ${error.message}`)));
  if (!registered) fail(`${product} is installed, but registering the MCP server failed for an agent CLI (see above).`);
  step(`${product} is ready. Start a new agent session to use it.`);
}

// Run directly (node installer/install.mjs, Install Bruse.command); `bruse setup` imports it.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const flag = process.argv.indexOf("--clients");
  await setup({ clients: flag > 0 ? (process.argv[flag + 1] ?? "") : undefined });
  process.exit(0);
}
