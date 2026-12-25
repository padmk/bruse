import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startEnvironment } from "./harness.mjs";

let site, env, session;
before(async () => {
  env = await startEnvironment();
  site = await env.site({
    "/": `<title>Orders</title><p>Background text</p><input aria-label="Address">
      <button onclick="setTimeout(() => document.querySelector('[role=status]').textContent='Saved', 250)">Save</button>
      <div role="status">Ready</div><button onclick="confirm('Remove order?')">Remove</button>`,
  });
  session = await env.session();
  await session.js("await cua.getState()");
});
after(async () => {
  await env?.close();
});

test("a change wait needs a numbered observation and a finite positive deadline", async () => {
  await session.js(`const bare = await cua.createBrowserTab("1", "${site.origin}/", {emit:false})`);
  await assert.rejects(session.js("await bare.waitForChange()"), /getAXState\(\) before/);
  await session.js("await bare.getAXState({emit:false})");
  for (const ms of [0, -1, 0.1, Infinity, NaN, 2 ** 31]) {
    await assert.rejects(session.js(`await bare.waitForChange({timeoutMs:${ms}})`), /timeoutMs/);
  }
});

test("a compact wait keeps stable numbers, ignores focus and omitted text, and emits only the change", async () => {
  const tree = await session.js(`const order = await cua.createBrowserTab("1", "${site.origin}/", {interactiveOnly:true})`);
  const save = tree.match(/(\d+) button Save/);
  assert.ok(save);
  await session.js("await order.playwright.evaluate(() => document.querySelector('p').textContent = 'Other text')");
  const diff = await session.js(`await order.click(${save[1]}); await order.waitForChange({timeoutMs:10000})`);
  assert.match(diff, /Saved/);
  assert.doesNotMatch(diff, /no change|Other text|Address/);
  assert.equal(diff.match(/Browser tab:/g)?.length, 1);
  const full = await session.js("await order.getAXState()");
  assert.match(full, /Other text/);
  assert.ok(full.includes(save[0]));
});

test("a timeout consumes no diff and emit false returns an already changed value without printing it", async () => {
  await session.js(`const field = await cua.createBrowserTab("1", "${site.origin}/")`);
  await assert.rejects(session.js("await field.waitForChange({timeoutMs:300})"), /No change observed within 300 ms/);
  const quiet = await session.js(`await field.playwright.evaluate(() => document.querySelector('input').value = 'First street');
    const changed = await field.waitForChange({emit:false})`);
  assert.doesNotMatch(quiet, /First street|Browser tab:/);
  assert.match(await session.js("nodeRepl.write(changed)"), /~.*First street/);
  assert.match(await session.js("await field.getAXState()"), /no change/);
});

test("idle waits limit full reads and still detect values set without an event", async () => {
  await session.js(`const idle = await cua.createBrowserTab("1", "${site.origin}/"); await idle.getAXState();
    const observe = idle.readState.bind(idle);
    let reads = 0;
    idle.readState = (...args) => { reads++; return observe(...args) }`);
  await assert.rejects(session.js("await idle.waitForChange({timeoutMs:3000})"), /No change observed/);
  assert.match(await session.js("nodeRepl.write(String(reads <= 5))"), /true/);
  const updated = await session.js(`await idle.playwright.evaluate(() => {
    setTimeout(() => document.querySelector("input").value = "No event", 350);
  }); await idle.waitForChange({timeoutMs:5000})`);
  assert.match(updated, /No event/);
});

test("a URL fragment, a same-URL reload, and a removal all count as changes", async () => {
  await session.js(`const nav = await cua.createBrowserTab("1", "${site.origin}/")`);
  const url = await session.js("await nav.playwright.evaluate(() => history.pushState({}, '', '#orders')); await nav.waitForChange()");
  assert.match(url, /#orders/);
  const reloaded = await session.js("await nav.reload(); await nav.waitForChange()");
  assert.match(reloaded, /button Save/);
  const removed = await session.js("await nav.playwright.evaluate(() => document.querySelector('p').remove()); await nav.waitForChange()");
  assert.match(removed, /Removed:/);
});

test("dialog opening and dismissal count once each and leave the compact view selected", async () => {
  await session.js(`const modal = await cua.createBrowserTab("1", "${site.origin}/", {interactiveOnly:true})`);
  const opened = await session.js("await modal.playwright.getByText('Remove').click(); await modal.waitForChange()");
  assert.match(opened, /JavaScript confirm dialog is open: "Remove order\?"/);
  await assert.rejects(session.js("await modal.waitForChange({timeoutMs:250})"), /No change observed/);
  const closed = await session.js("await (await modal.getJsDialog()).dismiss(); await modal.waitForChange()");
  assert.match(closed, /Browser tab:.*Orders/);
  assert.doesNotMatch(closed, /dialog is open|Background text/);
});

test("a late browser reply cannot consume the next diff after the wait has expired", async () => {
  await session.js(`const slow = await cua.createBrowserTab("1", "${site.origin}/"); await slow.getAXState();
    await slow.playwright.evaluate(() => document.querySelector("p").textContent = "Late answer");
    const read = slow.readState.bind(slow), delayed = await read();
    const gate = Promise.withResolvers();
    slow.readState = () => gate.promise;`);
  try {
    await assert.rejects(session.js("await slow.waitForChange({timeoutMs:100})"), /No change observed/);
  } finally {
    await session.js("slow.readState = read; gate.resolve(delayed); await slow.playwright.waitForTimeout(0)");
  }
  const diff = await session.js("await slow.getAXState()");
  assert.match(diff, /Late answer/);
  assert.doesNotMatch(diff, /Background text|button Save/);
});

test("a concurrent state read supersedes a wait and a read failure is not a timeout", async () => {
  await session.js(`const shared = await cua.createBrowserTab("1", "${site.origin}/"); await shared.getAXState();
    const original = shared.readState.bind(shared), held = Promise.withResolvers();
    shared.readState = () => held.promise;
    const pending = shared.waitForChange({ timeoutMs: 10000 }).catch(error => error.message);
    shared.readState = original;
    await shared.getAXState({emit:false}); held.resolve(await original())`);
  assert.match(await session.js("nodeRepl.write(await pending)"), /state was read again/);
  await session.js("shared.readState = async () => { throw new Error('Access ended') }");
  await assert.rejects(session.js("await shared.waitForChange()"), /Access ended/);
});

test("focusing a control past the line limit does not stand in for a page change", async () => {
  await session.js(`const long = await cua.createBrowserTab("1", "${site.origin}/", {emit:false});
    await long.playwright.evaluate(() => {document.body.innerHTML = "<p>line</p>".repeat(3050) + "<button>Tail</button>"});
    await long.getAXState({emit:false}); await long.playwright.evaluate(() => document.querySelector("button").focus())`);
  await assert.rejects(session.js("await long.waitForChange({timeoutMs:1500})"), /No change observed/);
  const updated = await session.js(`await long.playwright.evaluate(() => document.querySelector('p').textContent = 'New status'); await long.waitForChange()`);
  assert.match(updated, /New status/);
  assert.match(updated, /button Tail/);
});

test("a failed silent screenshot cannot consume an unread accessibility change", async () => {
  await session.js(`const silent = await cua.createBrowserTab("1", "${site.origin}/"); await silent.getAXState();
    await silent.playwright.evaluate(() => document.querySelector('p').textContent = 'Saved');
    silent.captureScreenshot = async () => { throw new Error("Missing frame") }`);
  await assert.rejects(session.js("await silent.getAXStateAndScreenshot({emit:false})"), /Missing frame/);
  assert.match(await session.js("await silent.getAXState()"), /Saved/);
});

test("only read operations needed to fetch the tree can be retried after reconnect", async () => {
  const { isReadOnly } = await import("../browser/extension/shared.js");
  for (const method of ["Accessibility.getFullAXTree", "DOM.getDocument", "Page.getFrameTree"]) assert.ok(isReadOnly("cdp", { method }));
  for (const method of ["Accessibility.", "Accessibility.enable", "Page.printToPDF", "Runtime.evaluate"]) assert.equal(isReadOnly("cdp", { method }), false);
});

test("a change far into a long field counts, also past the part a reply shows", async () => {
  await session.js(`const draft = await cua.createBrowserTab("1", "${site.origin}/", { emit: false });
    const setDraft = (length, end) => draft.playwright.evaluate(([length, end]) => { document.querySelector("input").value = "a".repeat(length) + end; }, [length, end]);
    await setDraft(400, " first ending"); await draft.getAXState({ emit: false }); await setDraft(400, " second ending");`);
  assert.match(await session.js("await draft.getAXState();"), /~.*Address.* second ending/);
  await session.js(`await setDraft(7000, " first ending"); await draft.getAXState({ emit: false }); await setDraft(7000, " second ending");`);
  assert.match(await session.js("await draft.getAXState();"), /~.*Address/);
  assert.match(await session.js("await draft.getAXState();"), /no change/);
});
