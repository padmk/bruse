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

test("a session that ends leaves no settings in a shared tab, and holds up no one while a dialog is open there", async () => {
  await env.browser.cdp.send("Target.createTarget", { url: url("/other?dialog") });
  const tabId = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url("/other?dialog"))})?.id ?? null)`), { message: "the user's tab" });
  await env.share(tabId);
  const bind = `const tab = await cua.getTab("${tabId}", { emit: false });`;
  const look = "nodeRepl.write(JSON.stringify(await tab.evaluate(() => [innerWidth, matchMedia('print').matches])));";
  const [first, second] = [await env.session(), await env.session()];
  const original = lastJson(await second.js(`${bind} ${look}`));
  assert.deepEqual(lastJson(await first.js(`${bind} await tab.cdpSender()("Emulation.setEmulatedMedia", { media: "print" }); await tab.setViewport({ width: 390, height: 700 }); ${look}`)), [390, true]);
  // The other session's command goes on through the end of the first.
  const running = second.js("nodeRepl.write(await tab.evaluate(async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); setTimeout(() => alert('Wait'), 0); return 'went on'; }));");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await first.close();
  assert.match(await running, /went on/);
  await until(async () => (await second.js("nodeRepl.write(String(Boolean(await tab.getJsDialog())));")).includes("true"), { message: "the dialog" });
  const third = await env.session();
  await third.js(`${bind} await (await tab.getJsDialog()).accept(); await tab.setViewport({ width: 400, height: 700 }); await tab.evaluate(() => { setTimeout(() => alert('Again'), 0); });`);
  await until(async () => (await second.js("nodeRepl.write(String(Boolean(await tab.getJsDialog())));")).includes("true"), { message: "the second dialog" });
  await third.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const start = Date.now();
  await second.js(`const own = await cua.createBrowserTab("1", ${JSON.stringify(url("/other"))}, { emit: false });`);
  assert.ok(Date.now() - start < 5_000, `opening a tab took ${Date.now() - start} ms`);
  await second.js("await (await tab.getJsDialog()).accept();");
  await until(async () => JSON.stringify(lastJson(await second.js(look))) === JSON.stringify(original), { timeoutMs: 5_000, message: "the settings of the ended sessions to go" });
  await second.close();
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
  const second = await env.session();
  await until(async () => lastJson(await second.js(`${bind} ${width}`)) === original, { timeoutMs: 5000, message: "the viewport of the ended session to go" });
  await detachIdleTabs();
  assert.equal(lastJson(await second.js(`${bind} ${width}`)), original);
  await second.close();
});

test("resetPageScaleFactor clears the remembered override across idle detach", async () => {
  await session.js(`const scaled = await cua.createBrowserTab("1", ${JSON.stringify(url("/other?scale"))}, { emit: false });
    await scaled.cdpSender()("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await scaled.cdpSender()("Emulation.resetPageScaleFactor", {});
    await scaled.goto(${JSON.stringify(url("/other?scale2"))});`);
  await detachIdleTabs();
  const scale = lastJson(await session.js(`nodeRepl.write(JSON.stringify(await scaled.evaluate(() => visualViewport.scale)));`));
  assert.equal(scale, 1);
});

test("a page scale the agent set and reset does not stay in a shared tab", async () => {
  await env.browser.cdp.send("Target.createTarget", { url: url("/other?zoomed") });
  const tabId = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url("/other?zoomed"))})?.id ?? null)`), { message: "the shared tab" });
  await env.share(tabId);
  const bind = `const tab = await cua.getTab("${tabId}", { emit: false });`;
  const scale = "nodeRepl.write(JSON.stringify(await tab.evaluate(() => visualViewport.scale)));";
  const [first, second] = [await env.session(), await env.session()];
  await first.js(`${bind} await tab.cdpSender()("Emulation.setPageScaleFactor", { pageScaleFactor: 2 }); await tab.cdpSender()("Emulation.resetPageScaleFactor", {});`);
  await first.close();
  await until(async () => lastJson(await second.js(`${bind} ${scale}`)) === 1, { timeoutMs: 5000, message: "the page scale of the ended session to go" });
  await second.close();
});

test("an override without an explicit reset waits for running commands and dialogs before leaving", async () => {
  await env.browser.cdp.send("Target.createTarget", { url: url("/other?ua") });
  const tabId = await until(() => env.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url("/other?ua"))})?.id ?? null)`), { message: "the shared tab" });
  await env.share(tabId);
  const bind = `const tab = await cua.getTab("${tabId}", { emit: false });`;
  const readUa = "nodeRepl.write(JSON.stringify(await tab.evaluate(() => navigator.userAgent)));";
  const [first, second] = [await env.session(), await env.session()];
  const originalUa = lastJson(await second.js(`${bind} ${readUa}`));
  const customUa = "BruseTestAgent/1.0";
  assert.equal(
    lastJson(await first.js(`${bind} await tab.cdpSender()("Emulation.setUserAgentOverride", { userAgent: ${JSON.stringify(customUa)} }); ${readUa}`)),
    customUa,
  );
  // Closing the first session while the second runs a command defers leaving until that command finishes.
  const running = second.js(`nodeRepl.write(await tab.evaluate(async () => { await new Promise((resolve) => setTimeout(resolve, 1_000)); return "finished"; }));`);
  await new Promise((resolve) => setTimeout(resolve, 250));
  await first.close();
  assert.match(await running, /finished/);
  await until(async () => lastJson(await second.js(readUa)) === originalUa, { timeoutMs: 5_000, message: "the user-agent override to clear after the running command finishes" });
  // Closing a session while a dialog is open defers leaving until the dialog closes, without losing the dialog.
  const third = await env.session();
  assert.equal(
    lastJson(await third.js(`${bind} await tab.cdpSender()("Emulation.setUserAgentOverride", { userAgent: ${JSON.stringify(customUa)} }); ${readUa}`)),
    customUa,
  );
  await second.js(`await tab.evaluate(() => { setTimeout(() => alert("Hold"), 0); });`);
  await until(async () => (await second.js("nodeRepl.write(String(Boolean(await tab.getJsDialog())));")).includes("true"), { message: "the dialog" });
  await third.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(lastJson(await second.js("nodeRepl.write(JSON.stringify((await tab.getJsDialog())?.message ?? null));")), "Hold");
  await second.js("await (await tab.getJsDialog()).accept();");
  await until(async () => lastJson(await second.js(readUa)) === originalUa, { timeoutMs: 5_000, message: "the user-agent override to clear after the dialog closes" });
  await second.close();
});
