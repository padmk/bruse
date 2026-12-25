import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { hubClient, lastJson, startEnvironment, startSite, until } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

let env, site;
const slowResponses = [];
before(async () => {
  env = await startEnvironment();
  site = await startSite({
    "/": '<title>Opener</title><a href="/link" target="_blank">Open link</a><button onclick="window.open(\'/popup\')">Open popup</button>',
    "/link": "<title>Link child</title>",
    "/popup": "<title>Popup child</title>",
    "/page": "<title>Page</title>",
    "/draft": '<title>Draft</title><textarea></textarea><script>addEventListener("beforeunload", (event) => event.preventDefault())</script>',
    "/late-opener": '<title>Late opener</title><button onclick="setTimeout(() => window.open(\'/popup?late\'), 2000)">Open later</button>',
    "/slow-opener": '<title>Slow opener</title><a href="/slow" target="_blank">Open slow</a>',
    // Answers only when the test lets it, so the tab opened to it stays on its first navigation.
    "/slow": (req, res) => slowResponses.push(() => res.writeHead(200, { "content-type": "text/html" }).end("<title>Slow</title>")),
  });
});
after(async () => {
  await env?.close();
  await site?.close();
});
const url = (path) => site.origin + path;
const pages = async () => (await env.browser.pages()).map((p) => p.url);
const present = async (u) => (await pages()).includes(u);
const waitPage = (u, exists) => until(async () => (await present(u)) === exists, { timeoutMs: 30000, message: `${u} ${exists ? "open" : "closed"}` });
const json = async (s, code) => lastJson(await s.js(`nodeRepl.write(JSON.stringify(${code}));`));

test("session closes its agent tabs and retains marked tabs", async () => {
  const s = await env.session();
  const a = url("/page?a"),
    b = url("/page?b"),
    c = url("/page?c");
  await s.js(
    `const a = await cua.createBrowserTab('1', ${JSON.stringify(a)}); const b = await cua.createBrowserTab('1', ${JSON.stringify(b)}); const c = await cua.createBrowserTab('1', ${JSON.stringify(c)}); await b.markDeliverable(); await c.markHandoff();`,
  );
  for (const u of [a, b, c]) await waitPage(u, true);
  await s.close();
  await waitPage(a, false);
  assert.equal(await present(b), true);
  assert.equal(await present(c), true);
});

// The user's own handling of a tab, which the test does through the extension's popup page.
const tabOf = (u) => until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(u)}))`), { message: `${u} in the tabs API` });

test("a tab the user took out of the group or has in front stays open with its text when the session ends", async () => {
  const s = await env.session();
  const [ungrouped, viewed, regrouped, left] = ["ungrouped", "viewed", "regrouped", "left"].map((name) => url(`/draft?${name}`));
  await s.js(`const tabs = []; for (const u of ${JSON.stringify([ungrouped, viewed, regrouped, left])}) { const tab = await cua.createBrowserTab("1", u, { emit: false }); await tab.playwright.locator("textarea").fill("kept"); tabs.push(tab); }`);
  const ids = {};
  for (const u of [ungrouped, viewed, regrouped, left]) {
    const tab = await tabOf(u);
    ids[u] = tab.id;
    assert.notEqual(tab.groupId, -1, `${u} starts in the agent group`);
  }
  await env.inPopup(`chrome.tabs.ungroup(${ids[ungrouped]})`);
  await env.inPopup(`chrome.tabs.group({ tabIds: [${ids[regrouped]}] })`);
  await env.inPopup(`chrome.tabs.update(${ids[viewed]}, { active: true }).then(() => new Promise((resolve) => setTimeout(resolve, 200)))`);
  // The popup page the test opened took the front; the user goes back to the tab.
  const { targetInfos } = await env.browser.cdp.send("Target.getTargets");
  await env.browser.cdp.send("Target.activateTarget", { targetId: targetInfos.find((info) => info.url === viewed).targetId });
  await s.close();
  await waitPage(left, false);
  for (const u of [ungrouped, viewed, regrouped]) assert.equal(await present(u), true, `${u} stays open`);
  const worker = await env.worker();
  try {
    assert.deepEqual(Object.keys(await worker.evaluate(`chrome.storage.local.get("agentState").then(({ agentState }) => agentState.tabs)`)).filter((id) => Object.values(ids).includes(Number(id))), [], "the kept tabs are no session's");
    const [{ result }] = await worker.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${ids[viewed]} }, func: () => document.querySelector("textarea").value })`);
    assert.equal(result, "kept");
    await worker.evaluate(`chrome.tabs.remove(${JSON.stringify([ids[ungrouped], ids[viewed], ids[regrouped]])}).catch(() => {})`);
  } finally {
    await worker.close();
  }
});

test("a tab the agent itself moved out of the group still closes with its session", async () => {
  const s = await env.session();
  const u = url("/page?agent-ungrouped");
  await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(u)}, { emit: false }); const m = await (await cua.getBrowser()).capabilities.get("management"); await m.tabs.ungroup(Number(tab.id));`);
  assert.equal((await tabOf(u)).groupId, -1);
  await s.close();
  await waitPage(u, false);
});

test("a tab the user moved stays open even if the agent moves it afterwards", async () => {
  const s = await env.session();
  const u = url("/page?taken-then-moved");
  await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(u)}, { emit: false }); const m = await (await cua.getBrowser()).capabilities.get("management");`);
  const { id } = await tabOf(u);
  await env.inPopup(`chrome.tabs.ungroup(${id})`);
  await s.js("await m.tabs.move(Number(tab.id), { index: 0 });");
  await s.close();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(await present(u), true);
  await env.inPopup(`chrome.tabs.remove(${id})`);
});

test("a mark made while the page's new tab is being recorded is kept", async () => {
  const s = await env.session();
  const u = url("/?marked");
  await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(u)}, { emit: false });`);
  const { id } = await tabOf(u);
  const hold = await env.holdCall("chrome.storage.local.set", "JSON.stringify(args).includes('\"mark\":null')");
  let marking;
  try {
    marking = s.js(`await tab.playwright.getByText("Open popup").click(); await tab.markDeliverable();`);
    await hold.held();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await hold.release();
  }
  await marking;
  await waitPage(url("/popup"), true);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await s.close();
  await waitPage(url("/popup"), false);
  assert.equal(await present(u), true);
  await env.inPopup(`chrome.tabs.remove(${id})`);
});

test("a tab the agent opens from its page stays the agent's while the user watches", async () => {
  const s = await env.session();
  const u = url("/?watched");
  await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(u)}, { emit: false });`);
  const { targetInfos } = await env.browser.cdp.send("Target.getTargets");
  await env.browser.cdp.send("Target.activateTarget", { targetId: targetInfos.find((info) => info.url === u).targetId });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(await s.js(`await tab.getByText("Open link").click();`), /opened a new tab \d+ [^\n]*bind it/);
  // The tab in front stays the user's when the session ends; the one the agent opened closes.
  await s.close();
  await waitPage(url("/link"), false);
  const { id } = await tabOf(u);
  await env.inPopup(`chrome.tabs.remove(${id})`);
});

for (const movesOn of [false, true]) test(`a tab the user opens from the agent's page they turned to stays theirs, right after an agent's key too${movesOn ? ", when they go on to a third tab" : ""}`, async () => {
  const s = await env.session();
  const u = url("/?turned-to");
  await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(u)}, { emit: false });`);
  const { id } = await tabOf(u);
  const { cdp } = env.browser;
  const { targetInfos } = await cdp.send("Target.getTargets");
  const { targetId } = targetInfos.find((info) => info.url === u);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const worker = await env.worker();
  const third = url("/page?third");
  try {
    const { result } = await cdp.send("Runtime.evaluate", { expression: "(() => { const r = document.querySelector('a').getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 }; })()", returnByValue: true }, sessionId);
    await s.js(`await tab.pressKey(null, "a");`);
    await cdp.send("Target.activateTarget", { targetId });
    // Holds the extension's look at the tabs until the user has gone on.
    if (movesOn) await worker.evaluate("globalThis.get = chrome.tabs.get; chrome.tabs.get = async (id) => { await new Promise((resolve) => setTimeout(resolve, 700)); return globalThis.get.call(chrome.tabs, id); }; 0");
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...result.value, button: "left", clickCount: 1 }, sessionId);
    const opened = await tabOf(url("/link"));
    if (movesOn) await env.inPopup(`chrome.tabs.create({ url: ${JSON.stringify(third)} })`);
    await new Promise((resolve) => setTimeout(resolve, movesOn ? 2_000 : 1_000));
    assert.ok(!(await json(s, "await cua.listTabs({emit:false})")).some((tab) => tab.id === String(opened.id)), "the user's tab became the agent's");
  } finally {
    if (movesOn) await worker.evaluate("chrome.tabs.get = globalThis.get; 0");
    await worker.close();
    for (const u of [url("/link"), third]) await env.inPopup(`chrome.tabs.query({}).then((tabs) => chrome.tabs.remove(tabs.filter((tab) => tab.url === ${JSON.stringify(u)}).map((tab) => tab.id)))`);
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(ignore("cleanup"));
    await s.close();
    await env.inPopup(`chrome.tabs.remove(${id})`).catch(ignore("the tab may have closed with its session"));
  }
});

test("a tab opens for the agent when the browser refuses to group it, and is grouped later", async () => {
  const s = await env.session();
  await s.js("await cua.getState();");
  const worker = await env.worker();
  const u = url("/page?no-group");
  try {
    await worker.evaluate(`globalThis.group = chrome.tabs.group; chrome.tabs.group = async () => { throw new Error("Tabs cannot be edited right now (user may be dragging a tab)."); }; 0`);
    assert.match(await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(u)}); nodeRepl.write(await tab.title());`), /Page/);
    await worker.evaluate("chrome.tabs.group = globalThis.group; 0");
    await until(async () => (await tabOf(u)).groupId !== -1, { message: "the tab to be grouped later" });
  } finally {
    await worker.close();
  }
  await s.close();
  await waitPage(u, false);
});

test("a click for a new tab and an opening 2 s after a click give tabs the agent sees", async () => {
  const s = await env.session();
  await s.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(url("/"))}, { emit: false }); const later = await cua.createBrowserTab("1", ${JSON.stringify(url("/late-opener"))}, { emit: false });`);
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  let notices = await s.js(`await tab.playwright.locator("a").click({ modifiers: [${JSON.stringify(modifier)}] });`);
  // The page does not report such an opening, so the click's call may end before the new tab is judged; a later call tells of it.
  await until(async () => notices.includes("/link") || void (notices += await s.js("await cua.listTabs({ emit: false });")), { timeoutMs: 5000, message: "the notice of the new tab" });
  assert.match(notices, new RegExp(`opened a new tab \\d+ \\(${url("/link")}\\); bind it`), notices);
  const opened = await s.js(`await later.playwright.getByText("Open later").click(); for (let i = 0; i < 50 && !(await cua.listTabs({ emit: false })).some((tab) => tab.url.endsWith("/popup?late")); i++) await new Promise((resolve) => setTimeout(resolve, 100));`);
  assert.match(opened, /opened a new tab \d+ \([^)]*\/popup\?late\); bind it/, opened);
  const tabs = await json(s, "await cua.listTabs({emit:false})");
  for (const path of ["/link", "/popup?late"]) assert.ok(tabs.some((t) => t.url === url(path)), JSON.stringify(tabs));
  await s.close();
  for (const path of ["/link", "/popup?late"]) await waitPage(url(path), false);
});

test("a user tab stays hidden until shared, and binding a shared tab does not transfer ownership", async () => {
  const u = url("/page?user");
  await env.browser.cdp.send("Target.createTarget", { url: u });
  await waitPage(u, true);
  const userTabId = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(u)})?.id ?? null)`), { message: `${u} in the tabs API` });
  const s = await env.session();
  assert.ok(!(await json(s, "await cua.listTabs({emit:false})")).some((t) => t.url === u), "an unshared tab is not listed");
  assert.match(await s.js("await cua.getState();"), /not shared with agents/);
  await assert.rejects(s.js(`await cua.getTab(${JSON.stringify(String(userTabId))});`), /not shared it/);
  await env.share(userTabId);
  const tabs = await json(s, "await cua.listTabs({emit:false})");
  assert.ok(tabs.some((t) => t.url === u), "a shared tab is listed");
  await s.js(`const user = await cua.getTab(${JSON.stringify(String(userTabId))});`);
  await env.share(userTabId, false);
  await assert.rejects(s.js("await user.getAXState();"), /not shared it/);
  await s.close();
  assert.equal(await present(u), true);
});

test("shares stopped at the same time, also by a closing tab, all end", async () => {
  const urls = [1, 2, 3].map((n) => url(`/page?share=${n}`));
  for (const u of urls) await env.browser.cdp.send("Target.createTarget", { url: u });
  for (const u of urls) await waitPage(u, true);
  const ids = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => { const ids = ${JSON.stringify(urls)}.map((u) => tabs.find((tab) => tab.url === u)?.id); return ids.every((id) => id !== undefined) ? ids : null; })`), { message: "the shared pages in the tabs API" });
  for (const id of ids) await env.share(id);
  const shared = () => env.inPopup(`chrome.storage.session.get("sharedTabs").then(({ sharedTabs }) => sharedTabs ?? [])`);
  assert.deepEqual((await shared()).toSorted(), ids.toSorted());
  // Two Stop clicks in the popup, while the third tab closes and the service worker ends its share.
  await env.inPopup(`import("./access.js").then((access) => Promise.all([access.setShared(${ids[0]}, false), access.setShared(${ids[1]}, false), chrome.tabs.remove(${ids[2]})]))`);
  await waitPage(urls[2], false);
  await until(async () => (await shared()).length === 0, { timeoutMs: 5000, message: "every share to end" });
  const s = await env.session();
  for (const id of ids.slice(0, 2)) await assert.rejects(s.js(`await cua.getTab(${JSON.stringify(String(id))});`), /not shared it/);
  await s.close();
});

test("input-created link and popup tabs are reported and closed", async () => {
  const s = await env.session();
  await s.js(`const tab = await cua.createBrowserTab('1', ${JSON.stringify(url("/"))});`);
  for (const [name, path] of [
    ["Open link", "/link"],
    ["Open popup", "/popup"],
  ]) {
    const output = await s.js(`await tab.playwright.getByText(${JSON.stringify(name)}).click();`);
    await waitPage(url(path), true);
    assert.match(output, /new tab/i);
    const match = output.match(/opened a new tab (\d+) \(([^)]+)\)/i);
    assert.ok(match, output);
    assert.equal(match[2], url(path));
    const tabs = await json(s, "await cua.listTabs({emit:false})");
    assert.ok(tabs.some((t) => String(t.id) === match[1] && t.url === url(path)), JSON.stringify(tabs));
  }
  await s.close();
  for (const path of ["/", "/link", "/popup"]) await waitPage(url(path), false);
});

// A press the extension skipped, because a dialog was open, does not make the next opening the agent's.
test("a tab the user opens right after an agent press that never went out is not the agent's", async () => {
  // A session's first call starts the hub, which the client joins.
  const s = await env.session();
  await s.js("await cua.getState();");
  const client = await hubClient(env.port, env.stateDir);
  const { cdp } = env.browser;
  let sessionId;
  try {
    const { id: tabId } = await client.call("tabs.create", { url: url("/?skipped-press") });
    const evaluate = async (expression) => (await client.call("cdp", { tabId, method: "Runtime.evaluate", params: { expression, returnByValue: true } })).result.value;
    const { x, y } = await evaluate("(() => { const r = document.querySelector('a').getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 }; })()");
    const { targetInfos } = await cdp.send("Target.getTargets");
    const target = targetInfos.find((info) => info.url === url("/?skipped-press"));
    ({ sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true }));
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.evaluate", { expression: "setTimeout(() => alert('wait'), 0)" }, sessionId);
    await until(async () => (await client.call("page.state", { tabId })).dialog, { message: "the extension to see the dialog" });
    await client.call("cdp", { tabId, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x, y, button: "left", clickCount: 1 } });
    // The user closes the dialog and clicks the link.
    await cdp.send("Page.handleJavaScriptDialog", { accept: true }, sessionId);
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
    await waitPage(url("/link"), true);
    const opened = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url("/link"))})?.id ?? null)`), { message: "the user's new tab" });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.ok(!Object.keys(await client.call("tabs.agent")).includes(String(opened)), "the user's tab became the agent's");
  } finally {
    if (sessionId) await cdp.send("Target.detachFromTarget", { sessionId }).catch(ignore("cleanup"));
    client.close();
    await s.close();
  }
});

test("a tab a page just opened is listed and found by the address it is opening", async () => {
  const s = await env.session();
  try {
    await s.js(`const tab = await cua.createBrowserTab('1', ${JSON.stringify(url("/slow-opener"))});`);
    const output = await s.js(`await tab.playwright.getByText("Open slow").click();`);
    const id = output.match(/opened a new tab (\d+)/i)?.[1];
    assert.ok(id, output);
    await until(() => slowResponses.length > 0, { message: "the new tab to request its page" });
    const tabs = await json(s, "await cua.listTabs({emit:false})");
    assert.equal(tabs.find((t) => t.id === id)?.url, url("/slow"), JSON.stringify(tabs));
    assert.match(await s.js(`nodeRepl.write((await cua.getTab({ url: ${JSON.stringify(url("/slow"))} })).id);`), new RegExp(`\\b${id}\\b`));
  } finally {
    for (const respond of slowResponses.splice(0)) respond();
    await s.close();
  }
});

test("waiting for the tab of an opening ends in time for the call's reply", async () => {
  const s = await env.session();
  await s.js(`const tab = await cua.createBrowserTab('1', ${JSON.stringify(url("/"))});`);
  // The extension saves the new tab's owner before it reports the tab; held, the report does not come.
  const hold = await env.holdCall("chrome.storage.local.set", "JSON.stringify(args).includes('\"mark\":null')");
  try {
    const reply = await s.request("tools/call", { name: "js", arguments: { code: `await tab.playwright.getByText("Open popup").click(); nodeRepl.write("clicked");`, timeout_ms: 1_500 } });
    const text = (reply.result?.content ?? []).map((item) => item.text ?? "").join("\n");
    assert.equal(reply.result?.isError, false, text);
    assert.match(text, /clicked/);
    await hold.held();
  } finally {
    await hold.release();
    await s.close();
  }
});

test("concurrent sessions retain independent ownership", async () => {
  const a = await env.session(),
    b = await env.session();
  const ua = url("/page?session=a"),
    ub = url("/page?session=b");
  await a.js(`const tab = await cua.createBrowserTab('1', ${JSON.stringify(ua)});`);
  await b.js(`const tab = await cua.createBrowserTab('1', ${JSON.stringify(ub)});`);
  await a.close();
  await waitPage(ua, false);
  assert.equal(await present(ub), true);
  assert.equal(await json(b, "await tab.title()"), "Page");
  await b.close();
  await waitPage(ub, false);
});

test("a session that ends while its tab is being created leaves no tab behind", async () => {
  const hub = await env.session();
  await hub.js("await cua.getState();");
  const client = await hubClient(env.port, env.stateDir);
  try {
    const sessionId = randomUUID();
    const u = url("/page?race");
    const created = client.call("tabs.create", { url: u, sessionId }).then(
      (tab) => tab,
      (error) => error,
    );
    await client.call("session.end", { sessionId });
    const result = await created;
    const tabs = await client.call("tabs.list");
    assert.ok(!tabs.some((t) => t.url === u || t.pendingUrl === u), JSON.stringify(tabs));
    await waitPage(u, false);
    // Either creation wins and session cleanup closes it, or the ended session rejects creation.
    if (result instanceof Error) assert.match(result.message, /ended while its tab was being created|No tab with id/);
    else assert.ok(Number.isInteger(result.id), JSON.stringify(result));
  } finally {
    client.close();
    await hub.close();
  }
});

test("a session end that cannot close a tab says so, and the tab stays the session's for its next end", async (t) => {
  const hub = await env.session();
  await hub.js("await cua.getState();");
  const client = await hubClient(env.port, env.stateDir);
  t.after(async () => {
    client.close();
    await hub.close();
  });
  const u = url("/page?refuses-to-close");
  const tab = await client.call("tabs.create", { url: u });
  // The browser refuses to remove the tab, as it does while the user drags a tab.
  const worker = await env.worker();
  t.after(() => worker.close());
  await worker.evaluate(`(() => {
    const remove = chrome.tabs.remove;
    globalThis.restoreTabsRemove = () => (chrome.tabs.remove = remove);
    chrome.tabs.remove = (...args) => (args[0] === ${tab.id} ? Promise.reject(new Error("Tabs cannot be edited right now")) : remove.apply(chrome.tabs, args));
  })()`);
  t.after(() => worker.evaluate("restoreTabsRemove()").catch(ignore("cleanup: the worker may have restarted, which restores the API anyway")));
  await assert.rejects(client.call("session.end"), new RegExp(`Closed 0 of the session's 1 tabs; tab ${tab.id} stayed open \\(Tabs cannot be edited right now\\)`));
  assert.equal(await present(u), true);
  assert.deepEqual(Object.keys(await client.call("tabs.agent")), [String(tab.id)], "the tab is still the session's");
  await worker.evaluate("restoreTabsRemove()");
  assert.deepEqual(await client.call("session.end"), { closed: 1 });
  await waitPage(u, false);
});

test("agent tabs open in the background", async (t) => {
  // The user's active tabs are visible to agents in "all tabs" mode only.
  await env.setAccessMode("all-tabs");
  t.after(() => env.setAccessMode("agent-tabs"));
  const s = await env.session();
  const before = await json(s, 'await (await (await cua.getBrowser()).capabilities.get("management")).tabs.query({active:true})');
  await s.js(`await cua.createBrowserTab('1', ${JSON.stringify(url("/page?background"))});`);
  const after = await json(s, 'await (await (await cua.getBrowser()).capabilities.get("management")).tabs.query({active:true})');
  assert.ok(before.some((t) => t.active));
  assert.deepEqual(
    after.filter((t) => t.active).map((t) => t.id),
    before.filter((t) => t.active).map((t) => t.id),
  );
  await s.close();
});

// Headless Chromium cannot move focus between windows, but it reports the newest window as the last
// focused one, while the first window still has an active tab of its own.
test("selected tab is the active tab of the last focused window", async (t) => {
  await env.setAccessMode("all-tabs");
  t.after(() => env.setAccessMode("agent-tabs"));
  const s = await env.session();
  const u1 = url("/page?window=1"),
    u2 = url("/page?window=2");
  await env.browser.cdp.send("Target.createTarget", { url: u1, newWindow: true });
  await env.browser.cdp.send("Target.createTarget", { url: u2, newWindow: true });
  await waitPage(u1, true);
  await waitPage(u2, true);
  const state = await json(
    s,
    `await (async () => {
    const management = await (await cua.getBrowser()).capabilities.get('management');
    const focused = await management.windows.getLastFocused({windowTypes:['normal']});
    const active = (await management.tabs.query({active:true})).map(tab => ({id:String(tab.id), windowId:tab.windowId}));
    const selected = await (await cua.getBrowser()).tabs.selected();
    return {focused:focused.id, active, selected:selected?.id};
  })()`,
  );
  if (state.active[0]?.windowId === state.focused) return t.skip("the first window listed is the focused one, so this browser cannot tell the cases apart");
  assert.ok(state.active.length >= 2, JSON.stringify(state));
  assert.equal(state.selected, state.active.find((tab) => tab.windowId === state.focused)?.id, JSON.stringify(state));
  await s.close();
});

// A peer server whose connection to the hub drops links up again with the same session; only its
// session.end, not the closed connection, ends the session.
test("a client that reconnects with its session keeps its tabs and opens more", async () => {
  const hub = await env.session();
  await hub.js("await cua.getState();");
  const sessionId = randomUUID();
  const first = await hubClient(env.port, env.stateDir, { sessionId });
  const kept = url("/page?reconnect-kept");
  await first.call("tabs.create", { url: kept });
  await waitPage(kept, true);
  first.close();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const again = await hubClient(env.port, env.stateDir, { sessionId });
  try {
    assert.equal(await present(kept), true, "the tab stays open across the reconnect");
    const added = url("/page?reconnect-added");
    await again.call("tabs.create", { url: added });
    await waitPage(added, true);
    await again.call("session.end");
    await waitPage(kept, false);
    await waitPage(added, false);
  } finally {
    again.close();
    await hub.close();
  }
});

test("closing a window removes its agent group entry from agentState.windowGroups", async () => {
  const s = await env.session();
  try {
    await s.js(`const m = await (await cua.getBrowser()).capabilities.get("management"); const win = await m.windows.create({ url: ${JSON.stringify(url("/page?win-group"))} });`);
    const winId = await json(s, "win.id");
    await until(
      () => env.inPopup(`chrome.storage.local.get("agentState").then(({ agentState }) => (${winId} in (agentState?.windowGroups ?? {})))`),
      { message: "the new window's agent group to be recorded" },
    );
    await s.js(`await m.windows.remove(${winId});`);
    await until(
      () => env.inPopup(`chrome.storage.local.get("agentState").then(({ agentState }) => !(${winId} in (agentState?.windowGroups ?? {})))`),
      { message: "the closed window's agent group entry to be cleaned up" },
    );
  } finally {
    await s.close();
  }
});
