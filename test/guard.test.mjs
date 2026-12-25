// Agents open web pages and about:blank, never the browser's internal pages, and a tab they may not use
// reveals nothing about its page.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hubClient, startEnvironment, startSite, until } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

let env, client, site;
before(async () => {
  site = await startSite({
    "/": "<title>one</title>one",
    "/two": "<title>two</title>two",
    // Commits at once and loads for a while.
    "/slow": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).write("<title>slow</title>");
      setTimeout(() => res.end("slow"), 1500);
    },
  });
  env = await startEnvironment();
  // A session's first call starts the hub, which the client below joins.
  const session = await env.session();
  await session.js("await cua.getState();");
  client = await hubClient(env.port, env.stateDir);
  await until(() => client.call("browser.info").catch(() => null), { message: "the extension to connect" });
});
after(async () => {
  client?.close();
  await env?.close();
  await site?.close();
});

test("about: addresses other than about:blank and about:srcdoc are refused", async () => {
  const refused = /only about:blank and about:srcdoc/;
  await assert.rejects(client.call("tabs.create", { url: "about:settings" }), refused);
  const { id: tabId } = await client.call("tabs.create", { url: "about:blank" });
  await assert.rejects(client.call("tabs.navigate", { tabId, url: "about:settings" }), refused);
  await assert.rejects(client.call("cdp", { tabId, method: "Page.navigate", params: { url: "about:version" } }), refused);
  await client.call("tabs.navigate", { tabId, url: "about:blank" });
  assert.equal((await client.call("cdp", { tabId, method: "Runtime.evaluate", params: { expression: "location.href", returnByValue: true } })).result.value, "about:blank");
});

test("a method the extension does not take is refused, also one every object inherits", async () => {
  for (const method of ["notAMethod", "constructor", "toString", "hasOwnProperty", "__proto__"]) {
    await assert.rejects(client.call(method, {}), { message: `Unknown method ${method}` }, method);
  }
  for (const namespace of ["constructor", "__proto__"]) {
    await assert.rejects(client.call("browser.manage", { namespace, method: "toString" }), { message: `${namespace}.toString is not available` }, namespace);
  }
});

test("a tab the session may not use gives the same error whatever its page", async () => {
  await env.browser.cdp.send("Target.createTarget", { url: "chrome://version/" });
  const tab = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url.startsWith("chrome://version")) ?? null)`), { message: "the user's tab" });
  for (const method of ["page.state", "tabs.get", "cdp"]) {
    await assert.rejects(client.call(method, { tabId: tab.id, method: "Runtime.evaluate", params: { expression: "1" } }), (/** @type {Error} */ error) => {
      assert.match(error.message, /not one of this session's tabs/);
      assert.doesNotMatch(error.message, /chrome:/);
      return true;
    });
  }
});

test("raw Network and Page commands pass only by name", async () => {
  const { id: tabId } = await client.call("tabs.create", { url: "about:blank" });
  const refused = /does not let agents send/;
  // Cookie store, cache, next-page scripts, download folder, focus, isolated worlds, loads outside the page,
  // and a command the list does not name.
  for (const method of ["Network.getCookies", "Network.getAllCookies", "Network.setCookie", "Network.clearBrowserCache", "Network.loadNetworkResource", "Page.addScriptToEvaluateOnNewDocument", "Page.setDownloadBehavior", "Page.bringToFront", "Page.createIsolatedWorld", "Page.notAMethod"]) {
    await assert.rejects(client.call("cdp", { tabId, method, params: {} }), refused, method);
  }
  // Commands the browser API sends through the same path keep working.
  for (const method of ["Network.enable", "Page.enable", "Page.getFrameTree", "Page.getLayoutMetrics", "Page.captureScreenshot", "Page.setInterceptFileChooserDialog"]) {
    await client.call("cdp", { tabId, method, params: method === "Page.setInterceptFileChooserDialog" ? { enabled: false } : {} });
  }
  // A domain that is listed whole still passes, a domain that is not stays refused.
  assert.equal((await client.call("cdp", { tabId, method: "Runtime.evaluate", params: { expression: "1 + 1", returnByValue: true } })).result.value, 2);
  await assert.rejects(client.call("cdp", { tabId, method: "Runtime.evaluate", params: [] }), /takes its parameters as an object/);
  await assert.rejects(client.call("cdp", { tabId, method: "Storage.getCookies", params: {} }), refused);
  await client.call("tabs.close", { tabId }).catch(ignore("cleanup: the environment closes its browser anyway"));
});

const evaluate = async (tabId, expression) => (await client.call("cdp", { tabId, method: "Runtime.evaluate", params: { expression, returnByValue: true } })).result.value;
// The user's tab at `url`, opened through DevTools as the user would, with its DevTools session.
async function userTab(url) {
  const { targetId } = await env.browser.cdp.send("Target.createTarget", { url });
  const { sessionId } = await env.browser.cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const tab = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url)}) ?? null)`), { message: `${url} in the tabs API` });
  return { tabId: tab.id, sessionId };
}
const tabUrl = (tabId) => env.inPopup(`chrome.tabs.get(${tabId}).then((tab) => tab.url)`);

test("an empty or missing address is refused, as it would open the extension's own folder", async () => {
  const refused = /only absolute web addresses/;
  await assert.rejects(client.call("tabs.create", { url: "" }), refused);
  await assert.rejects(client.call("tabs.create", { url: 42 }), refused);
  const { id: tabId } = await client.call("tabs.create", { url: site.origin });
  await assert.rejects(client.call("tabs.navigate", { tabId, url: "" }), refused);
  await assert.rejects(client.call("cdp", { tabId, method: "Page.navigate", params: { url: "" } }), refused);
  await assert.rejects(client.call("cdp", { tabId, method: "Page.navigate", params: {} }), refused);
  await assert.rejects(client.call("browser.manage", { namespace: "windows", method: "create", args: [{ url: "" }] }), refused);
  await assert.rejects(client.call("browser.manage", { namespace: "windows", method: "create", args: [{ url: [site.origin, ""] }] }), refused);
  await assert.rejects(client.call("browser.manage", { namespace: "bookmarks", method: "create", args: [{ title: "x", url: "" }] }), refused);
  const tabs = await env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.map((tab) => tab.url || tab.pendingUrl))`);
  assert.ok(!tabs.some((url) => url.startsWith("chrome-extension:") && !url.endsWith("/popup.html")), tabs.join(" "));
});

test("Page.reload passes without a script for the next page only", async () => {
  const { id: tabId } = await client.call("tabs.create", { url: site.origin });
  await assert.rejects(client.call("cdp", { tabId, method: "Page.reload", params: { scriptToEvaluateOnLoad: "window.injected = 1" } }), /scriptToEvaluateOnLoad/);
  await client.call("cdp", { tabId, method: "Page.reload", params: { ignoreCache: true } });
  await client.call("tabs.waitForLoad", { tabId });
  assert.equal(await evaluate(tabId, "typeof window.injected"), "undefined");
});

test("blob addresses pass only for web, file and origin-less pages", async () => {
  const { cdp, extensionId } = env.browser;
  const { targetId } = await cdp.send("Target.createTarget", { url: `chrome-extension://${extensionId}/popup.html` });
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const extensionBlob = await until(
      async () => (await cdp.send("Runtime.evaluate", { expression: `location.protocol === "chrome-extension:" && URL.createObjectURL(new Blob(["x"], { type: "text/html" }))`, returnByValue: true }, sessionId)).result.value,
      { message: "a blob of the extension's page" },
    );
    const refused = /only blob addresses of web and file pages/;
    await assert.rejects(client.call("tabs.create", { url: extensionBlob }), refused);
    await assert.rejects(client.call("tabs.create", { url: "blob:chrome://settings/x" }), refused);
    await assert.rejects(client.call("tabs.create", { url: "blob:x" }), refused);
    // A tab the user shares on such a page is out of reach too.
    const shared = await userTab(extensionBlob);
    await env.share(shared.tabId);
    await assert.rejects(client.call("page.state", { tabId: shared.tabId }), refused);
  } finally {
    await cdp.send("Target.closeTarget", { targetId });
  }
  const { id: tabId } = await client.call("tabs.create", { url: site.origin });
  const webBlob = await evaluate(tabId, `URL.createObjectURL(new Blob(["<title>web blob</title>"], { type: "text/html" }))`);
  const opened = await client.call("tabs.create", { url: webBlob });
  assert.equal(opened.title, "web blob");
  // A data: page has no origin; its blobs are blob:null/….
  const { id: dataTab } = await client.call("tabs.create", { url: "data:text/html,<title>data</title>" });
  const nullBlob = await evaluate(dataTab, `URL.createObjectURL(new Blob(["<title>null blob</title>"], { type: "text/html" }))`);
  assert.match(nullBlob, /^blob:null\//);
  assert.equal((await client.call("tabs.create", { url: nullBlob })).title, "null blob");
});

test("going back or forward reaches only history entries agents may open", async () => {
  const { tabId, sessionId } = await userTab("chrome://version/?history");
  const first = `${site.origin}/?history`;
  await env.browser.cdp.send("Page.navigate", { url: first }, sessionId);
  await until(async () => (await tabUrl(tabId)) === first, { message: "the user's tab to load the site" });
  await env.share(tabId);
  const { entries } = await client.call("cdp", { tabId, method: "Page.getNavigationHistory", params: {} });
  const internal = entries.find((entry) => entry.url.startsWith("chrome://"));
  assert.ok(internal, JSON.stringify(entries));
  await assert.rejects(client.call("tabs.history", { tabId, direction: "back" }), /does not let agents open or use chrome: pages/);
  await assert.rejects(client.call("cdp", { tabId, method: "Page.navigateToHistoryEntry", params: { entryId: internal.id } }), /does not let agents open or use chrome: pages/);
  await assert.rejects(client.call("tabs.history", { tabId, direction: "sideways" }), /back, forward or reload/);
  assert.equal(await tabUrl(tabId), first);
  // Entries of web pages still work both ways.
  await client.call("tabs.navigate", { tabId, url: `${site.origin}/two` });
  assert.equal((await client.call("tabs.history", { tabId, direction: "back" })).url, first);
  assert.equal((await client.call("tabs.history", { tabId, direction: "forward" })).url, `${site.origin}/two`);
  await assert.rejects(client.call("tabs.history", { tabId, direction: "forward" }), /no page to go forward to/);
  // A step answers once the page it went to has loaded.
  await client.call("tabs.navigate", { tabId, url: `${site.origin}/slow?again` });
  await client.call("tabs.navigate", { tabId, url: `${site.origin}/two?again` });
  const back = await client.call("tabs.history", { tabId, direction: "back" });
  assert.equal(back.url, `${site.origin}/slow?again`);
  assert.equal(await evaluate(tabId, "document.readyState + ' ' + document.body.textContent"), "complete slow");
  // A step between sites, which moves the tab to another renderer process, also lands on its entry.
  const otherSite = site.origin.replace("127.0.0.1", "localhost");
  await client.call("tabs.navigate", { tabId, url: `${otherSite}/two?site` });
  assert.equal((await client.call("tabs.history", { tabId, direction: "back" })).url, `${site.origin}/slow?again`);
  assert.equal((await client.call("tabs.history", { tabId, direction: "forward" })).url, `${otherSite}/two?site`);
});

test("management opens no page agents may not use", async () => {
  const window = await client.call("browser.manage", { namespace: "windows", method: "create", args: [{}] });
  const [tab] = window.tabs;
  assert.equal(tab.pendingUrl ?? tab.url, "about:blank");
  await client.call("browser.manage", { namespace: "windows", method: "remove", args: [window.id] });
  // A tab the session may not use reveals nothing about its page; a shared tab on an internal page is
  // neither copied nor loaded again.
  const { tabId } = await userTab("chrome://version/?management");
  for (const method of ["duplicate", "reload"]) {
    await assert.rejects(client.call("browser.manage", { namespace: "tabs", method, args: [tabId] }), (/** @type {Error} */ error) => {
      assert.match(error.message, /not one of this session's tabs/);
      assert.doesNotMatch(error.message, /chrome:/);
      return true;
    }, method);
  }
  await env.share(tabId);
  for (const method of ["duplicate", "reload"]) {
    await assert.rejects(client.call("browser.manage", { namespace: "tabs", method, args: [tabId] }), /does not let agents open or use chrome: pages/, method);
  }
});

test("a share stopped while the tab loads keeps the loaded page's title and address from the agent", async () => {
  const { tabId } = await userTab(`${site.origin}/?unshared`);
  await env.share(tabId);
  const result = client.call("tabs.navigate", { tabId, url: `${site.origin}/slow` });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await env.share(tabId, false);
  await assert.rejects(result, (/** @type {Error} */ error) => {
    assert.match(error.message, /not one of this session's tabs/);
    assert.doesNotMatch(error.message, /slow|unshared/);
    return true;
  });
});
