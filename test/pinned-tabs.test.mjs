import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startEnvironment, until } from "./harness.mjs";

// A tab the user pinned stays open: every way an agent closes a tab (tab.close, management tabs.remove and
// windows.remove, raw Page.close, unpinning first, the session's end) leaves it open.

let env, site;
before(async () => {
  env = await startEnvironment();
  site = await env.site({ "/page": "<title>Page</title>" });
});
after(async () => {
  await env?.close();
});
const url = (path) => site.origin + path;
const present = async (u) => (await env.browser.pages()).some((p) => p.url === u);
const waitPage = (u, exists) => until(async () => (await present(u)) === exists, { timeoutMs: 30000, message: `${u} ${exists ? "open" : "closed"}` });
// The user pins the tab, as with the tab strip's "Pin" command.
const pin = (tabId) => env.inPopup(`chrome.tabs.update(${tabId}, { pinned: true }).then(() => null)`);
const PIN_CHANGE = /Refused: pinning and unpinning tabs is the user's/;
const PINNED = /Refused: tab \d+ is pinned by the user/;

test("no route closes or unpins a tab the user pinned; unpinned tabs still close", async () => {
  const s = await env.session();
  const pinnedUrl = url("/page?pinned");
  const plainUrl = url("/page?plain");
  await s.js(
    `const m = await (await cua.getBrowser()).capabilities.get('management'); const p = await cua.createBrowserTab('1', ${JSON.stringify(pinnedUrl)}, { emit: false }); const plain = await cua.createBrowserTab('1', ${JSON.stringify(plainUrl)}, { emit: false });`,
  );
  const { id } = await env.tabOf(pinnedUrl);
  await pin(id);
  await assert.rejects(s.js(`await p.close();`), PINNED);
  await assert.rejects(s.js(`await m.tabs.remove(${id});`), PINNED);
  await assert.rejects(s.js(`await m.tabs.remove([${id}]);`), PINNED);
  await assert.rejects(s.js(`await p.cdpSender()("Page.close");`), PINNED);
  await assert.rejects(s.js(`await p.cdpSender()("Page.crash");`), PINNED);
  await assert.rejects(s.js(`await m.tabs.update(${id}, { pinned: false });`), PIN_CHANGE);
  assert.equal((await env.tabOf(pinnedUrl)).pinned, true);
  await s.js(`await plain.close();`);
  await waitPage(plainUrl, false);
  // The session's end keeps the pinned tab, like a marked one.
  await s.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await present(pinnedUrl), true);
});

test("a window holding a pinned tab is refused whole; one without closes", async () => {
  const s = await env.session();
  const pinnedUrl = url("/page?window-pinned");
  const otherUrl = url("/page?window-other");
  await s.js(
    `const m = await (await cua.getBrowser()).capabilities.get('management'); const w = await m.windows.create({ url: ${JSON.stringify(pinnedUrl)} }); const other = await cua.createBrowserTab('1', ${JSON.stringify(otherUrl)}, { emit: false });`,
  );
  const pinnedTab = await env.tabOf(pinnedUrl);
  const otherTab = await env.tabOf(otherUrl);
  await s.js(`await m.tabs.move(${otherTab.id}, { windowId: ${pinnedTab.windowId}, index: -1 });`);
  await pin(pinnedTab.id);
  await assert.rejects(s.js(`await m.windows.remove(${pinnedTab.windowId});`), /Refused: window \d+ holds tab \d+ pinned by the user/);
  assert.equal(await present(pinnedUrl), true);
  assert.equal(await present(otherUrl), true, "no tab of a refused window closes");
  const freeUrl = url("/page?window-free");
  await s.js(`await m.windows.create({ url: ${JSON.stringify(freeUrl)} });`);
  const free = await env.tabOf(freeUrl);
  await s.js(`await m.windows.remove(${free.windowId});`);
  await waitPage(freeUrl, false);
  await s.close();
});

test("in all-tabs mode the user's own pinned tab stays open and pinned", async () => {
  const userUrl = url("/page?user-pinned");
  const { id } = await env.userTab(userUrl);
  await pin(id);
  await env.setAccessMode("all-tabs");
  try {
    const s = await env.session();
    await s.js(`const m = await (await cua.getBrowser()).capabilities.get('management');`);
    await assert.rejects(s.js(`await m.tabs.remove(${id});`), PINNED);
    await assert.rejects(s.js(`await m.tabs.update(${id}, { pinned: false });`), PIN_CHANGE);
    // Each of these would unpin it (the browser unpins a tab it moves to a new window or groups).
    await assert.rejects(s.js(`await m.windows.create({ tabId: ${id} });`), PINNED);
    await assert.rejects(s.js(`await m.tabs.group({ tabIds: [${id}] });`), PINNED);
    await assert.rejects(s.js(`await m.tabs.discard(${id});`), PINNED);
    await assert.rejects(s.js(`await m.tabs.update(${id}, { pinned: true });`), PIN_CHANGE);
    // A duplicate is an unpinned agent tab, so it closes as usual.
    const copy = await s.json(`await m.tabs.duplicate(${id})`);
    assert.equal(copy.pinned, false);
    await s.js(`await m.tabs.remove(${copy.id});`);
    const { windowId } = await env.tabOf(userUrl);
    await assert.rejects(s.js(`await m.windows.remove(${windowId});`), /Refused: window \d+ holds tab/);
    const tab = await env.tabOf(userUrl);
    assert.equal(tab.pinned, true);
    assert.equal(tab.windowId, windowId);
    await s.close();
  } finally {
    await env.setAccessMode("agent-tabs");
  }
});
