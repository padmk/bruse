// What keeps Brave from bringing its window forward: a navigation an agent caused goes out without the gesture.
// The browser tells a server of the gesture in Sec-Fetch-User, so any Chromium shows whether it was spent.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { listeningPort, startEnvironment, until } from "./harness.mjs";
import { isOwnMessage, restartWithoutGesture } from "../browser/extension/quiet-navigation.js";

const PAGE = `<!doctype html><title>Start</title>
<a href="/to?plain">Plain</a> <a rel="noreferrer" href="/to?private">Private</a> <a href="#part">Part</a>
<a href="/to?handled" onclick="event.preventDefault(); document.title = 'Handled'">Handled</a>
<button onclick="setTimeout(() => (location.href = '/to?later'), 100)">Later</button>
<form action="/to"><input name="field" aria-label="Field"></form>
<form method="post" action="/to?post"><button>Post</button></form>`;

// Links that open a tab. The third stops its click on the way, as components in a card do.
const TABS = `<!doctype html><title>Tabs</title>
<a target="_blank" href="/to?blank">Blank</a> <a href="/to?modified">Modified</a>
<div onclick="event.stopPropagation()"><a target="_blank" href="/to?stopped">Stopped</a></div>
<a target="_blank" href="/to?handled" onclick="event.preventDefault(); document.title = 'Handled'">Handled</a>
<a target="_blank" rel="opener" href="/to?opener">Opener</a>
<button onclick="window.open('/to?script')">Script</button>
<button onclick="document.querySelector('a').click()">Passes on</button>
<iframe src="/frame" title="Frame"></iframe><iframe sandbox="allow-scripts" src="/frame" title="Closed"></iframe>
<a target="_blank" id="other">Other site</a><script>other.href = "http://localhost:" + location.port + "/to?other"</script>`;
// A web app that handles its own navigations.
const APP = `<!doctype html><title>App</title><a href="/route?tab=1">Route</a><button onclick="navigation.navigate('/route?kept', { state: { from: 'inbox' } }).finished.catch((error) => (document.title = error.name))">Keep</button><button onclick="location.reload()">Refresh</button>
<script>navigation.addEventListener("navigate", (event) => { if (event.canIntercept && event.navigationType !== "reload") event.intercept({ handler: async () => { document.title = "Route " + JSON.stringify(event.destination.getState() ?? null); } }); });</script>`;

let env, server, base, session;
/** @type {{ url: string, method: string, gesture: boolean, referrer: string | undefined }[]} */
const requests = [];
// What each of them says of the page it came from: "none" when the browser itself opened the address.
/** @type {(string | string[] | undefined)[]} */
const sites = [];
/** @type {(string | undefined)[]} */
const cookies = [];
let apps = 0;

before(async () => {
  server = createServer((request, response) => {
    const { url = "", method = "", headers } = request;
    if (url.startsWith("/to")) requests.push({ url, method, gesture: headers["sec-fetch-user"] === "?1", referrer: headers.referer });
    response.setHeader("content-type", "text/html");
    if (url.startsWith("/to")) sites.push(headers["sec-fetch-site"]), cookies.push(headers.cookie);
    if (url.startsWith("/app")) apps++;
    if (url === "/cookies") response.setHeader("set-cookie", ["strict=1; SameSite=Strict", "lax=1; SameSite=Lax"]);
    response.end(url.startsWith("/to") ? "<title>There</title>" : url === "/tabs" ? TABS : url.startsWith("/app") ? APP : url === "/frame" ? `<a target="_blank" href="/to?framed">Framed</a>` : PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  base = `http://127.0.0.1:${listeningPort(server)}`;
  env = await startEnvironment();
  session = await env.session();
  await session.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(`${base}/start`)}, { emit: false });`);
});
after(async () => {
  await session?.close();
  await env?.close();
  server?.close();
});

// As the extension does it, in its own world: what a script can read of the page's events differs there.
async function install() {
  const { id } = await env.tabOf(await session.json("await tab.url()"));
  const worker = await env.worker();
  try {
    await worker.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${id} }, injectImmediately: true, func: ${restartWithoutGesture}, args: [5000, "https://bruse.invalid"] }).then(() => 1)`);
  } finally {
    await worker.close();
  }
}
async function follow(action, { guarded = true } = {}) {
  await session.js(`await tab.goto(${JSON.stringify(`${base}/start`)});`);
  if (guarded) await install();
  requests.length = 0;
  await session.js(action);
  await until(() => requests.length > 0, { timeoutMs: 5_000, message: `a request after ${action}` });
  return requests[requests.length - 1];
}
const click = (role, name) => `await tab.getByRole("${role}", { name: "${name}" }).click();`;

test("a click, a script and Enter lead to the same address without the gesture", async () => {
  assert.equal((await follow(click("link", "Plain"), { guarded: false })).gesture, true, "without the guard the browser reports the gesture");
  const referrer = `${base}/start`;
  assert.deepEqual(await follow(click("link", "Plain")), { url: "/to?plain", method: "GET", gesture: false, referrer });
  assert.deepEqual(await follow(click("button", "Later")), { url: "/to?later", method: "GET", gesture: false, referrer });
  assert.deepEqual(await follow(`await tab.fill("input", "a b"); await tab.locator("input").press("Enter");`), { url: "/to?field=a+b", method: "GET", gesture: false, referrer });
  assert.equal(requests.length, 1, "the address is asked for once");
});

test("a link keeps its word on the referrer, and what cannot be started again goes out as it was", async () => {
  assert.equal((await follow(click("link", "Private"))).referrer, undefined);
  const { method, gesture } = await follow(click("button", "Post"));
  assert.deepEqual({ method, gesture }, { method: "POST", gesture: true });
  await session.js(`await tab.goto(${JSON.stringify(`${base}/start`)});`);
  await install();
  requests.length = 0;
  assert.equal((await session.js(`${click("link", "Part")} nodeRepl.write(await tab.evaluate(() => location.hash));`)).trim(), "#part");
  assert.equal((await session.js(`${click("link", "Handled")} nodeRepl.write(await tab.evaluate(() => document.title));`)).trim(), "Handled");
  assert.deepEqual(requests, []);
});

test("the extension opens the links an agent's click would open in a new tab, and the page the rest", async () => {
  const open = async (/** @type {string} */ action) => {
    requests.length = sites.length = cookies.length = 0;
    const said = await session.js(`await tab.goto(${JSON.stringify(`${base}/tabs`)}); ${action}`);
    await until(() => requests.length > 0, { timeoutMs: 5_000, message: `a request after ${action}` });
    const [, id] = /opened a new tab (\d+) [^\n]*bind it/.exec(said) ?? [];
    assert.ok(id, `the call tells of the tab: ${said}`);
    const title = await session.json(`await (await cua.getTab("${id}")).title()`);
    const { active } = await env.tabOf(`${action.includes("Other") ? base.replace("127.0.0.1", "localhost") : base}${requests[0].url}`);
    await session.js(`await (await cua.getTab("${id}")).close();`);
    assert.deepEqual({ title, active, asked: requests.length }, { title: "There", active: false, asked: 1 }, action);
    return [requests[0].url, sites[0]];
  };
  assert.deepEqual(await open(click("link", "Blank")), ["/to?blank", "none"]);
  assert.deepEqual(await open(click("link", "Stopped")), ["/to?stopped", "none"]);
  assert.deepEqual(await open(`await tab.getByRole("link", { name: "Modified" }).click({ modifiers: ["ControlOrMeta"] });`), ["/to?modified", "none"]);
  assert.deepEqual(await open(`await tab.getByRole("link", { name: "Blank" }).press("Enter");`), ["/to?blank", "none"]);
  assert.deepEqual(await open(`await tab.evaluate(() => document.querySelector("a").click()); await new Promise((resolve) => setTimeout(resolve, 300));`), ["/to?blank", "none"]);
  assert.deepEqual(await open(`await tab.frameLocator("iframe").getByRole("link", { name: "Framed" }).click();`), ["/to?framed", "none"]);
  assert.deepEqual(await open(click("button", "Passes on")), ["/to?blank", "none"]);
  // Another site gets the link as from the page: without the cookies it keeps from such links.
  await session.js(`await (await cua.createBrowserTab("1", ${JSON.stringify(`${base.replace("127.0.0.1", "localhost")}/cookies`)}, { emit: false })).close();`);
  assert.deepEqual(await open(click("link", "Other site")), ["/to?other", "cross-site"]);
  assert.equal(cookies[0], "lax=1");
  assert.deepEqual(await open(click("link", "Opener")), ["/to?opener", "same-origin"]);
  assert.deepEqual(await open(click("button", "Script")), ["/to?script", "same-origin"]);
  requests.length = 0;
  assert.equal((await session.js(`await tab.goto(${JSON.stringify(`${base}/tabs`)}); ${click("link", "Handled")} nodeRepl.write(await tab.evaluate(() => document.title));`)).trim(), "Handled");
  // A frame that may open no tabs gets none.
  await session.js(`await tab.frameLocator("iframe[sandbox]").getByRole("link", { name: "Framed" }).click(); await new Promise((resolve) => setTimeout(resolve, 500));`);
  assert.deepEqual(requests, []);
});

test("a web app keeps its reloads and the state of its own navigations", async () => {
  const act = async (/** @type {string} */ name) => {
    await session.js(`await tab.goto("about:blank"); await tab.goto(${JSON.stringify(`${base}/app#/inbox`)});`);
    await install();
    return session.js(`${name} nodeRepl.write(await tab.evaluate(() => document.title));`);
  };
  assert.match(await act(click("button", "Keep")), /^Route \{"from":"inbox"\}/);
  assert.match(await act(click("link", "Route")), /^Route null/);
  const loaded = apps;
  await act(`${click("button", "Refresh")} await tab.waitForLoadState();`);
  await until(() => apps === loaded + 2, { timeoutMs: 3_000, message: "the page to load again" });
});

test("the browser's own line about the spent gesture is told from the page's", () => {
  assert.equal(isOwnMessage("Failed to execute 'postMessage' on 'DOMWindow': The target origin provided ('https://bruse.invalid') does not match"), true);
  assert.equal(isOwnMessage("Failed to load https://example.com"), false);
});
