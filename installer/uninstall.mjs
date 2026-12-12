// Removes what setup added: the MCP registrations, the installed copy and the pairing state. The user
// removes the extension on the extensions page, which this opens: the browser lets an extension remove
// itself without asking, or with a dialog only after a click, and agents must not be able to do the former.

import { installedPairingHosts } from "./native-host.mjs";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { agentClients, fail, failureReason, installRoot, installed, installedBrowser, moveToTrash, note, product, showPage, source, step } from "./lib.mjs";

export async function uninstall() {
  step(`Uninstalling ${product}`);
  const browserDir = existsSync(installed) ? installed : source;
  const { STATE_DIR } = await import(join(browserDir, "mcp", "config.mjs"));
  let failed = 0;
  for (const client of agentClients()) {
    const registration = client.registration();
    if (registration === "unknown") {
      failed++;
      note(`${client.name}: could not read its MCP configuration. Check it before retrying.`);
      continue;
    }
    if (registration !== "installed") {
      note(`${client.name}: ${registration === "other" ? "kept another server's registration" : "was not registered"}`);
      continue;
    }
    const result = client.remove();
    if (result.status === 0) note(`${client.name}: removed`);
    else {
      failed++;
      note(`${client.name}: failed (${failureReason(result)})`);
    }
  }
  // A registration left behind, or one that could not be checked and removed, must still find its
  // server, so the files stay until it is gone.
  if (failed) fail("Removing the MCP server failed for an agent CLI (see above); the installed files were kept.");
  const left = [];
  for (const path of [installRoot, STATE_DIR]) {
    if (!existsSync(path)) continue;
    // Moving the rest would leave an installation that remains without its pairing.
    if (left.includes(installRoot) && `${resolve(path)}${sep}`.startsWith(`${installRoot}${sep}`)) {
      note(`Kept ${path} with the installation it is in`);
      continue;
    }
    try {
      moveToTrash(path);
      note(`Moved ${path} to the Trash`);
    } catch (error) {
      left.push(path);
      note(`Could not move ${path} to the Trash: ${error.message}`);
    }
  }
  // A kept installation still needs its hosts to pair. They only name the launcher's path, so they are
  // found after the installation has gone.
  if (left.includes(installRoot)) note("Kept the native pairing hosts with the installation; run `bruse uninstall` again once it is gone.");
  else {
    for (const host of installedPairingHosts(installed)) {
      try {
        moveToTrash(host.path);
        note(`Moved ${host.path} to the Trash`);
      } catch (error) {
        left.push(host.path);
        note(`Could not move ${host.path} to the Trash: ${error.message}`);
      }
    }
  }
  step("To finish");
  const browser = installedBrowser();
  note(`Remove the ${product} extension on the extensions page of the browser you loaded it in${browser ? ` (this opens ${browser.page})` : ""}.`);
  if (browser && !process.env.BRUSE_NO_OPEN) showPage(browser.app, browser.page);
  // The bruse command itself is a Homebrew package when it runs from Homebrew's Cellar.
  if (/\/Cellar\//.test(source)) note(`Run \`brew uninstall ${product.toLowerCase()}\` to remove the \`${product.toLowerCase()}\` command.`);
  note(`Restart agent sessions started before now; they keep running the removed MCP server until they end.`);
  if (left.length) fail(`These are left in place; move them to the Trash by hand: ${left.join(", ")}`);
}
