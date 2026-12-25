import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Worker } from "node:worker_threads";
import { browserCopy, freePort, startSession, until } from "./harness.mjs";

// The server runs from a copy: an error in a cell makes it look for open tabs, which must not reach the
// hub or the state directory of a Bruse installed on this machine.
let copy;
before(async () => {
  copy = browserCopy(await freePort());
});
after(() => copy?.remove());

async function server(t) {
  const client = await startSession(copy.serverPath, { stateDir: join(copy.dir, "state") });
  t.after(() => client.close());
  return client;
}

test("MCP ignores non-object JSON and answers subsequent requests", async (t) => {
  const client = await server(t);
  client.write('null\n42\nfalse\n"hello"\ninvalid json\n');
  const reply = await client.request("ping");
  assert.deepEqual(reply.result, {});
});

test("REPL persists and redeclares declarations across cells", async (t) => {
  const client = await server(t);
  await client.js('let x = 1; const label = "first";');
  assert.match(await client.js("nodeRepl.write([x, label])"), /1.*first/s);
  await client.js("let x = 4;");
  assert.match(await client.js("nodeRepl.write(x)"), /4/);
});

test("long output keeps the error that ended the cell", async (t) => {
  const client = await server(t);
  const code = 'nodeRepl.write("first\\n" + "row\\n".repeat(10000)); throw new Error("action failed");';
  const { result } = await client.request("tools/call", { name: "js", arguments: { code } });
  const text = result.content.map((item) => item.text).join("");
  assert.equal(result.isError, true);
  assert.ok(text.includes("Error: action failed"));
  assert.ok(text.startsWith("first\n"));
  assert.ok(text.length <= 30_000);
});

test("truncation reports the omitted slice without splitting Unicode or moving images", async (t) => {
  const client = await server(t);
  const code = `
    const s = "a" + "𝄞".repeat(22000) + "b";
    nodeRepl.write(s.slice(0, 21001));
    await nodeRepl.emitImage("data:image/png;base64,AQ==");
    nodeRepl.write(s.slice(21001, 23001));
    await nodeRepl.emitImage("data:image/png;base64,Ag==");
    nodeRepl.write(s.slice(23001));
  `;
  const { result } = await client.request("tools/call", { name: "js", arguments: { code } });
  const [head, first, second, tail] = result.content;
  assert.deepEqual(result.content.map((item) => item.type), ["text", "image", "image", "text"]);
  assert.deepEqual([first.data, second.data], ["AQ==", "Ag=="]);
  assert.ok(head.text.isWellFormed() && tail.text.isWellFormed());
  const slice = head.text.match(/slice\((\d+), (\d+)\)/);
  assert.ok(slice);
  const original = "a" + "𝄞".repeat(22000) + "b";
  assert.ok(head.text.startsWith(original.slice(0, Number(slice[1])) + "\n… Output truncated"));
  assert.ok(tail.text === original.slice(Number(slice[2])));
  assert.ok(head.text.length + tail.text.length <= 30_000);
  assert.equal(await client.js("nodeRepl.write(s.length)"), String(original.length));
});

for (const [name, source, expected] of [
  ["block comment between function and its name", "let { a } = { a: 1 }, b = function /* one\n two */ named() { return 17 }\nlet after = b()", 17],
  ["block comment before !==", "let { a } = { a: 1 }, after = 18 /* one\n two */ !== 0", true],
  ["line break before !=", "let { a } = { a: 1 }, after = 19\n != 0", true],
  ["carriage return", "let before = 1\rlet after = 20", 20],
  ["patterns between plain declarators", "var n, { a } = { a: 25 }, [c] = [1], m = 2;\nlet after = [n, a, c, m]", "[ undefined, 25, 1, 2 ]"],
  ["array pattern on the line after a function expression", "let f = function () {}\nlet [c] = [31]\nlet after = [typeof f, c]", "[ 'function', 31 ]"],
  ["name without initializer before a line that starts with a bracket", "let a = 32, b\n[x][0]\nlet after = [a, b]", "[ 32, undefined ]"],
  ["name without initializer before a template with a substitution", "var b\n`t${x}`\nlet after = [b, 33]", "[ undefined, 33 ]"],
  ["a comment and a strict mode directive", "// setup\n'use strict'\nconst after = 29;", 29],
  ["a strict mode directive without a semicolon", "'use strict'\nlet [after] = [30]", 30],
]) {
  test(`REPL preserves declaration after ${name}`, async (t) => {
    const client = await server(t);
    await client.js("let x = 1; let obj = { return: 1 };");
    await client.js(source);
    assert.equal((await client.js("nodeRepl.write(after)")).trim(), String(expected));
  });
}

test("completed fetch calls release their stop-signal listeners", async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/empty") return res.writeHead(204).end();
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const address = srv.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const replUrl = new URL("../browser/mcp/repl.mjs", import.meta.url).href;
  const worker = new Worker(
    `import { getEventListeners } from "node:events";
     import { parentPort, workerData } from "node:worker_threads";
     const { Repl } = await import(workerData.replUrl);
     const repl = new Repl();
     const res = await repl.run(
       \`for (let i = 0; i < 10; i++) {
          const r = await fetch(\${JSON.stringify(workerData.origin + "/ok")});
          if (await r.text() !== "ok") throw new Error("bad body");
          const e = await fetch(\${JSON.stringify(workerData.origin + "/empty")});
          if (e.status !== 204) throw new Error("bad status");
        }\`,
       10_000,
     );
     parentPort.postMessage({ isError: res.isError, listeners: getEventListeners(repl.life.controller.signal, "abort").length });`,
    { eval: true, execArgv: [], workerData: { origin, replUrl } },
  );
  t.after(() => worker.terminate());
  const [reply] = await once(worker, "message");
  assert.equal(reply.isError, false);
  assert.equal(reply.listeners, 0);
});

test("setImmediate forwards its own arguments and stopped running calls do not schedule real timers", async (t) => {
  const replUrl = new URL("../browser/mcp/repl.mjs", import.meta.url).href;
  const worker = new Worker(
    `import { parentPort, workerData } from "node:worker_threads";
     const { Repl } = await import(workerData.replUrl);
     const repl = new Repl();
     const argsRes = await repl.run(
       \`const empty = await new Promise((resolve) => setImmediate((...args) => resolve(args)));
        const pair = await new Promise((resolve) => setImmediate((a, b) => resolve([a, b]), "x", 2));
        nodeRepl.write(JSON.stringify({ empty, pair }));\`,
       5_000,
     );
     const running = repl.run(
       \`globalThis.stoppedRan = 0;
        await new Promise((resolve) => { globalThis.resumeStopped = resolve; });
        const h = setTimeout(() => { globalThis.stoppedRan++; }, 10);
        h.unref();
        clearTimeout(h);
        setTimeout(() => { globalThis.stoppedRan++; }, 10);\`,
       10_000,
     );
     await new Promise((resolve) => setTimeout(resolve, 20));
     repl.stop();
     repl.context.resumeStopped();
     await running;
     const timersSize = repl.timers?.size ?? -1;
     await new Promise((resolve) => setTimeout(resolve, 50));
     parentPort.postMessage({
       argsError: argsRes.isError,
       args: JSON.parse(argsRes.content.map((item) => item.text).join("")),
       timersSize,
       stoppedRan: repl.context.stoppedRan,
     });`,
    { eval: true, execArgv: [], workerData: { replUrl } },
  );
  t.after(() => worker.terminate());
  const [reply] = await once(worker, "message");
  assert.equal(reply.argsError, false);
  assert.deepEqual(reply.args, { empty: [], pair: ["x", 2] });
  assert.equal(reply.timersSize, 0, "stopped running cell registered no real timer");
  assert.equal(reply.stoppedRan, 0);
});

test("a worker crash during stop reports lost state instead of claiming variables are kept", async (t) => {
  const client = await server(t);
  await client.js(
    `const alive = 42;
     const { parentPort } = await import("node:worker_threads");
     const send = parentPort.postMessage.bind(parentPort);
     parentPort.postMessage = (message, ...rest) => {
       if (message && message.result === null) process.exit(1);
       return send(message, ...rest);
     };`,
  );
  const { result } = await client.request("tools/call", {
    name: "js",
    arguments: { code: "await new Promise(() => {});", timeout_ms: 400 },
  });
  const text = result.content.map((item) => item.text).join("\n");
  assert.equal(result.isError, true);
  assert.match(text, /The REPL had to be restarted\. Its variables are gone/);
  assert.doesNotMatch(text, /Variables and tabs from earlier calls are kept/);
  assert.equal((await client.js("nodeRepl.write(typeof alive)")).trim(), "undefined");
});

test("an image file is shown by its content, not by its name", async (t) => {
  const client = await server(t);
  const path = join(copy.dir, "picture.png");
  writeFileSync(path, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  const { result } = await client.request("tools/call", { name: "js", arguments: { code: `await nodeRepl.emitImage(${JSON.stringify(path)});` } });
  assert.equal(result.content.find((item) => item.type === "image")?.mimeType, "image/jpeg");
});
