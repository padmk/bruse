// The copies setup and uninstall keep of agent client configuration files are the user's only, as
// SECURITY.md says of everything Bruse writes, whatever the umask and the mode of the original.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const clients = fileURLToPath(new URL("../installer/clients.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "client-backups-test-"));
after(() => rmSync(home, { recursive: true, force: true }));

test("backups of client configuration files are private", () => {
  const config = join(home, ".cursor", "mcp.json");
  mkdirSync(join(home, ".cursor"));
  writeFileSync(config, JSON.stringify({ mcpServers: {} }));
  chmodSync(config, 0o644);
  // Two changes in a row, as setup's remove and add make them, each keep their own copy.
  const script = `
    process.umask(0o022);
    const { moreClients } = await import(${JSON.stringify(clients)});
    const cursor = moreClients(() => null, "bruse").find((client) => client.name === "Cursor");
    for (let i = 0; i < 2; i++) if (cursor.add(["node", "server.mjs"]).status !== 0) process.exit(2);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_DATA_HOME: join(home, "data") } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const backups = join(home, "data", "bruse", "backups");
  assert.equal(statSync(backups).mode & 0o777, 0o700);
  const files = readdirSync(backups);
  assert.equal(files.length, 2);
  for (const file of files) assert.equal(statSync(join(backups, file)).mode & 0o777, 0o600, file);
  // The client's own file keeps its mode.
  assert.equal(statSync(config).mode & 0o777, 0o644);
});

test("setup makes backups an earlier version left readable private, also when it changes no file", () => {
  const backups = join(home, "older", "bruse", "backups");
  mkdirSync(backups, { recursive: true, mode: 0o755 });
  chmodSync(backups, 0o755);
  writeFileSync(join(backups, "cursor-1.json"), "{}", { mode: 0o644 });
  // Links in the folder change nothing: not the file they point to, and a dangling one does not stop setup.
  const outside = join(home, "outside.json");
  writeFileSync(outside, "{}", { mode: 0o644 });
  chmodSync(outside, 0o644);
  symlinkSync(outside, join(backups, "linked.json"));
  symlinkSync(join(home, "missing.json"), join(backups, "dangling.json"));
  const script = `const { protectBackups } = await import(${JSON.stringify(clients)}); protectBackups();`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_DATA_HOME: join(home, "older") } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(statSync(backups).mode & 0o777, 0o700);
  assert.equal(statSync(join(backups, "cursor-1.json")).mode & 0o777, 0o600);
  assert.equal(statSync(outside).mode & 0o777, 0o644);
});

test("setup writes no copy through a link in place of the backups folder", () => {
  const data = join(home, "linked");
  const elsewhere = join(home, "elsewhere");
  mkdirSync(join(data, "bruse"), { recursive: true });
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(data, "bruse", "backups"));
  const config = join(home, ".cursor", "mcp.json");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(config, JSON.stringify({ mcpServers: {} }));
  const script = `
    const { moreClients } = await import(${JSON.stringify(clients)});
    const cursor = moreClients(() => null, "bruse").find((client) => client.name === "Cursor");
    process.exit(cursor.add(["node", "server.mjs"]).status === 1 ? 0 : 2);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_DATA_HOME: data } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("a client configuration that is a link stays one, and the file it points to gets the change", () => {
  const linkedHome = join(home, "dotfiles-user");
  const target = join(linkedHome, "dotfiles", "mcp.json");
  const config = join(linkedHome, ".cursor", "mcp.json");
  mkdirSync(join(linkedHome, "dotfiles"), { recursive: true });
  mkdirSync(join(linkedHome, ".cursor"));
  writeFileSync(target, JSON.stringify({ mcpServers: { other: { command: "other" } } }));
  symlinkSync(target, config);
  const script = `
    const { moreClients } = await import(${JSON.stringify(clients)});
    const cursor = moreClients(() => null, "bruse").find((client) => client.name === "Cursor");
    process.exit(cursor.add(["node", "server.mjs"]).status);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: linkedHome, XDG_DATA_HOME: join(linkedHome, "data") } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(lstatSync(config).isSymbolicLink(), "the link was replaced");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(target, "utf8")).mcpServers), ["other", "bruse"]);
  assert.deepEqual(readdirSync(join(linkedHome, "dotfiles")), ["mcp.json"], "no temporary file stays behind");
});

test("a client configuration that links to a missing file is refused, not replaced", () => {
  const linkedHome = join(home, "dangling-user");
  const config = join(linkedHome, ".cursor", "mcp.json");
  mkdirSync(join(linkedHome, ".cursor"), { recursive: true });
  symlinkSync(join(linkedHome, "missing.json"), config);
  const script = `
    const { moreClients } = await import(${JSON.stringify(clients)});
    const cursor = moreClients(() => null, "bruse").find((client) => client.name === "Cursor");
    if (cursor.registration() !== "unknown") process.exit(3);
    process.exit(cursor.add(["node", "server.mjs"], "missing").status === 0 ? 4 : 0);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: linkedHome, XDG_DATA_HOME: join(linkedHome, "data") } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(lstatSync(config).isSymbolicLink(), "the link was replaced");
});
