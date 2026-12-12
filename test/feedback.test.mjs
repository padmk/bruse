import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startEnvironment, startSite } from "./harness.mjs";

let env, site, session;
before(async () => {
  site = await startSite({
    "/form": `<title>Account</title><p>Background text</p>
      <button onclick="document.querySelector('[role=alert]').remove(); document.querySelector('[role=status]').textContent='Saved'">Save</button>
      <div role="alert"><p>Enter a <b>valid email</b></p></div><div role="status">Pending</div>`,
    "/check": `<title>Just a moment...</title><h1>Verify you are human</h1>
      <label><input type="checkbox" onclick="window.clicked=true">I'm not a robot</label>`,
    "/denied": "<title>Odmowa dostępu</title><h1>Odmowa dostępu</h1>",
    "/pl": `<title>Portal</title><h1>Potwierdź, że jesteś człowiekiem.</h1>
      <label><input type="checkbox">Nie jestem robotem</label>`,
    "/long": `<title>Access denied</title><h1>Access denied</h1>${"<p>Documentation</p>".repeat(150)}`,
    "/stream": `<title>Chat</title><div role="status">${"<p>Message</p>".repeat(3100)}
      <button>Stop</button></div><button>Send</button>`,
    "/article": `<title>Documentation</title><h1>Verify you are human</h1><p>Access denied</p>
      <div hidden><label><input type="checkbox">I'm not a robot</label></div><iframe src="/check"></iframe>`,
  });
  env = await startEnvironment();
  session = await env.session();
});
after(async () => {
  await env?.close();
  await site?.close();
});

test("the compact view keeps form feedback and counts filtered elements separately from changes", async () => {
  const tree = await session.js(`const form = await cua.createBrowserTab("1", "${site.origin}/form", {interactiveOnly:true})`);
  assert.match(tree, /valid email/);
  assert.match(tree, /Pending/);
  assert.doesNotMatch(tree, /Background text/);
  assert.match(tree, /Filtered out 1 element\b/);
  const save = tree.match(/(\d+) button Save/);
  assert.ok(save);
  const diff = await session.js(`await form.click(${save[1]}); await form.getAXState({interactiveOnly:true})`);
  assert.match(diff, /Saved/);
  assert.match(diff, /Removed:/);
  assert.doesNotMatch(diff, /Pending|valid email/);
  const full = await session.js("await form.getAXState()");
  assert.match(full, /Background text/);
  assert.doesNotMatch(full, /Filtered out/);
  assert.ok(full.includes(save[0]));
});

test("verification hints survive compact diffs and clear when the page changes in place", async () => {
  const tree = await session.js(`const check = await cua.createBrowserTab("1", "${site.origin}/check", {interactiveOnly:true})`);
  assert.match(tree, /Possible human verification/);
  const diff = await session.js("await check.getAXState({interactiveOnly:true})");
  assert.match(diff, /Possible human verification/);
  assert.match(diff, /no change/);
  const cleared = await session.js(`await check.playwright.evaluate(() => {
    if (window.clicked) throw new Error("Unexpected click");
    document.body.innerHTML = "<button>Continue</button>";
  }); await check.getAXState({interactiveOnly:true})`);
  assert.doesNotMatch(cleared, /Possible human verification/);
  assert.match(cleared, /Continue/);
});

test("a long status cannot push nested or following controls out of the compact view", async () => {
  const tree = await session.js(`const stream = await cua.createBrowserTab("1", "${site.origin}/stream", {interactiveOnly:true})`);
  assert.match(tree, /status messages limited to 40 extra elements/);
  assert.match(tree, /button Stop/);
  assert.match(tree, /button Send/);
  assert.doesNotMatch(tree, /truncated/);
});

test("access denial is distinct from interactive verification, including in Polish", async () => {
  const tree = await session.js(`const denied = await cua.createBrowserTab("1", "${site.origin}/denied")`);
  assert.match(tree, /Possible access denial/);
  assert.doesNotMatch(tree, /Possible human verification/);
});

test("an article, hidden widget and embedded example do not flag the main page", async () => {
  const tree = await session.js(`const article = await cua.createBrowserTab("1", "${site.origin}/article")`);
  assert.match(tree, /checkbox .*not a robot/);
  assert.doesNotMatch(tree, /Possible (human verification|access denial)/);
});

test("a Polish checkbox corroborates a prompt even with a generic title, and navigation clears it", async () => {
  const tree = await session.js(`const portal = await cua.createBrowserTab("1", "${site.origin}/pl", {emit:false});
    await portal.getAXStateAndScreenshot({interactiveOnly:true})`);
  assert.match(tree, /Possible human verification/);
  const article = await session.js(`await portal.goto("${site.origin}/long"); await portal.getAXState()`);
  assert.match(article, /Documentation/);
  assert.doesNotMatch(article, /Possible (human verification|access denial)/);
});
