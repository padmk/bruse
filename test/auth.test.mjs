import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { hubClient, rawPeer, startEnvironment, until, upgrade } from "./harness.mjs";

let env;
let hub;
const call = (session) => session.js("await cua.getState();");
const secretPath = () => join(env.stateDir, "extension-secret");

before(async () => {
  env = await startEnvironment();
});
after(async () => {
  await env?.close();
});

async function rejectedExtension(message) {
  const peer = await rawPeer(env.port, "/extension", `chrome-extension://${env.browser.extensionId}`);
  try {
    const challenge = await peer.next();
    assert.equal(challenge.type, "challenge");
    peer.send(typeof message === "function" ? message(challenge) : message);
    await until(() => peer.closed, { message: "unauthenticated extension to close" });
    // While the real extension is connected, the hub answers an accepted proof with "busy".
    assert.ok(!peer.messages.some(({ type }) => type === "auth-ok" || type === "busy"), "the hub accepted the proof");
  } finally {
    peer.destroy();
  }
}

test("first connection pairs", { timeout: 120_000 }, async () => {
  hub = await env.session();
  await call(hub);
});

test("hub rejects web origins", { timeout: 60_000 }, async () => {
  for (const [path, origin] of [
    ["/client", "https://example.com"],
    ["/extension", "https://example.com"],
    ["/extension", "chrome-extension://abcdefghijklmnopabcdefghijklmnop"],
  ]) {
    const result = await upgrade(env.port, path, origin);
    if (result.socket) result.socket.destroy();
    assert.equal(result.status, 403);
  }
});

test("hub rejects requests addressed to another host name", { timeout: 60_000 }, async () => {
  const accepted = await upgrade(env.port, "/client");
  accepted.socket?.destroy();
  assert.ok(accepted.socket, "a client on 127.0.0.1 connects");
  // A page on a domain that resolves to 127.0.0.1 sends its own name as Host.
  for (const [path, origin] of [
    ["/client", undefined],
    ["/extension", `chrome-extension://${env.browser.extensionId}`],
  ]) {
    const result = await upgrade(env.port, path, origin, `rebind.example:${env.port}`);
    result.socket?.destroy();
    assert.equal(result.status, 403);
  }
});

test("a client must prove the hub token", { timeout: 60_000 }, async () => {
  const impostor = await rawPeer(env.port, "/client");
  try {
    const challenge = await impostor.next();
    assert.equal(challenge.type, "challenge");
    assert.equal(challenge.protocol, 2);
    impostor.send({ type: "auth", nonce: "1".repeat(64), mac: createHmac("sha256", "wrong").update(`client:${challenge.nonce}:${"1".repeat(64)}`).digest("hex") });
    await until(() => impostor.closed, { message: "client with a wrong MAC to be closed" });
    assert.ok(!impostor.messages.some((message) => message.type === "auth-ok"), "unauthenticated client received auth-ok");
  } finally {
    impostor.destroy();
  }
  // hubClient proves the token and checks the hub's proof.
  const client = await hubClient(env.port, env.stateDir);
  try {
    assert.ok((await client.call("browser.info")).version);
  } finally {
    client.close();
  }
});

test("an older client that presents the token in the URL is served", { timeout: 60_000 }, async () => {
  const token = readFileSync(join(env.stateDir, "hub-token"), "utf8").trim();
  assert.equal((await upgrade(env.port, `/client?token=${"0".repeat(64)}`)).socket, undefined, "a wrong token in the URL is refused");
  const older = await rawPeer(env.port, `/client?token=${token}`);
  try {
    older.send({ type: "hello", sessionId: randomUUID() });
    older.send({ id: 1, method: "browser.info", params: {} });
    const reply = await older.next((message) => message.id === 1);
    assert.equal(reply.error, undefined);
    assert.ok(reply.result.version);
    assert.ok(!older.messages.some((message) => message.type === "challenge"), "an older client got the new handshake");
  } finally {
    older.destroy();
  }
});

test("unauthenticated connections get small messages only", { timeout: 60_000 }, async () => {
  for (const [path, origin] of [
    ["/client", undefined],
    ["/extension", `chrome-extension://${env.browser.extensionId}`],
  ]) {
    const peer = await rawPeer(env.port, path, origin);
    try {
      await peer.next();
      // The start of a 1 MiB message: the hub refuses it before it arrives in full.
      const header = Buffer.from([0x81, 0x80 | 127, 0, 0, 0, 0, 0, 0x10, 0, 0, 1, 2, 3, 4]);
      peer.socket.write(Buffer.concat([header, Buffer.alloc(1024, 0x20)]));
      await until(() => peer.closed, { timeoutMs: 2_000, message: `${path} connection with an oversized message to be closed` });
    } finally {
      peer.destroy();
    }
  }
  await call(hub);
});

test("hub bounds the connections that have not authenticated", { timeout: 60_000 }, async () => {
  const peers = [];
  try {
    for (let i = 0; i < 32; i++) {
      const peer = await rawPeer(env.port, "/client");
      peers.push(peer);
      await peer.next();
    }
    const refused = await upgrade(env.port, "/client");
    refused.socket?.destroy();
    assert.equal(refused.status, 503);
  } finally {
    for (const peer of peers) peer.destroy();
  }
  await until(
    async () => {
      const client = await hubClient(env.port, env.stateDir).catch(() => null);
      client?.close();
      return client;
    },
    { message: "hub to take clients again" },
  );
  await call(hub);
});

test("impostors cannot authenticate or replace the pairing", { timeout: 120_000 }, async () => {
  const original = readFileSync(secretPath(), "utf8");
  for (const message of [
    { type: "auth", mac: "0".repeat(64), nonce: "1".repeat(64), acceptsBusy: true },
    { type: "auth", mac: "é".repeat(64), nonce: "1".repeat(64), acceptsBusy: true },
    // A nonce that is no string, which a regular expression cannot even turn into one.
    { type: "auth", mac: "0".repeat(64), nonce: { toString: 1 } },
    { type: "pair", secret: "a".repeat(64), nonce: "x" },
  ]) {
    await rejectedExtension(message);
    assert.equal(readFileSync(secretPath(), "utf8"), original);
    await call(hub);
  }
});

test("a pairing secret cut short is no key the hub takes", { timeout: 120_000 }, async () => {
  const original = readFileSync(secretPath(), "utf8");
  const partial = original.slice(0, 2);
  writeFileSync(secretPath(), partial);
  try {
    const nonce = "1".repeat(64);
    await rejectedExtension((challenge) => ({ type: "auth", nonce, acceptsBusy: true, mac: createHmac("sha256", partial).update(`extension:${challenge.nonce}`).digest("hex") }));
  } finally {
    writeFileSync(secretPath(), original);
  }
  await call(hub);
});

test("reinstalled extension retrieves the existing native pairing without a reset", { timeout: 120_000 }, async () => {
  const original = readFileSync(secretPath(), "utf8");
  await env.browser.cdp.send("Extensions.uninstall", { id: env.browser.extensionId });
  await env.browser.cdp.send("Extensions.loadUnpacked", { path: env.copy.extensionDir });
  await call(hub);
  assert.equal(readFileSync(secretPath(), "utf8"), original);
});

test("another session takes over the hub without re-pairing", { timeout: 120_000 }, async () => {
  const original = readFileSync(secretPath(), "utf8");
  const client = await env.session();
  await call(client);
  await call(hub);
  await hub.close();
  await until(
    async () => {
      try {
        await call(client);
        return true;
      } catch {
        return false;
      }
    },
    { timeoutMs: 40_000, message: "client to take over hub" },
  );
  assert.equal(readFileSync(secretPath(), "utf8"), original);
});

test("another paired profile cannot displace the connected extension", { timeout: 120_000 }, async () => {
  await call(await env.session());
  const client = await hubClient(env.port, env.stateDir);
  await until(() => client.call("browser.info").catch(() => null), { message: "the extension to connect" });
  const { id: tabId } = await client.call("tabs.create", { url: "about:blank" });
  const refused = assert.rejects(client.call("downloads.wait", { tabId, timeoutMs: 25_000 }), /disconnected while the request was in flight/);
  // A second connection that proves the same pairing secret.
  const replacement = await rawPeer(env.port, "/extension", `chrome-extension://${env.browser.extensionId}`);
  try {
    const challenge = await replacement.next((message) => message.type === "challenge");
    const secret = readFileSync(secretPath(), "utf8").trim();
    const nonce = randomBytes(32).toString("hex");
    replacement.send({ type: "auth", nonce, mac: createHmac("sha256", secret).update(`extension:${challenge.nonce}`).digest("hex") });
    await until(() => replacement.closed, { message: "second connection to time out" });
    assert.ok(!replacement.messages.some((m) => m.type === "auth-ok"));
    assert.ok(await client.call("browser.info"));
    await env.browser.cdp.send("Extensions.uninstall", { id: env.browser.extensionId });
    const started = Date.now();
    await refused;
    assert.ok(Date.now() - started < 5_000, "the request ended with its connection");
  } finally {
    replacement.destroy();
    client.close();
  }
});
