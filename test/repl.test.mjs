import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { Worker } from "node:worker_threads";
import { onLines } from "../browser/mcp/lines.mjs";

async function server(t) {
  const child = spawn(process.execPath, ["browser/mcp/server.mjs"], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const pending = new Map();
  let id = 0;
  onLines(child.stdout, (line) => {
    const reply = JSON.parse(line);
    pending.get(reply.id)?.(reply);
  });
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    clearTimeout(timer);
  });
  return {
    child,
    async request(method, params = {}) {
      const requestId = ++id;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No reply to ${method}: ${stderr}`)), 10000);
        pending.set(requestId, (reply) => {
          clearTimeout(timer);
          pending.delete(requestId);
          resolve(reply);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
      });
    },
  };
}

async function cell(client, code) {
  const reply = await client.request("tools/call", { name: "js", arguments: { code } });
  assert.equal(reply.result?.isError, false, JSON.stringify(reply));
  return reply.result.content.map((item) => item.text).join("\n");
}

test("MCP ignores non-object JSON and answers subsequent requests", async (t) => {
  const client = await server(t);
  client.child.stdin.write('null\n42\nfalse\n"hello"\ninvalid json\n');
  const reply = await client.request("ping");
  assert.deepEqual(reply.result, {});
});

test("REPL persists and redeclares declarations across cells", async (t) => {
  const client = await server(t);
  await cell(client, 'let x = 1; const label = "first";');
  assert.match(await cell(client, "nodeRepl.write([x, label])"), /1.*first/s);
  await cell(client, "let x = 4;");
  assert.match(await cell(client, "nodeRepl.write(x)"), /4/);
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
  assert.equal(await cell(client, "nodeRepl.write(s.length)"), String(original.length));
});

for (const [name, source, expected] of [
  ["postfix", "x++\nlet after = 11", 11],
  ["prefix", "++x\nlet after = 12", 12],
  ["typeof before prefix", "typeof ++x\nlet after = 13", 13],
  ["await before prefix", "await ++x\nlet after = 14", 14],
  ["keyword property", "obj.return++\nlet after = 15", 15],
  ["block comment that spans lines", "let before = 1 /* one\n two */ let after = 16", 16],
  ["block comment between function and its name", "let { a } = { a: 1 }, b = function /* one\n two */ named() { return 17 }\nlet after = b()", 17],
  ["block comment before !==", "let { a } = { a: 1 }, after = 18 /* one\n two */ !== 0", true],
  ["line break before !=", "let { a } = { a: 1 }, after = 19\n != 0", true],
  ["carriage return", "let before = 1\rlet after = 20", 20],
  ["line separator", "let before = 1\u2028let after = 21", 21],
  ["block comment with a paragraph separator", "let before = 1 /* one\u2029two */ let after = 22", 22],
  ["object pattern before a name without initializer", "const { a } = { a: 23 }, b;\nlet after = [a, b]", "[ 23, undefined ]"],
  ["array pattern before a name without initializer", "let [a] = [24], b;\nlet after = [a, b]", "[ 24, undefined ]"],
  ["patterns between plain declarators", "var n, { a } = { a: 25 }, [c] = [1], m = 2;\nlet after = [n, a, c, m]", "[ undefined, 25, 1, 2 ]"],
  ["pattern initialized by a function whose body starts on the next line", "let n = 26, { name } = function named()\n{};\nlet after = [n, name]", "[ 26, 'named' ]"],
  ["pattern initialized by a template whose substitution ends on the next line", "let n = 27, [ch] = `${\"x\"\n}`, m = 2;\nlet after = [n, ch, m]", "[ 27, 'x', 2 ]"],
  ["object pattern on the line after a statement without a semicolon", "let n = 29\nconst { b } = { b: 30 }\nlet after = [n, b]", "[ 29, 30 ]"],
  ["array pattern on the line after a function expression", "let f = function () {}\nlet [c] = [31]\nlet after = [typeof f, c]", "[ 'function', 31 ]"],
  ["name without initializer before a line that starts with a bracket", "let a = 32, b\n[x][0]\nlet after = [a, b]", "[ 32, undefined ]"],
  ["pattern initialized by a template whose middle text starts on the next line", "let [ch] = `${1\n}-${2}`;\nlet after = [ch, 34]", "[ '1', 34 ]"],
  ["name without initializer before a template with a substitution", "var b\n`t${x}`\nlet after = [b, 33]", "[ undefined, 33 ]"],
  ["pattern initialized with a regular expression after a division", "let [ch] = 8 / /,x/.source.length + \"\", b = 28;\nlet after = [ch, b]", "[ '4', 28 ]"],]) {
  test(`REPL preserves declaration after ${name}`, async (t) => {
    const client = await server(t);
    await cell(client, "let x = 1; let obj = { return: 1 };");
    await cell(client, source);
    assert.equal((await cell(client, "nodeRepl.write(after)")).trim(), String(expected));
  });
}

// A soft reset keeps the worker, and the server passes on no answer to a browser call from before the
// reset, so the worker ends such calls itself.
test("a reset ends the browser call a running cell waits for", async (t) => {
  const { Worker } = await import("node:worker_threads");
  const worker = new Worker(new URL("../browser/mcp/repl-worker.mjs", import.meta.url), { workerData: { sessionId: "test-session" } });
  t.after(() => worker.terminate());
  const messages = [];
  worker.on("message", (message) => messages.push(message));
  const next = (matches, timeoutMs) =>
    new Promise((resolve, reject) => {
      const found = messages.find(matches);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error(`No matching worker message within ${timeoutMs} ms: ${JSON.stringify(messages)}`)), timeoutMs);
      worker.on("message", function listener(message) {
        if (!matches(message)) return;
        clearTimeout(timer);
        worker.off("message", listener);
        resolve(message);
      });
    });
  worker.postMessage({ type: "run", id: 1, code: "await cua.listTabs({ emit: false });", timeoutMs: 30_000 });
  const call = await next((message) => message.type === "browser-call", 5_000);
  worker.postMessage({ type: "reset", id: 2 });
  await next((message) => message.id === 2, 2_000);
  const run = await next((message) => message.id === 1, 2_000);
  const text = run.result.content.map((item) => item.text).join("\n");
  assert.equal(run.result.isError, true, text);
  assert.match(text, /The REPL was reset/);
  // A late answer to the call changes nothing: no second result, and the worker still runs cells.
  worker.postMessage({ type: "browser-reply", callId: call.callId, result: [] });
  worker.postMessage({ type: "run", id: 3, code: "nodeRepl.write('after');", timeoutMs: 5_000 });
  const after = await next((message) => message.id === 3, 5_000);
  assert.equal(after.result.content.map((item) => item.text).join("\n"), "after");
  assert.equal(messages.filter((message) => message.id === 1).length, 1, "the cell has one result");
});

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
    { eval: true, execArgv: [], workerData: { sessionId: "test-session", origin, replUrl } },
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
    { eval: true, execArgv: [], workerData: { sessionId: "test-session", replUrl } },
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
  await cell(
    client,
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
  assert.equal((await cell(client, "nodeRepl.write(typeof alive)")).trim(), "undefined");
});
