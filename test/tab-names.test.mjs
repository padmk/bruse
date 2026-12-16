import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hubClient, lastJson, startEnvironment, startSite, until } from "./harness.mjs";

let site, env;
before(async () => {
  env = await startEnvironment();
  site = await startSite({ "/": "<title>Order</title><button>Save</button>" });
});
after(async () => {
  await env?.close();
  await site?.close();
});
const read = async (s, code) => lastJson(await s.js(`nodeRepl.write(JSON.stringify(await (${code})))`));
const open = () => `cua.createBrowserTab('1', '${site.origin}/')`;

test("a summary binds its ID even after navigation and origin URLs compare canonically", async () => {
  const s = await env.session();
  await s.js(`const one = await ${open()}`);
  const id = await read(s, "one.id");
  assert.equal(await read(s, `(await cua.getTab({url:"${site.origin}"},{emit:false})).id`), id);
  await s.js(`const saved = (await cua.listTabs({emit:false})).find(t => t.id === one.id); const two = await ${open()}`);
  await assert.rejects(s.js(`await cua.getTab({url:"${site.origin}"})`), /found 2/);
  await s.js(`await one.goto("${site.origin}/#new")`);
  assert.equal(await read(s, "(await cua.getTab(saved,{emit:false})).id"), id);
  await s.js("await one.close()");
  await assert.rejects(s.js("await cua.getTab(saved)"));
  await s.close();
});

test("name lookup survives js_reset, navigation and duplicate URLs and never opens a missing tab", async () => {
  const s = await env.session();
  await s.js(`const order = await ${open()}`);
  await s.js(`const other = await ${open()}; await order.setName("order-2"); await order.goto("${site.origin}/#confirm")`);
  const id = await read(s, "order.id");
  await s.request("tools/call", { name: "js_reset", arguments: {} });
  const result = await s.js('const found = await cua.getTab({name:"order-2"})');
  assert.match(result, /#confirm/);
  assert.equal(await read(s, "found.id"), id);
  await s.js('await found.setName("invoice")');
  await assert.rejects(s.js('await cua.getTab({name:"order-2"})'), /found 0/);
  await s.js("await found.setName(null)");
  await assert.rejects(s.js('await cua.getTab({name:"invoice"})'), /found 0/);
  assert.equal((await read(s, "cua.listTabs({emit:false})")).length, 2);
  await s.close();
});

test("concurrent naming has one winner, refuses invalid names and permits reuse after close", async () => {
  const s = await env.session();
  await s.js(`const a = await ${open()}`);
  await s.js(`const b = await ${open()}`);
  for (const value of ["", "a".repeat(65), "-name", "a b", 42]) {
    await assert.rejects(s.js(`await a.setName(${JSON.stringify(value)})`), /tab name/);
  }
  const results = await read(s, 'Promise.allSettled([a.setName("same"),b.setName("same")])');
  assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  const named = await read(s, 'cua.listTabs({emit:false})');
  assert.equal(named.filter(t => t.name === "same").length, 1);
  await s.js('const winner = await cua.getTab({name:"same"},{emit:false}); await winner.close(); const remaining = winner === a ? b : a; await remaining.setName("same")');
  assert.equal(await read(s, '(await cua.getTab({name:"same"},{emit:false})).id'), await read(s, 'remaining.id'));
  await s.close();
});

test("names belong to the owning session even when all agents see the same tabs", async () => {
  const s = await env.session();
  await s.js(`const mine = await ${open()}`);
  await s.js('await mine.setName("local")');
  const id = Number(await read(s, "mine.id"));
  const peer = await hubClient(env.port, env.stateDir);
  try {
    await env.setAccessMode("all-tabs");
    const visible = (await peer.call("tabs.list")).find(tab => tab.id === id);
    assert.ok(visible);
    assert.equal(visible.name, undefined);
    await assert.rejects(peer.call("tabs.name", { tabId: id, name: "other" }), /Only the session/);
    const theirs = await peer.call("tabs.create", {url:site.origin});
    await peer.call("tabs.name", {tabId:theirs.id, name:"local"});
    assert.equal(await read(s, '(await cua.getTab({name:"local"},{emit:false})).id'), String(id));
    await peer.call("session.end");
  } finally {
    await env.setAccessMode("agent-tabs");
    peer.close();
    await s.close();
  }
});

for (const action of ['setName("orders")', 'requestHandoff("login")', "markDeliverable()"]) {
  test(`a tab closed during ${action} cannot report success`, async (t) => {
    const s = await env.session();
    t.after(() => s.close());
    await s.js(`const order = await ${open()}`);
    const id = Number(await read(s, "order.id"));
    // The removal listener cannot clean up the entry until the queued write completes.
    const write = await env.holdCall("chrome.storage.local.set", `args[0].agentState?.tabs[${id}]`);
    const closeDuringWrite = async () => {
      try {
        await write.held();
        await env.inPopup(`chrome.tabs.remove(${id})`);
      } finally {
        await write.release();
      }
    };
    await Promise.all([assert.rejects(s.js(`await order.${action}`), /does not exist|closed/), closeDuringWrite()]);
  });
}

test("reloading during tab cleanup frees only the closed tab's name and handoff", async (t) => {
  const s = await env.session();
  t.after(() => s.close());
  await s.js(`const order = await ${open()}; await order.setName("orders"); await order.requestHandoff("login")`);
  await s.js(`const invoice = await ${open()}; await invoice.setName("invoice"); await invoice.requestHandoff("review")`);
  const id = Number(await read(s, "order.id"));
  const pending = await read(s, "invoice.handoffStatus()");
  const hold = await env.holdCall("chrome.storage.local.set", `args[0].agentState && !args[0].agentState.tabs[${id}]`);
  // Reload before onRemoved saves its change. The old worker and its held call disappear together.
  const peer = await hubClient(env.port, env.stateDir);
  t.after(() => peer.close());
  let reloading = false;
  try {
    await env.inPopup(`chrome.tabs.remove(${id})`);
    await hold.held();
    await peer.call("extension.reload");
    reloading = true;
  } finally {
    if (!reloading) await hold.release();
  }
  await until(async () => await read(s, "order.handoffStatus()") === null, { message: "closed tab's handoff to be forgotten" });
  assert.deepEqual(await read(s, "invoice.handoffStatus()"), pending);
  assert.equal(await read(s, '(await cua.getTab({name:"invoice"},{emit:false})).id'), await read(s, "invoice.id"));
  await s.js('await invoice.setName("orders")');
  const worker = await env.worker();
  t.after(() => worker.close());
  await until(async () => await worker.evaluate("chrome.action.getBadgeText({})") === "1", { message: "only the live handoff to count" });
});
