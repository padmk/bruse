// The hub's WebSocket parser on its own, as an authenticated peer sees it: which framing it takes and
// which closes the connection. No browser is needed.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { after, before, test } from "node:test";
import { acceptUpgrade } from "../browser/mcp/websocket.mjs";
import { frame, listeningPort, until } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

/** @type {net.Server} */
let server;
/** @type {{ messages: string[], closed: boolean }[]} */
const peers = [];
before(async () => {
  server = net.createServer((socket) => {
    const peer = acceptUpgrade({ headers: { "sec-websocket-key": randomBytes(16).toString("base64") } }, socket);
    if (!peer) return;
    peer.authenticated();
    const seen = { messages: /** @type {string[]} */ ([]), closed: false };
    peers.push(seen);
    peer.on("message", (/** @type {string} */ text) => seen.messages.push(text));
    peer.on("close", () => (seen.closed = true));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
after(() => new Promise((resolve) => server.close(resolve)));

const text = (value) => Buffer.from(value);

// Sends `frames` on a new connection, then a final "end" message, and returns what the peer saw.
async function exchange(frames) {
  const count = peers.length;
  const socket = net.connect(listeningPort(server), "127.0.0.1");
  socket.on("error", ignore("the parser closing the connection may reset it; the peer's record says what happened"));
  try {
    await once(socket, "connect");
    const seen = await until(() => peers[count], { message: "the peer" });
    socket.write(Buffer.concat([...frames, frame(0x1, text("end"))]));
    await until(() => seen.closed || seen.messages.includes("end"), { timeoutMs: 3_000, message: "the peer to read or close" });
    return seen;
  } finally {
    socket.destroy();
  }
}

test("whole and fragmented text messages arrive", async () => {
  const seen = await exchange([frame(0x1, text("one")), frame(0x1, text("tw"), { fin: false }), frame(0x0, text("o"))]);
  assert.deepEqual(seen.messages, ["one", "two", "end"]);
  assert.equal(seen.closed, false);
});

test("a message in up to 1024 frames arrives, one in more closes the connection", async () => {
  const frames = (count) => [frame(0x1, text("x"), { fin: false }), ...Array.from({ length: count - 2 }, () => frame(0x0, Buffer.alloc(0), { fin: false })), frame(0x0, Buffer.alloc(0))];
  assert.deepEqual((await exchange(frames(1024))).messages, ["x", "end"]);
  const seen = await exchange(frames(1025));
  assert.equal(seen.closed, true);
  assert.deepEqual(seen.messages, []);
});

test("broken framing closes the connection", async () => {
  for (const [name, frames] of Object.entries({
    "a new message inside an unfinished one": [frame(0x1, text("a"), { fin: false }), frame(0x1, text("b"))],
    "a continuation without a message": [frame(0x0, text("a"))],
    "a binary frame": [frame(0x2, text("a"))],
    "a reserved opcode": [frame(0x3, text("a"))],
    "a reserved bit": [frame(0x1, text("a"), { rsv: 0x40 })],
    "a ping over 125 bytes": [frame(0x9, randomBytes(126))],
  })) {
    const seen = await exchange(frames);
    assert.equal(seen.closed, true, name);
    assert.deepEqual(seen.messages, [], name);
  }
});

test("a ping of 125 bytes gets its pong", async () => {
  const payload = randomBytes(125);
  const socket = net.connect(listeningPort(server), "127.0.0.1");
  let data = Buffer.alloc(0);
  socket.on("data", (/** @type {Buffer} */ chunk) => (data = Buffer.concat([data, chunk])));
  try {
    await once(socket, "connect");
    socket.write(frame(0x9, payload));
    await until(() => data.includes(Buffer.concat([Buffer.from([0x8a, 125]), payload])), { timeoutMs: 3_000, message: "the pong" });
  } finally {
    socket.destroy();
  }
});
