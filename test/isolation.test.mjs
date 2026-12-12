import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hubClient, lastJson, startEnvironment, startSite, until } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

// In the default access mode a window is the session's only when every tab in it is: agent tabs open in
// the user's windows, which the session must not change, move tabs into, switch tabs in or see.

let env, site;
before(async () => {
  env = await startEnvironment();
  site = await startSite({ "/page": "<title>Page</title>" });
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
const tabOf = (u) => until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(u)}))`), { message: `${u} in the tabs API` });

// A tab the user opens, in a window of its own when `newWindow`.
async function userTab(u, newWindow = false) {
  await env.browser.cdp.send("Target.createTarget", { url: u, newWindow });
  await waitPage(u, true);
  return tabOf(u);
}

// A session with `m` (management) and `own`, its tab in the user's window, bound in its REPL.
async function sessionWithTab(u) {
  const s = await env.session();
  await s.js(`const m = await (await cua.getBrowser()).capabilities.get('management'); const own = await cua.createBrowserTab('1', ${JSON.stringify(u)}, { emit: false });`);
  const ownTab = await tabOf(u);
  return { s, ownTab };
}

// The session's own window: a window made for the tab it opens with `u`. Returns { id, tabId }.
async function ownWindow(s, u) {
  await s.js(`await cua.createBrowserTab('1', ${JSON.stringify(u)}, { emit: false });`);
  const { id: tabId } = await tabOf(u);
  const { id } = await json(s, `await m.windows.create({ tabId: ${tabId} })`);
  return { id, tabId };
}

test("windows with a user tab cannot be changed or removed; the session's own window can", async () => {
  const user = await userTab(url("/page?update-user"));
  const { s, ownTab } = await sessionWithTab(url("/page?update-own"));
  assert.equal(ownTab.windowId, user.windowId, "agent tabs open in the user's window");
  await assert.rejects(s.js(`await m.windows.update(${user.windowId}, { width: 700 });`), /holds tabs that are not this session's/);
  await assert.rejects(s.js(`await m.windows.remove(${user.windowId});`), /holds tabs that are not this session's/);
  const own = await ownWindow(s, url("/page?update-window"));
  await s.js(`await m.windows.update(${own.id}, { width: 700 });`);
  await s.close();
});

test("tabs move within their window and into the session's windows only", async () => {
  const user = await userTab(url("/page?move-user"));
  const { s, ownTab } = await sessionWithTab(url("/page?move-own"));
  const own = await ownWindow(s, url("/page?move-window"));
  const inOwnWindow = own.tabId;
  await assert.rejects(s.js(`await m.tabs.move(${inOwnWindow}, { windowId: ${user.windowId}, index: -1 });`), /holds tabs that are not this session's/);
  await s.js(`await m.tabs.move(${ownTab.id}, { index: -1 });`);
  await s.js(`await m.tabs.move(${ownTab.id}, { windowId: ${user.windowId}, index: 0 });`);
  await s.js(`await m.tabs.move(${ownTab.id}, { windowId: ${own.id}, index: -1 });`);
  assert.equal((await tabOf(url("/page?move-own"))).windowId, own.id);
  await s.close();
});

test("own tabs cannot join a user group or a group in a user window", async () => {
  const user = await userTab(url("/page?group-user"));
  const userGroup = await env.inPopup(`chrome.tabs.group({ tabIds: [${user.id}] })`);
  const { s } = await sessionWithTab(url("/page?group-own"));
  const own = await ownWindow(s, url("/page?group-window"));
  const inOwnWindow = own.tabId;
  await assert.rejects(s.js(`await m.tabs.group({ tabIds: [${inOwnWindow}], groupId: ${userGroup} });`), /not shared it/);
  await assert.rejects(s.js(`await m.tabs.group({ tabIds: [${inOwnWindow}], createProperties: { windowId: ${user.windowId} } });`), /holds tabs that are not this session's/);
  await s.close();
});

test("a group cannot be moved into a user window", async () => {
  const user = await userTab(url("/page?groupmove-user"));
  const { s } = await sessionWithTab(url("/page?groupmove-own"));
  const own = await ownWindow(s, url("/page?groupmove-window"));
  const groupId = await json(s, `await m.tabs.group({ tabIds: [${own.tabId}], createProperties: { windowId: ${own.id} } })`);
  await assert.rejects(s.js(`await m.tabGroups.move(${groupId}, { windowId: ${user.windowId}, index: -1 });`), /holds tabs that are not this session's/);
  await s.js(`await m.tabGroups.move(${groupId}, { windowId: ${own.id}, index: 0 });`);
  await s.close();
});

test("a user tab that joins a group while the session moves the group stays in its window", async (t) => {
  const { s } = await sessionWithTab(url("/page?groupjoin-own"));
  t.after(() => s.close());
  const from = await ownWindow(s, url("/page?groupjoin-from"));
  const to = await ownWindow(s, url("/page?groupjoin-to"));
  const groupId = await json(s, `await m.tabs.group({ tabIds: [${from.tabId}], createProperties: { windowId: ${from.id} } })`);
  const user = await env.inPopup(`chrome.tabs.create({ windowId: ${from.id}, url: ${JSON.stringify(url("/page?groupjoin-user"))}, active: false })`);
  // Holds the move at a check of the session's access, after the call named the tabs it acts on.
  const hold = await env.holdCall("chrome.storage.local.get", `args[0] === "agentState" && stack.includes("requireAgentEffect")`);
  t.after(() => hold.release().catch(ignore("cleanup: a release the test made already fails")));
  const result = s.js(`await m.tabGroups.move(${groupId}, { windowId: ${to.id}, index: -1 });`).then(
    () => null,
    (error) => error,
  );
  await hold.held();
  await env.inPopup(`chrome.tabs.group({ tabIds: [${user.id}], groupId: ${groupId} })`);
  await hold.release();
  assert.match(String((await result)?.message), /not shared it/);
  assert.equal((await env.inPopup(`chrome.tabs.get(${user.id})`)).windowId, from.id, "the user's tab stays in its window");
});

test("an own tab the user moves out of a user window while the session moves it there stays out", async (t) => {
  await userTab(url("/page?enter-user"));
  const { s, ownTab } = await sessionWithTab(url("/page?enter-own"));
  t.after(() => s.close());
  const own = await ownWindow(s, url("/page?enter-window"));
  // Holds the move at a check of the session's access, after the call was prepared with the tab already in
  // the user's window.
  const hold = await env.holdCall("chrome.storage.local.get", `args[0] === "agentState" && stack.includes("requireAgentEffect")`);
  t.after(() => hold.release().catch(ignore("cleanup: a release the test made already fails")));
  const result = s.js(`await m.tabs.move(${ownTab.id}, { windowId: ${ownTab.windowId}, index: -1 });`).then(
    () => null,
    (error) => error,
  );
  await hold.held();
  await env.inPopup(`chrome.tabs.move(${ownTab.id}, { windowId: ${own.id}, index: -1 })`);
  await hold.release();
  assert.match(String((await result)?.message), /holds tabs that are not this session's/);
  assert.equal((await env.inPopup(`chrome.tabs.get(${ownTab.id})`)).windowId, own.id, "the tab stays in the session's window");
});

test("an own tab in a user window cannot become the active tab", async () => {
  await userTab(url("/page?active-user"));
  const { s, ownTab } = await sessionWithTab(url("/page?active-own"));
  await assert.rejects(s.js(`await m.tabs.update(${ownTab.id}, { active: true });`), /holds tabs that are not this session's/);
  await assert.rejects(s.js(`await m.tabs.update(${ownTab.id}, { highlighted: true });`), /holds tabs that are not this session's/);
  // Unhighlighting the active tab activates another highlighted tab of the window.
  await assert.rejects(s.js(`await m.tabs.update(${ownTab.id}, { highlighted: false });`), /holds tabs that are not this session's/);
  await s.js(`await m.tabs.update(${ownTab.id}, { muted: true });`);
  const own = await ownWindow(s, url("/page?active-window"));
  await s.js(`await m.tabs.update(${own.tabId}, { active: true });`);
  await s.close();
});

test("a shared tab does not make its window the session's", async () => {
  const shared = await userTab(url("/page?window-shared"), true);
  await env.share(shared.id);
  const { s } = await sessionWithTab(url("/page?window-shared-own"));
  const own = await ownWindow(s, url("/page?window-shared-window"));
  await assert.rejects(s.js(`await m.windows.update(${shared.windowId}, { width: 700 });`), /holds tabs that are not this session's/);
  await assert.rejects(s.js(`await m.windows.remove(${shared.windowId});`), /holds tabs that are not this session's/);
  await assert.rejects(s.js(`await m.tabs.move(${own.tabId}, { windowId: ${shared.windowId}, index: -1 });`), /holds tabs that are not this session's/);
  await assert.rejects(s.js(`await m.tabs.group({ tabIds: [${own.tabId}], createProperties: { windowId: ${shared.windowId} } });`), /holds tabs that are not this session's/);
  await assert.rejects(s.js(`await m.tabs.update(${shared.id}, { active: true });`), /holds tabs that are not this session's/);
  // A share leaves the tab's place in the tab strip to the user.
  const layout = /its place in the tab strip stays the user's/;
  await assert.rejects(s.js(`await m.tabs.update(${shared.id}, { pinned: true });`), /pinning and unpinning tabs is the user's/);
  await assert.rejects(s.js(`await m.tabs.move(${shared.id}, { index: 0 });`), layout);
  await assert.rejects(s.js(`await m.tabs.group({ tabIds: [${shared.id}] });`), layout);
  await assert.rejects(s.js(`await m.tabs.ungroup(${shared.id});`), layout);
  await assert.rejects(s.js(`await m.windows.create({ tabId: ${shared.id} });`), layout);
  // Nor may an agent end the tab, whichever way it asks; using it stays allowed.
  await s.js(`const bound = await cua.getTab(${JSON.stringify(String(shared.id))}, { emit: false });`);
  await assert.rejects(s.js(`await bound.close();`), layout);
  await assert.rejects(s.js(`await m.tabs.remove(${shared.id});`), layout);
  await assert.rejects(s.js(`await m.tabs.remove([${own.tabId}, ${shared.id}]);`), layout);
  await assert.rejects(s.js(`await m.tabs.discard(${shared.id});`), layout);
  await assert.rejects(s.js(`await bound.cdpSender()("Page.close");`), layout);
  await assert.rejects(s.js(`await bound.cdpSender()("Page.crash");`), layout);
  for (const method of ["Target.closeTarget", "Target.createTarget", "Target.detachFromTarget", "Target.setAutoAttach", "Target.disposeBrowserContext", "Browser.close", "Browser.crash"]) {
    await assert.rejects(s.js(`await bound.cdpSender()(${JSON.stringify(method)}, { targetId: ${JSON.stringify(String(shared.id))} });`), /does not let agents send/);
  }
  await s.js(`await bound.reload();`);
  await s.js(`await bound.goto(${JSON.stringify(url("/page?window-shared"))});`);
  await s.js(`await m.tabs.update(${own.tabId}, { muted: true });`);
  assert.ok((await json(s, "await m.windows.getAll()")).some((window) => window.id === shared.windowId), "the window stays visible");
  await s.js(`await m.windows.update(${own.id}, { width: 700 });`);
  await s.js(`await m.tabs.update(${own.tabId}, { active: true });`);
  assert.equal(await present(url("/page?window-shared")), true);
  // The session's own tabs still close, by any of these.
  await s.js(`await own.close();`);
  await waitPage(url("/page?window-shared-own"), false);
  await s.js(`await m.tabs.remove(${own.tabId});`);
  await waitPage(url("/page?window-shared-window"), false);
  await env.share(shared.id, false);
  await s.close();
});

test("windows without a tab of the session are hidden", async () => {
  const user = await userTab(url("/page?hidden-user"), true);
  const s = await env.session();
  await s.js(`const m = await (await cua.getBrowser()).capabilities.get('management');`);
  const windows = await json(s, "await m.windows.getAll({ populate: true })");
  assert.ok(!windows.some((window) => window.id === user.windowId), JSON.stringify(windows));
  await assert.rejects(s.js(`await m.windows.get(${user.windowId});`), /holds no tab of this session/);
  await env.share(user.id);
  assert.ok((await json(s, "await m.windows.getAll()")).some((window) => window.id === user.windowId));
  await env.share(user.id, false);
  await s.close();
});

test("a duplicate is the session's, of its own tab and of a shared tab", async () => {
  const shared = await userTab(url("/page?dup-shared"));
  await env.share(shared.id);
  const { s, ownTab } = await sessionWithTab(url("/page?dup-own"));
  const fromOwn = await json(s, `await m.tabs.duplicate(${ownTab.id})`);
  const fromShared = await json(s, `await m.tabs.duplicate(${shared.id})`);
  assert.equal(fromOwn.active, false, "a duplicate opens in the background");
  assert.equal(fromShared.active, false, "a duplicate opens in the background");
  const agent = await json(s, "await (await cua.getBrowser()).tabs.list()");
  for (const id of [fromOwn.id, fromShared.id]) assert.ok(agent.some((tab) => tab.id === String(id)), JSON.stringify(agent));
  const other = await env.session();
  const seen = await json(other, "await cua.listTabs({ emit: false })");
  assert.ok(!seen.some((tab) => tab.id === String(fromOwn.id) || tab.id === String(fromShared.id)), "another session does not see the duplicates");
  assert.ok(seen.some((tab) => tab.id === String(shared.id)), "the original stays shared");
  await s.close();
  await until(async () => (await env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.filter((tab) => [${fromOwn.id}, ${fromShared.id}].includes(tab.id)).length)`)) === 0, {
    message: "the duplicates to close with the session",
  });
  assert.equal(await present(url("/page?dup-shared")), true);
  assert.ok((await json(other, "await cua.listTabs({ emit: false })")).some((tab) => tab.id === String(shared.id)));
  await env.share(shared.id, false);
  await other.close();
});

test("tabs of a new window are the session's and close with it", async () => {
  const urls = [1, 2, 3].map((n) => url(`/page?window-tab=${n}`));
  const s = await env.session();
  await s.js(`const m = await (await cua.getBrowser()).capabilities.get('management');`);
  const window = await json(s, `await m.windows.create({ url: ${JSON.stringify(urls)} })`);
  assert.equal(window.tabs.length, 3, JSON.stringify(window));
  assert.equal(window.focused, false);
  const other = await env.session();
  const seen = await json(other, "await cua.listTabs({ emit: false })");
  assert.ok(!seen.some((tab) => urls.includes(tab.url)), "another session does not see them");
  await s.close();
  for (const u of urls) await waitPage(u, false);
  await other.close();
});

test("a tab moved into a new window keeps its owner, and a shared tab stays where it is", async () => {
  const shared = await userTab(url("/page?moved-shared"));
  await env.share(shared.id);
  const s = await env.session();
  await s.js(`const m = await (await cua.getBrowser()).capabilities.get('management');`);
  await assert.rejects(s.js(`await m.windows.create({ tabId: ${shared.id} });`), /its place in the tab strip stays the user's/);
  const { s: owner, ownTab } = await sessionWithTab(url("/page?moved-own"));
  const added = url("/page?moved-added");
  await owner.js(`await m.windows.create({ tabId: ${ownTab.id}, url: ${JSON.stringify(added)} });`);
  await waitPage(added, true);
  const other = await env.session();
  assert.ok(!(await json(other, "await cua.listTabs({ emit: false })")).some((tab) => tab.url === added), "the new tab is not another session's");
  await assert.rejects(other.js(`await cua.getTab(${JSON.stringify(String(ownTab.id))});`), /not shared it/);
  await owner.close();
  await waitPage(url("/page?moved-own"), false);
  await waitPage(added, false);
  await s.close();
  assert.equal(await present(url("/page?moved-shared")), true, "the shared tab stays open");
  assert.ok((await json(other, "await cua.listTabs({ emit: false })")).some((tab) => tab.id === String(shared.id)), "and shared");
  await env.share(shared.id, false);
  await other.close();
});

test("a session that ends while its window is being created leaves no tab behind", async () => {
  const hub = await env.session();
  await hub.js("await cua.getState();");
  const client = await hubClient(env.port, env.stateDir);
  try {
    const urls = [1, 2].map((n) => url(`/page?window-race=${n}`));
    const created = client.call("browser.manage", { namespace: "windows", method: "create", args: [{ url: urls }] }).then(
      (window) => window,
      (error) => error,
    );
    await client.call("session.end");
    const result = await created;
    await until(async () => !(await pages()).some((u) => urls.includes(u)), { message: "no tab of the ended session" });
    if (result instanceof Error) assert.match(result.message, /ended while its tabs were being created/);
    else assert.ok(Number.isInteger(result.id), JSON.stringify(result));
  } finally {
    client.close();
    await hub.close();
  }
});

// Headless Chromium reports the newest window as the last focused one.
test("the selected tab is undefined in a user window and found once shared", async () => {
  const focused = await userTab(url("/page?selected"), true);
  const s = await env.session();
  await s.js(`await cua.getState({ emit: false });`);
  assert.equal(await json(s, "(await (await cua.getBrowser()).tabs.selected())?.id ?? null"), null);
  await env.share(focused.id);
  assert.equal(await json(s, "(await (await cua.getBrowser()).tabs.selected())?.id ?? null"), String(focused.id));
  await env.share(focused.id, false);
  await s.close();
});

test("a share stopped while a duplicate of the tab is prepared opens no duplicate", async (t) => {
  const u = url("/page?duplicate-of-share");
  const user = await userTab(u);
  await env.share(user.id);
  const { s } = await sessionWithTab(url("/page?duplicate-own"));
  t.after(() => s.close());
  // Holds the duplicate's lookup of the active tab, after the call's access was checked.
  const hold = await env.holdCall("chrome.tabs.query", `stack.includes("tabs.duplicate")`);
  t.after(() => hold.release().catch(ignore("cleanup: a release the test made already fails")));
  const result = s.js(`await m.tabs.duplicate(${user.id});`).then(
    () => null,
    (error) => error,
  );
  await hold.held();
  await env.share(user.id, false);
  await hold.release();
  assert.match(String((await result)?.message), /has not shared it/);
  assert.equal((await pages()).filter((page) => page === u).length, 1, "no duplicate of the tab opened");
});

// A peer MCP server names its session in a hello; one that does not acts for no session. Tabs that a
// session marked without owning them (such as a shared tab) are recorded with no owner, so its end would
// close them.
test("a hub client that names no session is refused", async () => {
  // A session's first call starts the hub, which the clients join.
  await (await env.session()).js("await cua.getState();");
  const u = url("/page?sessionless-client");
  const shared = await userTab(u);
  await env.share(shared.id);
  const marker = await hubClient(env.port, env.stateDir);
  const client = await hubClient(env.port, env.stateDir, { hello: false });
  try {
    await marker.call("tabs.mark", { tabId: shared.id, mark: "deliverable" });
    await marker.call("tabs.mark", { tabId: shared.id, mark: null });
    await assert.rejects(client.call("session.end", {}), /names no agent session/);
    await assert.rejects(client.call("tabs.list"), /names no agent session/);
    assert.ok(await present(u), "the shared tab stays open");
    assert.ok((await client.call("browser.info")).version, "a request without a session still runs");
  } finally {
    marker.close();
    client.close();
  }
});

test("a hub client that names a session by anything but its UUID acts for none", async () => {
  await (await env.session()).js("await cua.getState();");
  for (const sessionId of ["", "older", "../x", "00000000-0000-0000-0000-00000000000"]) {
    const client = await hubClient(env.port, env.stateDir, { sessionId });
    try {
      await assert.rejects(client.call("tabs.create", { url: url("/page?malformed") }), /names no agent session/, JSON.stringify(sessionId));
    } finally {
      client.close();
    }
  }
});

test("a user tab moved into a new window while it opens does not become the session's", async (t) => {
  const user = await userTab(url("/page?moved-in-user"));
  t.after(() => env.inPopup(`chrome.tabs.remove(${user.id})`));
  const s = await env.session();
  t.after(() => s.close());
  await s.js(`const m = await (await cua.getBrowser()).capabilities.get('management');`);
  const opened = url("/page?moved-in-own");
  // Holds the browser's answer to the window's creation, while the user moves a tab into the new window.
  const hold = await env.holdCall("chrome.windows.create", "true", { answered: true });
  t.after(() => hold.release().catch(ignore("cleanup: a release the test made already fails")));
  const created = json(s, `await m.windows.create({ url: ${JSON.stringify(opened)} })`);
  await hold.held();
  const { windowId } = await tabOf(opened);
  await env.inPopup(`chrome.tabs.move(${user.id}, { windowId: ${windowId}, index: -1 })`);
  await hold.release();
  await created;
  assert.equal(await env.inPopup(`import("./agent-state.js").then((state) => state.tabOwner(${user.id}))`), null, "the user's tab has no owner");
  const owner = await env.inPopup(`chrome.tabs.query({}).then((tabs) => import("./agent-state.js").then((state) => state.tabOwner(tabs.find((tab) => tab.url === ${JSON.stringify(opened)}).id)))`);
  assert.equal(typeof owner, "string", "the window's own tab is the session's");
});
