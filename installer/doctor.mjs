// Checks an installation step by step and says what to do about each problem.

import { spawnSync } from "node:child_process";
import { installedBrowserDataDirs } from "./browsers.mjs";
import { pairingHostProblems } from "./native-host.mjs";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MIN_NODE_MAJOR, agentClients, clientId, installed, installedVersion, manifest, note, problemMessage, product, serverPath, source, step } from "./lib.mjs";

// Discovery does not use a browser session. EOF ends the server without hub election.
function listsTools() {
  const input = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "doctor", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ].map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n").join("");
  const child = spawnSync(process.execPath, [serverPath], { input, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
  if (child.status !== 0) return false;
  try {
    const replies = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
    const tools = replies.find((reply) => reply.id === 2)?.result?.tools;
    return replies.some((reply) => reply.id === 1 && reply.result?.serverInfo) &&
      Array.isArray(tools) && ["js", "js_reset"].every((name) => tools.some((tool) => tool.name === name));
  } catch {
    return false;
  }
}

export async function doctor() {
  let problems = 0;
  const ok = (text) => note(`\x1b[32m✓\x1b[0m ${text}`);
  const bad = (text) => {
    problems++;
    note(`\x1b[31m✗\x1b[0m ${text}`);
  };
  step(`${product} ${manifest.version}`);

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= MIN_NODE_MAJOR) ok(`Node.js ${process.version}`);
  else bad(`Node.js ${process.version} is too old; ${product} needs ${MIN_NODE_MAJOR} or newer.`);

  const copy = installedVersion();
  const unreadable = !copy && existsSync(installed);
  if (unreadable) bad(`The installation is damaged: the manifest in ${installed} cannot be read. Reinstall ${product}, then run \`bruse setup\`.`);
  else if (!copy) bad(`Not installed in ${installed}; run \`bruse setup\`.`);
  else if (copy !== manifest.version) bad(`The installed copy is ${copy}; run \`bruse setup\` to install ${manifest.version}.`);
  else ok(`Installed in ${installed}`);

  // The pairing host is registered for each installed supported browser; with none there is nothing to check.
  const dataDirs = installedBrowserDataDirs();
  const hostProblems = pairingHostProblems(installed, dataDirs);
  for (const problem of hostProblems) bad(problem);
  if (!dataDirs.length) bad(`No supported browser found; install one that ${product} supports (see the README), then run \`bruse setup\`.`);
  else if (!hostProblems.length) ok("Native pairing hosts registered");

  // Setup registers only the clients the user picked, so an unregistered client is not a problem.
  const clients = agentClients();
  if (!clients.length) note("No supported agent client found; register the MCP server with your client by hand (see the README).");
  let registered = 0;
  for (const client of clients) {
    const registration = client.registration();
    if (registration === "unknown") bad(`${client.name}: could not read its MCP configuration.`);
    else if (registration === "installed") {
      registered++;
      ok(`${client.name}: registered`);
    } else if (registration === "other") bad(`${client.name}: registered with another server. To replace it, run \`bruse setup --clients ${clientId(client)}\`.`);
    else note(`- ${client.name}: not registered (\`bruse setup --clients ${clientId(client)}\` adds it)`);
  }
  if (clients.length && !registered) bad("No agent client is registered; run `bruse setup`.");

  const finish = () => {
    step(problems ? `${problems} problem${problems === 1 ? "" : "s"} found.` : "Everything looks right.");
    return problems === 0;
  };

  if (unreadable) return finish();
  // The installed copy's own modules, so the check talks to the hub the way agents do.
  const browserDir = copy ? installed : source;
  let EXTENSION_SECRET_PATH, callBrowser, build;
  try {
    if (copy && !existsSync(serverPath)) throw new Error("the MCP server is missing");
    ({ EXTENSION_SECRET_PATH } = await import(join(browserDir, "mcp", "config.mjs")));
    ({ callBrowser } = await import(join(browserDir, "mcp", "browser-link.mjs")));
    // The version stays the same between releases, so the code's fingerprint tells a browser that has
    // not reloaded the extension since an update.
    const { extensionBuild } = await import(join(browserDir, "extension", "shared.js"));
    ({ hash: build } = await extensionBuild((file) => readFile(join(browserDir, "extension", file), "utf8")));
  } catch {
    // Nothing a connected extension reports can be checked against this copy.
    bad(`The installation is damaged: the code in ${browserDir} cannot be read in full. Reinstall ${product}, then run \`bruse setup\`.`);
    return finish();
  }
  if (copy) {
    if (listsTools()) ok("MCP server listed js and js_reset");
    else bad("The installed MCP server failed to list its tools. Run `bruse setup`.");
  }
  if (existsSync(EXTENSION_SECRET_PATH)) ok("Native pairing secret exists");
  else bad("No native pairing secret yet; run `bruse setup` and load the extension.");
  try {
    const info = await callBrowser("browser.info");
    if (info.version === manifest.version && info.build !== build) bad(`Connected to ${info.name}, but its extension ${info.version} runs other code than ${join(browserDir, "extension")}, most likely from before an update; reload the extension (\`bruse setup\` does that).`);
    else if (info.version === manifest.version) ok(`Connected to ${info.name}, extension ${info.version}`);
    else bad(`Connected to ${info.name}, but its extension is ${info.version ? `version ${info.version}` : "an older version"}; run \`bruse setup\`.`);
    if (info.problem) bad(problemMessage(info));
    if (info.paused) bad(`Agents are paused in ${info.name}; resume them from the ${product} icon in the toolbar.`);
  } catch (error) {
    bad(`The browser did not connect: ${error.message}`);
  }

  return finish();
}
