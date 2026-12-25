import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../installer/install.mjs", import.meta.url));
const dataHome = mkdtempSync(join(tmpdir(), "install-test-"));
// The installer moves the previous copy to this stand-in for the Trash.
process.env.BROWSER_CONTROL_TRASH_DIR = join(dataHome, "trash");
after(() => rmSync(dataHome, { recursive: true, force: true }));

// Runs installFiles over an existing installation in its own process (fail() exits), with renames into
// the installed path failing as `failing` says: "staged" fails only the new copy, "both" also the restore,
// and "trash" fails no rename but the move of the previous copy to the Trash.
function update(name, failing) {
  const root = join(dataHome, name, "bruse");
  const installed = join(root, "browser");
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "previous.txt"), "previous");
  const script = `
    import { renameSync } from "node:fs";
    const { installFiles } = await import(${JSON.stringify(installer)});
    installFiles({ rename: (from, to) => {
      if (to.endsWith("/browser") && (${JSON.stringify(failing)} === "both" || (${JSON.stringify(failing)} === "staged" && from.includes("browser.new-")))) throw new Error("injected");
      renameSync(from, to);
    }, ...(${JSON.stringify(failing)} === "trash" && { trash: () => { throw new Error("injected"); } }) });`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: join(dataHome, name) } });
  return { root, installed, code: result.status, output: result.stdout + result.stderr };
}

test("a failed move of the new copy puts the previous installation back", { timeout: 60_000 }, () => {
  const { root, installed, code, output } = update("restore", "staged");
  assert.equal(code, 1, output);
  assert.equal(readFileSync(join(installed, "previous.txt"), "utf8"), "previous");
  assert.match(output, /Could not install the new copy \(injected\)/);
  assert.deepEqual(readdirSync(root), ["browser"]);
});

test("a failed restore keeps the backup and says how to restore it", { timeout: 60_000 }, () => {
  const { root, installed, code, output } = update("keep", "both");
  assert.equal(code, 1, output);
  assert.equal(existsSync(installed), false);
  const backups = readdirSync(root).filter((name) => name.startsWith("browser.previous-"));
  assert.equal(backups.length, 1);
  const backup = join(root, backups[0]);
  assert.equal(readFileSync(join(backup, "previous.txt"), "utf8"), "previous");
  assert.ok(output.includes(`mv '${backup}' '${installed}'`), output);
});

test("a failed move of the previous copy to the Trash keeps the new installation and names the leftover", { timeout: 60_000 }, () => {
  const { root, installed, code, output } = update("trash", "trash");
  assert.equal(code, 0, output);
  assert.equal(existsSync(join(installed, "previous.txt")), false);
  const backups = readdirSync(root).filter((name) => name.startsWith("browser.previous-"));
  assert.equal(backups.length, 1);
  assert.ok(output.includes(join(root, backups[0])), output);
});

// Runs setup's last check on a browser.info in its own process (fail() exits).
function requireReady(info) {
  const script = `const { requireReady } = await import(${JSON.stringify(installer)}); requireReady(${JSON.stringify(info)});`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: join(dataHome, "ready") } });
  return { code: result.status, output: result.stdout + result.stderr };
}

test("setup is not ready while the extension reports a problem", { timeout: 60_000 }, () => {
  const problem = requireReady({ name: "Brave", paused: false, problem: "Storage stays open." });
  assert.equal(problem.code, 1, problem.output);
  assert.match(problem.output, /Brave refuses agent requests: Storage stays open\. Update Brave, then run `bruse setup`/);
});

test("a blocked state directory stops setup before it replaces an existing copy", () => {
  const home = join(dataHome, "blocked");
  const browser = join(home, "bruse", "browser");
  mkdirSync(browser, { recursive: true });
  mkdirSync(join(home, "Applications", "Chromium.app"), { recursive: true });
  writeFileSync(join(home, "chromium"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(browser, "previous.txt"), "keep");
  const state = join(home, "bruse", "state");
  writeFileSync(state, "blocked");
  const result = spawnSync(process.execPath, [installer], {
    encoding: "utf8", timeout: 10_000,
    env: { HOME: home, XDG_DATA_HOME: home, PATH: home + ":/usr/bin:/bin", BROWSER_CONTROL_TRASH_DIR: join(home, "trash"), BRUSE_NO_OPEN: "1" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot write to .*state/);
  assert.equal(readFileSync(join(browser, "previous.txt"), "utf8"), "keep");
});

test("a relative XDG_DATA_HOME is ignored", () => {
  const script = `const { DATA_DIR } = await import(${JSON.stringify(new URL("../browser/mcp/config.mjs", import.meta.url).href)}); console.log(DATA_DIR)`;
  const dataDir = (XDG_DATA_HOME) => spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { HOME: "/home/user", XDG_DATA_HOME } }).stdout.trim();
  assert.equal(dataDir("data"), "/home/user/.local/share/bruse");
  assert.equal(dataDir("/data"), "/data/bruse");
});

test("the installer also runs when its path goes through a link", () => {
  const home = join(dataHome, "through-link");
  mkdirSync(join(home, "bruse"), { recursive: true });
  writeFileSync(join(home, "bruse", "state"), "blocked");
  const link = join(home, "package");
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), link);
  const result = spawnSync(process.execPath, [join(link, "installer", "install.mjs")], {
    encoding: "utf8", timeout: 10_000,
    env: { HOME: home, XDG_DATA_HOME: home, PATH: "/usr/bin:/bin", BROWSER_CONTROL_TRASH_DIR: join(home, "trash"), BRUSE_NO_OPEN: "1" },
  });
  // A blocked state directory stops setup at its first checks.
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Cannot write to .*state/);
});
