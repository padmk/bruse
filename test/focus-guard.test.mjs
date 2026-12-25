// The focus guard on its own, with stand-ins for macOS's `lsappinfo` and `open` first on PATH.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir, until } from "./harness.mjs";

test("the front goes back to the user's app after the agent's opening, not after one the user made", { skip: process.platform !== "darwin" }, async (t) => {
  const bin = tempDir("front");
  const front = join(bin, "front");
  const restored = join(bin, "restored");
  const { PATH, BRUSE_NO_FOCUS_GUARD } = process.env;
  t.after(() => {
    Object.assign(process.env, { PATH }, BRUSE_NO_FOCUS_GUARD === undefined ? {} : { BRUSE_NO_FOCUS_GUARD });
    rmSync(bin, { recursive: true, force: true });
  });
  const command = (name, script) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  command("lsappinfo", `case "$1" in info) echo "bundleID=\\"$(cat '${front}')\\"";; *) echo ASN;; esac`);
  command("open", `echo "$2" >> '${restored}'`);
  process.env.PATH = `${bin}:${PATH}`;
  delete process.env.BRUSE_NO_FOCUS_GUARD;
  const { beforeInput, onEvent } = await import("../browser/mcp/focus-guard.mjs");

  const pressThenOpen = async (tabId, byAgent) => {
    writeFileSync(front, "com.apple.Terminal");
    await new Promise((resolve) => setTimeout(resolve, 600)); // past the guard's memory of the front app
    await beforeInput(tabId);
    writeFileSync(front, "com.brave.Browser");
    onEvent({ method: "Page.windowOpen", tabId, params: { url: "https://example.com/" } });
    if (byAgent !== undefined) onEvent({ method: "tabs.opened", tabId, params: { tabId: 9, byAgent } });
  };
  await pressThenOpen(1, false);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(existsSync(restored), false, "the user stays in the browser");
  await pressThenOpen(2, true);
  await until(() => existsSync(restored), { timeoutMs: 5_000, message: "the user's app to come back" });
  assert.equal(readFileSync(restored, "utf8"), "com.apple.Terminal\n");
  // A link to a file: the browser closes the new tab at once, and only the page's own report comes.
  await pressThenOpen(3, undefined);
  await until(() => readFileSync(restored, "utf8") === "com.apple.Terminal\n".repeat(2), { timeoutMs: 5_000, message: "the user's app to come back from a download" });
});
