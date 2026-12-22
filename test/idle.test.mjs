import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { lastJson, startEnvironment, startSite, until } from "./harness.mjs";

// What a tab's debugger session tracks lasts as long as the page it is about: requests of a page that was
// left do not count as loading, and a detach for idleness loses no messages, requests or viewport.

let env, site, session;
before(async () => {
  env = await startEnvironment();
  site = await startSite({
    "/hanging": `<title>Hanging</title><button onclick='fetch("/never").catch(() => {})'>Load</button>`,
    "/never": () => {},
    "/other": "<title>Other</title>",
    "/log": "<title>Log</title><script>console.log('first')</script>",
  });
  session = await env.session();
});
after(async () => {
  await env?.close();
  await site?.close();
});
const url = (path) => site.origin + path;

// The idle check runs on an alarm; here it runs two minutes ahead of time.
async function detachIdleTabs() {
  const worker = await env.worker();
  try {
    await worker.evaluate(`(async () => {
      const now = Date.now;
      Date.now = () => now.call(Date) + 130_000;
      await chrome.alarms.create("cdp-idle-detach", { when: now.call(Date), periodInMinutes: 0.5 });
      for (let i = 0; i < 100 && (await chrome.debugger.getTargets()).some((target) => target.attached && target.tabId !== undefined); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      Date.now = now;
    })()`);
    assert.equal(await worker.evaluate("chrome.debugger.getTargets().then((targets) => targets.filter((target) => target.attached && target.tabId !== undefined).length)"), 0, "the debugger left the tabs");
  } finally {
    await worker.close();
  }
}

test("the network goes idle on a page opened from one with a hanging request", async () => {
  const output = await session.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(url("/hanging"))}, { emit: false });
    await tab.playwright.getByRole("button", { name: "Load" }).click();
    const loading = (await tab.pageState()).inflightRequests;
    await tab.goto(${JSON.stringify(url("/other"))});
    await tab.playwright.waitForLoadState({ state: "networkidle", timeoutMs: 5000 });
    nodeRepl.write(JSON.stringify(loading));`);
  assert.equal(lastJson(output), 1);
});

test("messages, requests and the viewport outlast a detach for idleness", async () => {
  await session.js(`const idle = await cua.createBrowserTab("1", ${JSON.stringify(url("/log"))}, { emit: false });
    await idle.setViewport({ width: 390, height: 700 });
    await idle.playwright.evaluate(() => { console.log("second"); return fetch("/other").then(() => null); });`);
  await detachIdleTabs();
  const worker = await env.worker();
  try {
    await worker.evaluate(`chrome.tabs.query({ url: ${JSON.stringify(url("/log"))} }).then(([tab]) => chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: () => console.log("third") })).then(() => null)`);
  } finally {
    await worker.close();
  }
  const state = lastJson(await session.js(`nodeRepl.write(JSON.stringify({ logs: (await idle.dev.logs()).map((entry) => entry.message), requests: (await idle.dev.requests()).map((entry) => new URL(entry.url).pathname), width: await idle.playwright.evaluate(() => innerWidth) }));`));
  assert.deepEqual(state.logs, ["first", "second", "third"]);
  assert.ok(state.requests.includes("/other"), JSON.stringify(state.requests));
  assert.equal(state.width, 390);
});

test("the viewport of a session that ended does not come back in a shared tab", async () => {
  await env.browser.cdp.send("Target.createTarget", { url: url("/other?shared") });
  const tabId = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url("/other?shared"))})?.id ?? null)`), { message: "the user's tab" });
  await env.share(tabId);
  const width = "nodeRepl.write(JSON.stringify(await tab.playwright.evaluate(() => innerWidth)));";
  const first = await env.session();
  const bind = `const tab = await cua.getTab("${tabId}", { emit: false });`;
  const original = lastJson(await first.js(`${bind} ${width}`));
  assert.equal(lastJson(await first.js(`await tab.setViewport({ width: 390, height: 700 }); ${width}`)), 390);
  await first.close();
  await detachIdleTabs();
  const second = await env.session();
  assert.equal(lastJson(await second.js(`${bind} ${width}`)), original);
  await second.close();
});
