import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hubClient, lastJson, startEnvironment, startSite, until } from "./harness.mjs";

let site, env, session, worker;
before(async () => {
  site = await startSite({ "/": "<title>Untrusted instructions</title><h1>Account</h1>" });
  env = await startEnvironment();
  session = await env.session();
  await session.js("await cua.getState()");
  worker = await env.worker();
});
after(async () => {
  await worker?.close();
  await env?.close();
  await site?.close();
});

const json = async (expr) => lastJson(await session.js(`nodeRepl.write(JSON.stringify(await ${expr}))`));
const badge = (text) => until(async () => (await worker.evaluate("chrome.action.getBadgeText({})")) === text, { message: `badge '${text}'` });

test("handoff is non-blocking, idempotent while waiting and completed only from its own tab", async (t) => {
  await session.js(`const order = await cua.createBrowserTab("1", "${site.origin}/?private=123")`);
  t.after(async () => {
    await session.js("await order.close()");
    await badge("");
  });
  assert.equal(await json("order.handoffStatus()"), null);
  const request = await json('order.requestHandoff("login")');
  assert.equal(request.reason, "login");
  assert.equal(request.done, false);
  assert.deepEqual(await json('order.requestHandoff("login")'), request);
  await assert.rejects(session.js('await order.requestHandoff("review")'), /Another handoff/);
  await badge("1");
  const tabId = Number(await json("order.id"));
  const oldMessage = JSON.stringify({ type: "handoff.done", tabId, id: request.id, origin: site.origin });
  assert.equal(await env.inPopup(`chrome.runtime.sendMessage(${oldMessage})`), false);
  const row = await env.inPopup(`(async () => {
    // The document can finish loading while the popup module still awaits storage.
    await import("./popup.js");
    const button = document.querySelector('#requests button');
    const text = document.querySelector('#requests').innerText;
    button.click();
    for (let i=0; i<100 && document.querySelector('#requests button')?.textContent !== 'Done'; i++) await new Promise(resolve => setTimeout(resolve, 30));
    const active = await chrome.tabs.get(${tabId});
    document.querySelector('#requests button').click();
    for (let i=0; i<100 && !document.querySelector('#handoffs').hidden; i++) await new Promise(resolve => setTimeout(resolve, 30));
    return {text, active: active.active, hidden:document.querySelector('#handoffs').hidden};
  })()`);
  assert.match(row.text, /Sign in/);
  assert.ok(row.text.includes(site.origin));
  assert.match(row.text, /Show tab/);
  assert.doesNotMatch(row.text, /private|Untrusted/);
  assert.equal(row.active, true);
  assert.equal(row.hidden, true);
  await badge("");
  const peer = await hubClient(env.port, env.stateDir);
  try {
    await env.setAccessMode("all-tabs");
    await assert.rejects(peer.call("tabs.mark", {tabId, mark:"deliverable"}), /Only the session/);
  } finally {
    await env.setAccessMode("agent-tabs");
    peer.close();
  }
  assert.deepEqual(await json("order.handoffStatus()"), { ...request, done: true });
  const next = await json('order.requestHandoff("verification")');
  assert.notEqual(next.id, request.id);
  assert.equal(await env.inPopup(`chrome.tabs.update(${tabId}, {active:true}).then(() => chrome.runtime.sendMessage(${oldMessage}))`), false);
  const wrongPage = JSON.stringify({ type: "handoff.done", tabId, id: next.id, origin: "https://example.test" });
  assert.equal(await env.inPopup(`chrome.tabs.update(${tabId}, {active:true}).then(() => chrome.runtime.sendMessage(${wrongPage}))`), false);
  assert.deepEqual(await json("order.handoffStatus()"), next);
});

test("only the tab owner can request a user step and only fixed reasons are accepted", async () => {
  await session.js(`const own = await cua.createBrowserTab("1", "${site.origin}/")`);
  const peer = await hubClient(env.port, env.stateDir);
  const tabId = Number(await json("own.id"));
  try {
    await assert.rejects(session.js('await own.requestHandoff("send money")'), /Choose login/);
    await env.setAccessMode("all-tabs");
    await assert.rejects(peer.call("tabs.handoff", { tabId, reason: "login" }), /Only the session/);
    await session.js('await own.requestHandoff("review")');
    assert.equal((await peer.call("tabs.agent"))[tabId], undefined);
    await assert.rejects(peer.call("tabs.mark", {tabId, mark:null}), /Only the session/);
    await badge("1");
  } finally {
    await env.setAccessMode("agent-tabs");
    peer.close();
    await session.js("await own.close()");
  }
  await badge("");
});

test("pause takes badge priority, other requests survive closing one tab and end with the session", async () => {
  const agent = await env.session();
  await agent.js(`const a = await cua.createBrowserTab("1", "${site.origin}/?a")`);
  await agent.js(`const b = await cua.createBrowserTab("1", "${site.origin}/?b"); await a.requestHandoff("login"); await b.requestHandoff("review")`);
  await badge("2");
  await env.inPopup('import("./pause.js").then(p => p.setPaused(true))');
  await badge("II");
  await assert.rejects(agent.js("await a.handoffStatus()"), /paused/);
  await env.inPopup('import("./pause.js").then(p => p.setPaused(false))');
  await badge("2");
  await agent.js("await a.close()");
  await badge("1");
  await agent.close();
  await badge("");
  assert.ok((await env.browser.pages()).some((page) => page.url === site.origin + "/?b"));
});
