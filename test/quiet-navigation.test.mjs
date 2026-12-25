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
<a target="reports" href="/to?named">Named</a> <a target="_new" href="/to?new">New</a>
<a target="inside" href="/to?frame">Into the frame</a> <a target="status" href="/to?frame">Into the status</a> <iframe name="status"></iframe>
<div><template shadowrootmode="open"><a target="shaded" href="/to?frame">Into the shadow</a><iframe name="shaded"></iframe></template></div>
<button onclick="document.querySelector('a').click()">Passes on</button>
<iframe name="inside" src="/frame" title="Frame"></iframe><iframe sandbox="allow-scripts" src="/frame" title="Closed"></iframe>
<a target="_blank" id="other">Other site</a><script>window.name = "portal"; other.href = "http://localhost:" + location.port + "/to?other"</script>`;
// What scripts do with window.open(). Each button's text is its script's name.
const WINDOWS = `<!doctype html><title>Windows</title><iframe name="inside" src="about:blank"></iframe>
${Object.entries({
  Plain: "w = window.open('/to?plain'); report(w.closed, w.focus())",
  Later: "w = window.open('', 'later'); w.opener = null; setTimeout(() => (w.location.href = '/to?later'), 1500)",
  Moves: "w = window.open('about:blank'); w.location = '/to?moves'",
  Alone: "report(window.open('/to?alone', '_blank', 'noopener'))",
  Twice: "window.open('/to?twice'); setTimeout(() => report(window.open('/to?second')), 300)",
  Frame: "window.open('/to?inside', 'inside')",
  Unattached: "Object.assign(document.createElement('a'), { href: '/to?unattached', target: '_blank' }).click()",
  Writes: "w = window.open(''); w.document.write('<title>Written</title>'); w.document.close()",
  Listens: "w = window.open('/to?listens'); w.addEventListener('load', () => report('loaded'))",
  Popup: "w = window.open('/to?popup', 'sign-in', 'width=300,height=200'); report(/native/.test(window.open))",
  Again: "w = window.open('/to?loading'); setTimeout(() => (w.location = '/to?final'), 1200)",
  Many: "for (let i = 0; i < 4; i++) window.open('/to?many' + i)",
  Forged: "for (let i = 90; i < 94; i++) dispatchEvent(new CustomEvent('bruse:window', { cancelable: true, detail: JSON.stringify({ id: i, url: location.origin + '/to?forged' + i }) }))",
  Toggles: "if (w && !w.closed) w.focus(); else w = window.open('/to?toggles'); setInterval(() => report(w.closed), 50)",
  Links: "for (let i = 0; i < 3; i++) document.body.appendChild(Object.assign(document.createElement('a'), { href: '/to?links' + i, target: '_blank' })).click()",
  Presses: "",
  Slow: "length = 3; setTimeout(() => window.open('/to?slow', 'slow'), 400)",
  Blob: "url = window.URL.createObjectURL(new Blob(['<title>Blob</title>'], { type: 'text/html' })); window.open(url); window.URL.revokeObjectURL(url)",
}).map(([name, script]) => `<button ${name === "Presses" ? `onpointerdown="window.open('/to?presses')"` : `onclick="${script}"`}>${name}</button>`).join("\n")}
<script>var w, url; const report = (...values) => (document.title = values.map(String).join());</script>`;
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
    response.end(url.startsWith("/to") ? "<title>There</title>" : url === "/tabs" ? TABS : url === "/windows" ? WINDOWS : url.startsWith("/app") ? APP : url === "/frame" ? `<a target="_blank" href="/to?framed">Framed</a> <a target="portal" href="/to?portal">Up</a>` : PAGE);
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
  assert.deepEqual(await open(click("link", "Named")), ["/to?named", "none"]);
  assert.deepEqual(await open(click("link", "New")), ["/to?new", "none"]);
  // The click comes with the release, however long the button is held.
  assert.deepEqual(await open(`await tab.getByRole("link", { name: "Blank" }).click({ delay: 1_150 });`), ["/to?blank", "none"]);
  assert.deepEqual(await open(`await tab.frameLocator("iframe[name=inside]").getByRole("link", { name: "Framed" }).click();`), ["/to?framed", "none"]);
  assert.deepEqual(await open(click("button", "Passes on")), ["/to?blank", "none"]);
  // Another site gets the link as from the page: without the cookies it keeps from such links.
  await session.js(`await (await cua.createBrowserTab("1", ${JSON.stringify(`${base.replace("127.0.0.1", "localhost")}/cookies`)}, { emit: false })).close();`);
  assert.deepEqual(await open(click("link", "Other site")), ["/to?other", "cross-site"]);
  assert.equal(cookies[0], "lax=1");
  assert.deepEqual(await open(click("link", "Opener")), ["/to?opener", "same-origin"]);
  assert.deepEqual(await open(click("button", "Script")), ["/to?script", "none"]);
  requests.length = 0;
  // A link to a frame leads there, whatever the frame's name and wherever it is.
  for (const into of [click("link", "Into the frame"), click("link", "Into the status"), click("link", "Into the shadow"), `await tab.frameLocator("iframe[name=inside]").getByRole("link", { name: "Up" }).click();`]) {
    requests.length = 0;
    assert.doesNotMatch(await session.js(`await tab.goto(${JSON.stringify(`${base}/tabs`)}); ${into} await new Promise((resolve) => setTimeout(resolve, 300));`), /opened a new tab/, into);
    assert.match(requests[0]?.url ?? "", /frame|portal/, into);
  }
  requests.length = 0;
  assert.equal((await session.js(`await tab.goto(${JSON.stringify(`${base}/tabs`)}); ${click("link", "Handled")} nodeRepl.write(await tab.evaluate(() => document.title));`)).trim(), "Handled");
  // A frame that may open no tabs gets none.
  await session.js(`await tab.frameLocator("iframe[sandbox]").getByRole("link", { name: "Framed" }).click(); await new Promise((resolve) => setTimeout(resolve, 500));`);
  assert.deepEqual(requests, []);
});

test("a window a script opens becomes a background tab, and the script gets what it needs of it", async () => {
  /** @returns {Promise<{ said: string, title: string, id: string | undefined, opened: string | null, url: string | undefined }>} */
  const press = async (/** @type {string} */ name, options = "") => {
    requests.length = sites.length = 0;
    const said = await session.js(`await tab.goto(${JSON.stringify(`${base}/windows`)}); await tab.getByRole("button", { name: "${name}" }).click(${options});
      await new Promise((resolve) => setTimeout(resolve, ${/Later|Twice|Again/.test(name) ? 1_800 : 400})); nodeRepl.write("title=" + await tab.title());`);
    const [, id] = /opened a new tab (\d+) [^\n]*bind it/.exec(said) ?? [];
    const opened = id ? await session.json(`await (await cua.getTab("${id}", { emit: false })).evaluate(() => document.title + (window.opener ? " with opener" : ""))`) : null;
    if (id) await session.js(`await (await cua.getTab("${id}", { emit: false })).close();`);
    return { said, title: /title=(.*)/.exec(said)?.[1] ?? "", id, opened, url: requests[0]?.url };
  };
  const quietly = async (/** @type {string} */ name, /** @type {string} */ title, /** @type {string} */ url) => {
    const result = await press(name);
    assert.deepEqual({ title: result.title, opened: result.opened, url: result.url, from: sites[0], asked: requests.length }, { title, opened: "There", url, from: "none", asked: 1 }, `${name}: ${result.said}`);
    return result;
  };
  assert.doesNotMatch((await quietly("Plain", "false,undefined", "/to?plain")).said, /allowPopup/);
  await quietly("Moves", "Windows", "/to?moves");
  await quietly("Later", "Windows", "/to?later");
  await quietly("Alone", "null", "/to?alone");
  await quietly("Twice", "null", "/to?twice");
  await quietly("Unattached", "Windows", "/to?unattached");
  assert.match((await quietly("Popup", "false", "/to?popup")).said, /click again with \{ allowPopup: true \}/);
  await quietly("Presses", "Windows", "/to?presses");
  assert.equal((await press("Blob")).opened, "Blob");
  // A later address goes to the same tab.
  const again = await press("Again");
  assert.deepEqual([again.said.match(/opened a new tab/g)?.length, requests.map(({ url }) => url)], [1, ["/to?loading", "/to?final"]]);
  // One tab of one press, also when the page speaks to the extension's script itself.
  for (const name of ["Many", "Forged", "Links"]) {
    await press(name);
    assert.equal(requests.length, 1, name);
  }
  // The script learns that its tab closed (press() closed it), so that the button works again.
  await press("Toggles");
  await until(async () => (await session.json("await tab.title()")) === "true", { timeoutMs: 5_000, message: "the stand-in to be closed" });
  requests.length = 0;
  await session.js(click("button", "Toggles"));
  await until(() => requests.length === 1, { timeoutMs: 5_000, message: "a new window" });

  assert.deepEqual([(await press("Frame")).id, requests[0].url], [undefined, "/to?inside"]);
  // Here the script needs the window itself.
  assert.equal((await press("Writes")).opened, "Written with opener");
  assert.deepEqual([(await press("Listens")).title, sites[0]], ["loaded", "same-origin"]);
  const own = await press("Popup", "{ allowPopup: true }");
  assert.deepEqual([own.title, own.opened], ["true", "There with opener"]);
  assert.doesNotMatch(own.said, /allowPopup/);
  // An earlier click's stand-in is gone with it, too.
  await session.js(`await tab.goto(${JSON.stringify(`${base}/windows`)}); ${click("button", "Frame")} await tab.getByRole("button", { name: "Popup" }).click({ allowPopup: true });`);
  assert.equal(await session.json("await tab.title()"), "true");
});

test("a window the user's click opens stays theirs, also right after a script of the agent", async () => {
  const { cdp } = env.browser;
  // The user turns to the tab after the script, was there all along, or clicks just before it.
  for (const how of ["turns", "stays", "first"]) {
    const address = `${base}/windows#${how}`;
    await session.js(`const theirs = await cua.createBrowserTab("1", ${JSON.stringify(address)}, { emit: false });`);
    const { targetId } = (await env.browser.pages()).find((page) => page.url === address);
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    if (how !== "turns") {
      await cdp.send("Target.activateTarget", { targetId });
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    requests.length = 0;
    const point = await session.json(`await theirs.evaluate(() => { const { x, y } = [...document.querySelectorAll("button")].find((button) => button.textContent === "Slow").getBoundingClientRect(); return { x: x + 5, y: y + 5 }; })`);
    if (how === "first") await new Promise((resolve) => setTimeout(resolve, 1_100));
    if (how === "turns") await cdp.send("Target.activateTarget", { targetId });
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, sessionId);
    if (how === "first") await session.js("await theirs.evaluate(() => document.title);");
    // The look at the tabs opens a page in front, so not before the window came.
    await until(() => requests.some(({ url }) => url === "/to?slow"), { message: "the user's window" });
    const { id } = await env.tabOf(`${base}/to?slow`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(!(await session.json("await cua.listTabs({ emit: false })")).some((tab) => tab.id === String(id)), `the user's tab became the agent's (${how})`);
    await env.inPopup(`chrome.tabs.remove(${id})`);
    await cdp.send("Target.detachFromTarget", { sessionId });
    await session.js("await theirs.close();");
  }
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
