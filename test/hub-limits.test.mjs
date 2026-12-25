// How the hub stores its token. No browser is needed: the session becomes the hub when its first call
// links up.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browserCopy, freePort, startSession, until } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

let port, copy, stateDir, session, pending;
const tokenPath = () => join(stateDir, "hub-token");

before(async () => {
  port = await freePort();
  copy = browserCopy(port);
  stateDir = join(copy.dir, "state");
  mkdirSync(stateDir, { mode: 0o755 });
  // A token file left readable by others, as an older install or a manual copy could leave it.
  writeFileSync(tokenPath(), "0".repeat(64), { mode: 0o644 });
  session = await startSession(copy.serverPath, { stateDir });
  // Without a browser the call fails once the extension wait ends; it only makes the session the hub.
  pending = session.js("await cua.getState();", 60_000).catch(ignore("the call fails without a browser; it only makes the session the hub"));
  await until(() => readFileSync(tokenPath(), "utf8").trim() !== "0".repeat(64), { message: "the hub to write its token" });
});
after(async () => {
  await pending;
  await session?.close();
  copy?.remove();
});

test("the hub makes an existing token file and state directory private", () => {
  assert.equal(statSync(tokenPath()).mode & 0o777, 0o600);
  assert.equal(statSync(stateDir).mode & 0o777, 0o700);
});
