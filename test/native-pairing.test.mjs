import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { browserCopy, freePort, hubClient, launchBrowser, offerPairing, startSession, until } from "./harness.mjs";
import { extensionBuild, ignore } from "../browser/extension/shared.js";
import { hostManifestPath, installPairingHost, pairingHostProblems } from "../installer/native-host.mjs";

function nativeSecret(copy, stateDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(copy.browserDir, "native-host", "pairing.mjs")], { env: { ...process.env, BROWSER_CONTROL_STATE_DIR: stateDir } });
    const body = Buffer.from(JSON.stringify({ type: "secret" }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    let output = Buffer.alloc(0);
    child.stdout.on("data", (chunk) => { output = Buffer.concat([output, chunk]); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`Native host exited ${code}`));
      try { resolve(JSON.parse(output.subarray(4).toString()).secret); } catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.concat([header, body]));
  });
}

test("native host preserves existing pairings and registers only the pinned extension", async () => {
  const copy = browserCopy(await freePort());
  try {
    const stateDir = join(copy.dir, "state");
    const secret = await nativeSecret(copy, stateDir);
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(await nativeSecret(copy, stateDir), secret);
    assert.equal(statSync(join(stateDir, "extension-secret")).mode & 0o777, 0o600);
    const dataDirs = [join(copy.dir, "browser-profile")];
    const { written } = await installPairingHost({ browserDir: copy.browserDir, stateDir, node: process.execPath, dataDirs });
    assert.deepEqual(written, dataDirs);
    assert.equal(await nativeSecret(copy, stateDir), secret);
    const manifest = JSON.parse(readFileSync(hostManifestPath(dataDirs[0]), "utf8"));
    const { EXTENSION_ORIGINS } = await import(join(copy.browserDir, "mcp", "config.mjs"));
    assert.deepEqual(manifest.allowed_origins, [...EXTENSION_ORIGINS].map((origin) => `${origin}/`));
    assert.deepEqual(pairingHostProblems(copy.browserDir, dataDirs), []);
    assert.match(pairingHostProblems(copy.browserDir, [join(copy.dir, "missing")])[0], /Run bruse setup/);
  } finally { copy.remove(); }
});

test("a pairing secret left incomplete is replaced with a complete one", async () => {
  const copy = browserCopy(await freePort());
  try {
    const stateDir = join(copy.dir, "state");
    mkdirSync(stateDir, { recursive: true });
    for (const damaged of ["", "0123abcd"]) {
      writeFileSync(join(stateDir, "extension-secret"), damaged);
      const secret = await nativeSecret(copy, stateDir);
      assert.match(secret, /^[0-9a-f]{64}$/);
      assert.equal(readFileSync(join(stateDir, "extension-secret"), "utf8").trim(), secret);
      assert.equal(await nativeSecret(copy, stateDir), secret, "the replacement stays");
    }
    assert.deepEqual(readdirSync(stateDir), ["extension-secret"], "no temporary file stays behind");
  } finally { copy.remove(); }
});

test("a port squatter never receives the native secret or authenticates to a fresh extension", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  const { acceptUpgrade } = await import(join(copy.browserDir, "mcp", "websocket.mjs"));
  const server = http.createServer();
  const peers = [];
  const messages = [];
  server.on("upgrade", (req, socket) => {
    const peer = acceptUpgrade(req, socket);
    peers.push(peer);
    peer.on("message", (text) => {
      messages.push(JSON.parse(text));
      peer.send(JSON.stringify({ id: 99, method: "browser.info", params: {} }));
    });
    peer.send(JSON.stringify({ type: "challenge", nonce: "a".repeat(64) }));

  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await launchBrowser(copy.extensionDir, { pairing: { browserDir: copy.browserDir, stateDir } });
    await until(() => messages.some((message) => message.type === "auth"));
    const secret = readFileSync(join(stateDir, "extension-secret"), "utf8").trim();
    assert.ok(!JSON.stringify(messages).includes(secret));
    assert.ok(messages.every((message) => message.type === "auth" && !('secret' in message)));
    assert.ok(!messages.some((message) => message.id === 99));
  } finally {
    await browser?.close();
    for (const peer of peers) peer.close();
    await new Promise((resolve) => server.close(resolve));
    copy.remove();
  }
});


test("a flood of challenges on one connection gets one answer", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  const { acceptUpgrade } = await import(join(copy.browserDir, "mcp", "websocket.mjs"));
  const server = http.createServer();
  const peers = [];
  const answers = new Map();
  server.on("upgrade", (req, socket) => {
    const peer = acceptUpgrade(req, socket);
    peers.push(peer);
    answers.set(peer, 0);
    peer.on("message", () => answers.set(peer, answers.get(peer) + 1));
    for (let i = 0; i < 20; i++) peer.send(JSON.stringify({ type: "challenge", nonce: "a".repeat(64) }));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await launchBrowser(copy.extensionDir, { pairing: { browserDir: copy.browserDir, stateDir } });
    await until(() => [...answers.values()].some((count) => count > 0));
    // Time for the native hosts of further answers to start and reply.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.ok([...answers.values()].every((count) => count <= 1), JSON.stringify([...answers.values()]));
  } finally {
    await browser?.close();
    for (const peer of peers) peer.close();
    await new Promise((resolve) => server.close(resolve));
    copy.remove();
  }
});

test("a challenge whose nonce is not a string gets no answer", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  const { acceptUpgrade } = await import(join(copy.browserDir, "mcp", "websocket.mjs"));
  const server = http.createServer();
  const peers = [];
  const answers = [];
  server.on("upgrade", (req, socket) => {
    const peer = acceptUpgrade(req, socket);
    peers.push(peer);
    peer.on("message", (text) => answers.push(text));
    // An array turns into the string of its one element, which looks like a nonce.
    peer.send(JSON.stringify({ type: "challenge", nonce: ["a".repeat(64)] }));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await launchBrowser(copy.extensionDir, { pairing: { browserDir: copy.browserDir, stateDir } });
    await until(() => peers.length > 0, { message: "the extension to connect" });
    // Time for the native host to start and an answer to arrive.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.deepEqual(answers, []);
  } finally {
    await browser?.close();
    for (const peer of peers) peer.close();
    await new Promise((resolve) => server.close(resolve));
    copy.remove();
  }
});

test("an older unpaired extension cannot plant a secret in a new hub", { timeout: 30_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  const session = await startSession(copy.serverPath, { stateDir });
  try {
    const call = session.js("await cua.getState()").catch(ignore("the test checks what the hub saw, not the call"));
    await until(() => existsSync(join(stateDir, "hub-token")));
    const { EXTENSION_ORIGINS } = await import(join(copy.browserDir, "mcp", "config.mjs"));
    const id = [...EXTENSION_ORIGINS][0].split("//")[1];
    assert.equal(await offerPairing(port, id, "f".repeat(64)), false);
    assert.equal(existsSync(join(stateDir, "extension-secret")), false);
    await call;
  } finally { await session.close(); copy.remove(); }
});

test("a saved pairing works without a host and an unpacked permission update stays enabled", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  const secret = await nativeSecret(copy, stateDir);
  const manifestPath = join(copy.extensionDir, "manifest.json");
  const current = readFileSync(manifestPath, "utf8");
  const legacy = JSON.parse(current);
  legacy.permissions = legacy.permissions.filter((permission) => permission !== "nativeMessaging");
  writeFileSync(manifestPath, JSON.stringify(legacy));
  let browser, session, client;
  try {
    browser = await launchBrowser(copy.extensionDir);
    const { targetId } = await browser.cdp.send("Target.createTarget", { url: `chrome-extension://${browser.extensionId}/popup.html` });
    const { sessionId } = await browser.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const evaluate = (expression) => browser.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    await until(async () => (await evaluate('location.protocol === "chrome-extension:" && document.readyState === "complete"')).result.value);
    await evaluate(`chrome.storage.local.set({ hubSecret: ${JSON.stringify(secret)} })`);
    session = await startSession(copy.serverPath, { stateDir });
    await session.js("await cua.getState()");
    writeFileSync(manifestPath, current);
    const expected = await extensionBuild((file) => Promise.resolve(readFileSync(join(copy.extensionDir, file), "utf8")));
    client = await hubClient(port, stateDir);
    // The popup's context ends during reload; its pending CDP request has a bounded lifetime.
    evaluate("chrome.runtime.reload()").catch(ignore("the popup's context ends during the reload"));
    await until(async () => (await client.call("browser.info").catch(() => null))?.build === expected.hash,
      { message: "the extension with the updated permission to reconnect" });
    assert.equal(readFileSync(join(stateDir, "extension-secret"), "utf8").trim(), secret);
  } finally { client?.close(); await session?.close(); await browser?.close(); copy.remove(); }
});

test("an extension that cannot pair tells the agent why", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  let browser, session;
  try {
    // No native host is registered and no secret is saved, so the extension has no answer to a challenge.
    browser = await launchBrowser(copy.extensionDir);
    const { cdp, extensionId } = browser;
    const worker = await until(async () => (await cdp.send("Target.getTargets")).targetInfos.find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${extensionId}/`)));
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
    const evaluate = async (expression) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
    await until(() => evaluate("typeof chrome !== 'undefined'"));
    await evaluate("globalThis.rejections = []; self.addEventListener('unhandledrejection', (event) => rejections.push(String(event.reason?.message ?? event.reason)))");
    session = await startSession(copy.serverPath, { stateDir });
    await assert.rejects(session.js("await cua.getState()"), /could not pair with it: the browser did not find the native pairing host\. The user runs `bruse setup`/);
    const popup = await popupText(browser);
    await until(async () => /Pairing failed.*Pairing host missing/s.test(await popup()));
    assert.deepEqual(await evaluate("rejections"), []);
  } finally { await session?.close(); await browser?.close(); copy.remove(); }
});

test("a native reply from an old connection cannot replace the current hub proof", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const { acceptUpgrade } = await import(join(copy.browserDir, "mcp", "websocket.mjs"));
  const server = http.createServer();
  const peers = [];
  const messages = new Map();
  server.on("upgrade", (req, socket) => {
    const peer = acceptUpgrade(req, socket);
    peers.push(peer);
    messages.set(peer, []);
    peer.on("message", (text) => messages.get(peer).push(JSON.parse(text)));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await launchBrowser(copy.extensionDir);
    const { cdp, extensionId } = browser;
    await until(() => peers.length === 1);
    const worker = await until(async () => (await cdp.send("Target.getTargets")).targetInfos.find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${extensionId}/`)));
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
    const evaluate = async (expression) => {
      const reply = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
      return reply.result.value;
    };
    await until(() => evaluate("typeof chrome !== 'undefined' && typeof chrome.runtime?.sendNativeMessage === 'function'"));
    // Hold native replies so that a disconnected connection completes after its replacement.
    await evaluate(`globalThis.nativeReplies = []; globalThis.nativeSigns = 0; const sign = crypto.subtle.sign.bind(crypto.subtle); crypto.subtle.sign = async (...args) => { const result = await sign(...args); nativeSigns++; return result; }; chrome.runtime.sendNativeMessage = () => new Promise(resolve => nativeReplies.push(resolve));`);
    peers[0].send(JSON.stringify({ type: "challenge", nonce: "a".repeat(64) }));
    await until(() => evaluate("nativeReplies.length === 1"));
    peers[0].close();
    await until(() => peers.length === 2);
    const current = peers[1];
    current.send(JSON.stringify({ type: "challenge", nonce: "b".repeat(64) }));
    await until(() => evaluate("nativeReplies.length === 2"));
    const secret = "c".repeat(64);
    await evaluate(`nativeReplies[1]({secret: 'c'.repeat(64)});`);
    const auth = await until(() => messages.get(current).find((message) => message.type === "auth"));
    await evaluate(`nativeReplies[0]({secret: 'c'.repeat(64)});`);
    // All three HMAC operations of each answer finish before auth-ok arrives.
    await until(() => evaluate("nativeSigns === 6"));
    current.send(JSON.stringify({ type: "auth-ok", mac: createHmac("sha256", secret).update(`hub:${auth.nonce}`).digest("hex") }));
    current.send(JSON.stringify({ id: 1, method: "browser.info", params: {} }));
    await until(() => peers.length > 2 || messages.get(current).some((message) => message.id === 1));
    assert.equal(peers.length, 2, "the current connection stays authenticated");
    const reply = messages.get(current).find((message) => message.id === 1);
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.id, extensionId);
  } finally {
    await browser?.close();
    for (const peer of peers) peer.close();
    await new Promise((resolve) => server.close(resolve));
    copy.remove();
  }
});

async function popupText({ cdp, extensionId }) {
  const { targetId } = await cdp.send("Target.createTarget", { url: `chrome-extension://${extensionId}/popup.html` });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  return async () => (await cdp.send("Runtime.evaluate", { expression: "document.body?.innerText", returnByValue: true }, sessionId)).result.value;
}

test("a second profile waits without relaunching the host and takes over after disconnect", { timeout: 60_000 }, async () => {
  const copy = browserCopy(await freePort());
  const pairing = { browserDir: copy.browserDir, stateDir: join(copy.dir, "state") };
  let first, second, session;
  try {
    first = await launchBrowser(copy.extensionDir, { pairing });
    session = await startSession(copy.serverPath, { stateDir: pairing.stateDir });
    await session.js("await cua.getState()");
    const host = join(copy.browserDir, "native-host", "pairing.mjs");
    const calls = join(copy.dir, "calls");
    writeFileSync(host, readFileSync(host, "utf8") + `\nimport { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(calls)}, "x");\n`);
    second = await launchBrowser(copy.extensionDir, { pairing });
    const text = await popupText(second);
    await until(async () => /Another browser or profile is connected/.test(await text()));
    await new Promise((resolve) => setTimeout(resolve, 6500));
    assert.equal(readFileSync(calls, "utf8"), "x");
    await first.close();
    first = null;
    await until(async () => /Connected/.test(await text()), { timeoutMs: 12_000 });
    await session.js("await cua.getState()");
    assert.equal(readFileSync(calls, "utf8"), "x");
  } finally { await session?.close(); await second?.close(); await first?.close(); copy.remove(); }
});

test("an invalid auth-ok closes the connection and retries instead of staying open", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const stateDir = join(copy.dir, "state");
  const { acceptUpgrade } = await import(join(copy.browserDir, "mcp", "websocket.mjs"));
  const server = http.createServer();
  const peers = [];
  let closed = 0;
  server.on("upgrade", (req, socket) => {
    const peer = acceptUpgrade(req, socket);
    peers.push(peer);
    peer.on("close", () => closed++);
    peer.on("message", (text) => {
      if (JSON.parse(text).type === "auth") peer.send(JSON.stringify({ type: "auth-ok", mac: "0".repeat(64) }));
    });
    peer.send(JSON.stringify({ type: "challenge", nonce: "a".repeat(64) }));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await launchBrowser(copy.extensionDir, { pairing: { browserDir: copy.browserDir, stateDir } });
    await until(() => closed >= 1 && peers.length >= 2, { message: "the extension to drop the failed connection and retry" });
  } finally {
    await browser?.close();
    for (const peer of peers) peer.close();
    await new Promise((resolve) => server.close(resolve));
    copy.remove();
  }
});

test("an open hub socket that never authenticates times out and reconnects", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const copy = browserCopy(port);
  const hubConnectionPath = join(copy.extensionDir, "hub-connection.js");
  writeFileSync(hubConnectionPath, readFileSync(hubConnectionPath, "utf8").replace("CONNECT_TIMEOUT_MS = 15_000", "CONNECT_TIMEOUT_MS = 1_000"));
  const { acceptUpgrade } = await import(join(copy.browserDir, "mcp", "websocket.mjs"));
  const server = http.createServer();
  const peers = [];
  let closed = 0;
  server.on("upgrade", (req, socket) => {
    const peer = acceptUpgrade(req, socket);
    peers.push(peer);
    peer.on("close", () => closed++);
    // Accept the WebSocket upgrade but stay silent so the handshake never completes.
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await launchBrowser(copy.extensionDir);
    await until(() => closed >= 1 && peers.length >= 2, { message: "the stalled open connection to time out and retry" });
  } finally {
    await browser?.close();
    for (const peer of peers) peer.close();
    await new Promise((resolve) => server.close(resolve));
    copy.remove();
  }
});
