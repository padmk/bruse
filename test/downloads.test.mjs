import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { hubClient, lastJson, startEnvironment, until } from "./harness.mjs";

let env,
  site,
  session,
  count = 0;
before(async () => {
  env = await startEnvironment();
  site = await env.site({
    "/writes": `<title>Writes</title><button onclick="const w=window.open('');w.document.write('<title>Written</title><a href=/file download style=font-size:60px>Get</a>')">Open</button>`,
    "/": '<a href="/file" download>Download</a><a href="/file" target="_blank">Blank</a><a href="/slow" target="_blank" referrerpolicy="no-referrer">Unreferred</a><a id="other" target="_blank">Elsewhere</a><script>other.href = "http://localhost:" + location.port + "/slow"</script>',
    "/file": (_req, res) =>
      res.writeHead(200, { "content-disposition": 'attachment; filename="file.txt"', "content-type": "text/plain" }).end(`content ${++count}`),
    // Answers after the new tab exists, so the extension holds the response and sees the file.
    "/slow": (_req, res) =>
      setTimeout(() => res.writeHead(200, { "content-disposition": 'attachment; filename="slow.txt"', "content-type": "text/plain" }).end("slow"), 1000),
  });
  session = await env.session();
});
after(async () => {
  await env?.close();
});

async function tab(name) {
  await session.js(`const ${name} = await cua.createBrowserTab("1", ${JSON.stringify(site.origin)});`);
}
// Downloads what `link` leads to in the tab `name` and returns the file's path.
async function download(name, link = "Download", timeoutMs = 15000) {
  return lastJson(
    await session.js(
      `const wait_${name} = ${name}.playwright.waitForEvent("download", {timeoutMs: ${timeoutMs}}); await ${name}.playwright.getByRole("link", {name: ${JSON.stringify(link)}}).click(); nodeRepl.write(JSON.stringify(await (await wait_${name}).path()));`,
    ),
  );
}
test("a wait begun after the click that started the download gets it, unless the agent acts again", async () => {
  await tab("early");
  const before = count;
  const path = lastJson(await session.js(`await early.playwright.getByRole("link", {name: "Download"}).click(); await new Promise((resolve) => setTimeout(resolve, 700)); nodeRepl.write(JSON.stringify(await (await early.playwright.waitForEvent("download", {timeoutMs: 8000})).path()));`));
  assert.equal(readFileSync(path, "utf8"), `content ${before + 1}`);
  await session.js(`await early.playwright.getByRole("link", {name: "Download"}).click(); await new Promise((resolve) => setTimeout(resolve, 700));`);
  const next = await download("early");
  assert.equal(readFileSync(next, "utf8"), `content ${before + 3}`);
});
test("a download the user starts in a popup they turned to is not the agent's", async () => {
  await session.js(`const writer = await cua.createBrowserTab("1", ${JSON.stringify(`${site.origin}/writes`)}, { emit: false }); await writer.getByRole("button").click();`);
  const { cdp } = env.browser;
  const { targetId } = await until(async () => (await cdp.send("Target.getTargets")).targetInfos.find((info) => info.title === "Written"), { message: "the written popup" });
  await session.js(`const popup = await cua.getTab((await cua.listTabs({ emit: false })).find((tab) => tab.title === "Written" || tab.url === "about:blank").id);`);
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Target.activateTarget", { targetId });
  const before = count;
  for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x: 30, y: 40, button: "left", clickCount: 1 }, sessionId);
  await until(() => count > before, { message: "the user's download" });
  await cdp.send("Target.detachFromTarget", { sessionId });
  await assert.rejects(session.js(`await (await popup.waitForEvent("download", { timeoutMs: 2500 })).path();`), /started no download/);
});
test("a download the user starts in the agent's tab they just turned to is not the agent's", async () => {
  const address = `${site.origin}/?turned-to`;
  await session.js(`const turned = await cua.createBrowserTab("1", ${JSON.stringify(address)}, { emit: false }); const link = await turned.evaluate(() => { const r = document.querySelector("a").getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 }; });`);
  const { cdp } = env.browser;
  const { targetId } = (await env.browser.pages()).find((page) => page.url === address);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const point = lastJson(await session.js("nodeRepl.write(JSON.stringify(link));"));
  const before = count;
  await session.js(`await turned.press("a");`);
  await cdp.send("Target.activateTarget", { targetId });
  for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, sessionId);
  await until(() => count > before, { message: "the user's download" });
  await cdp.send("Target.detachFromTarget", { sessionId });
  await assert.rejects(session.js(`await (await turned.waitForEvent("download", { timeoutMs: 2500 })).path();`), /started no download/);
});
// The new tab turns into the download and closes before its response can be held.
test("blank attachment belongs to its opener", async () => {
  await tab("blank");
  const path = await download("blank", "Blank");
  assert.equal(readFileSync(path, "utf8"), `content ${count}`);
});
test("a blank attachment whose opening decision finishes after the tab closed still resolves and leaves no ghost tab", async (t) => {
  await tab("delayedBlank");
  const hold = await env.holdCall("chrome.storage.local.get", `args[0] === "agentState" && stack.includes("sessions.js")`, { t, timeoutMs: 15_000 });
  const before = count;
  const result = download("delayedBlank", "Blank");
  await hold.held();
  // Let the popup finish turning into a download, close, and pass FALLBACK_MATCH_MS while recordOpenedTab is held.
  await until(() => count > before, { message: "the blank attachment request" });
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  await hold.release();
  const path = await result;
  assert.equal(readFileSync(path, "utf8"), `content ${before + 1}`);
  const ghostIds = await env.inPopup(`Promise.all([chrome.storage.local.get("agentState"), chrome.tabs.query({})]).then(([{ agentState }, tabs]) => { const open = new Set(tabs.map((tab) => String(tab.id))); return Object.keys(agentState?.tabs ?? {}).filter((id) => !open.has(id)); })`);
  assert.deepEqual(ghostIds, [], "a popup that already closed leaves no ghost entry in agentState.tabs");
});
test("a user-clicked blank attachment popup is not given to an agent waiting on the shared tab", async () => {
  const id = await sharedUserTab("userBlank");
  const { cdp } = env.browser;
  const address = `${site.origin}/?userBlank`;
  const { targetId } = (await env.browser.pages()).find((page) => page.url === address);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const point = lastJson(await session.js(`nodeRepl.write(JSON.stringify(await userBlank.evaluate(() => { const r = [...document.querySelectorAll("a")].find((a) => a.textContent === "Blank").getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 }; })));`));
  // The agent acted in the tab a moment ago, so whose click opened the popup has to be judged.
  await session.js("await userBlank.click([400, 300], { fast: true });");
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  const refused = assert.rejects(session.js(`await (await userBlank.waitForEvent("download", { timeoutMs: 3000 })).path();`), /started no download/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const before = count;
  await cdp.send("Target.activateTarget", { targetId });
  for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, sessionId);
  await until(() => count > before, { message: "the user's blank download" });
  await cdp.send("Target.detachFromTarget", { sessionId });
  await refused;
  assert.ok(id > 0);
});
// Without a referrer the fallback matches nothing, so only the debugger attached to the new tab, which the
// agent owns only once its opening is judged, can attribute the file.
test("slow blank attachment without a referrer belongs to its opener", async () => {
  await tab("unreferred");
  const path = await download("unreferred", "Unreferred", 8000);
  assert.equal(readFileSync(path, "utf8"), "slow");
});
test("the blank tab of another site's file closes, unless the user pinned it", async () => {
  const known = await env.inPopup("chrome.tabs.query({}).then((tabs) => tabs.map((tab) => tab.id))");
  const blank = `chrome.tabs.query({}).then((tabs) => tabs.find((tab) => !${JSON.stringify(known)}.includes(tab.id) && /^(about:blank)?$/.test(tab.url)) ?? null)`;
  await tab("elsewhere");
  for (const pinned of [false, true]) {
    const result = download("elsewhere", "Elsewhere");
    const { id } = await until(() => env.inPopup(blank), { message: "the new tab" });
    if (pinned) await env.inPopup(`chrome.tabs.update(${id}, { pinned: true })`);
    assert.equal(readFileSync(await result, "utf8"), "slow");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal((await env.inPopup(blank))?.pinned ?? null, pinned || null);
    if (pinned) await env.inPopup(`chrome.tabs.remove(${id})`);
  }
});
test("tabs downloading the same URL receive their own files", async () => {
  await tab("left");
  await tab("right");
  const before = count;
  const paths = lastJson(
    await session.js(
      `const a = left.playwright.waitForEvent("download"); const b = right.playwright.waitForEvent("download"); await left.playwright.getByRole("link", {name: "Download"}).click(); await right.playwright.getByRole("link", {name: "Download"}).click(); nodeRepl.write(JSON.stringify([await (await a).path(), await (await b).path()]));`,
    ),
  );
  assert.notEqual(paths[0], paths[1]);
  assert.equal(readFileSync(paths[0], "utf8"), `content ${before + 1}`);
  assert.equal(readFileSync(paths[1], "utf8"), `content ${before + 2}`);
});
test("download wait times out", async () => {
  await tab("idle");
  await assert.rejects(session.js('await (await idle.playwright.waitForEvent("download", {timeoutMs: 500})).path();'), /no download that completed in time/i);
});

// Holds chrome.downloads.search in the extension's service worker until `release()`, so that the user can
// act while the extension looks up a download that completed.
const holdDownloadSearch = () => env.holdCall("chrome.downloads.search", "true", { answered: true, timeoutMs: 15000 });
// A tab the user opens, shared with agents unless `share` is false, and bound in the session as `name`.
async function sharedUserTab(name, share = true) {
  const url = `${site.origin}/?${name}`;
  const { id } = await env.userTab(url);
  if (share) await env.share(id);
  await session.js(`const ${name} = await cua.getTab(${JSON.stringify(String(id))});`);
  return id;
}
test("stopping a share while its finished download is looked up withholds the file", async () => {
  const id = await sharedUserTab("stopped");
  const hold = await holdDownloadSearch();
  const refused = assert.rejects(download("stopped"), /stopped sharing/);
  await hold.held();
  await env.share(id, false);
  await hold.release();
  await refused;
});
test("a shared tab that closes while its finished download is looked up still hands it over", async () => {
  const id = await sharedUserTab("closing");
  const hold = await holdDownloadSearch();
  const result = download("closing");
  await hold.held();
  await env.inPopup(`chrome.tabs.remove(${id})`);
  await until(async () => !(await env.browser.pages()).some((page) => page.url.endsWith("/?closing")), { message: "the shared tab to close" });
  await hold.release();
  assert.match(readFileSync(await result, "utf8"), /^content \d+$/);
});

// Holds the read of `key` with which the extension checks whether the waiting session may have the file,
// answered with what storage held then, until the extension has heard of the user's change of it; so the
// change comes while access is checked, and its event finds no grant to end yet.
async function holdAccessCheck(area, key, change) {
  const hold = await env.holdCall(`chrome.storage.${area}.get`, `args[0] === ${JSON.stringify(key)} && stack.includes("proofOfAccess")`, { answered: true });
  const storage = await env.watchStorage();
  try {
    await hold.held();
    await change();
    await storage.seen(key);
  } finally {
    await hold.release();
    await storage.close();
  }
}
test("stopping a share while the download's access is checked withholds the file", async () => {
  const id = await sharedUserTab("stoppedWhileChecked");
  const refused = assert.rejects(download("stoppedWhileChecked", "Download", 8000), /no download that completed in time/);
  await holdAccessCheck("session", "sharedTabs", () => env.share(id, false));
  await refused;
});
test("switching off all tabs while the download's access is checked withholds the file", async (t) => {
  await env.setAccessMode("all-tabs");
  t.after(() => env.setAccessMode("agent-tabs"));
  await sharedUserTab("allTabsWhileChecked", false);
  const refused = assert.rejects(download("allTabsWhileChecked", "Download", 8000), /no download that completed in time/);
  await holdAccessCheck("local", "accessMode", () => env.setAccessMode("agent-tabs"));
  await refused;
});

test("a cancelled download wait ends at once and takes no file", async () => {
  // The session's first call starts the hub, which the client joins.
  await session.js("await cua.getState();");
  const client = await hubClient(env.port, env.stateDir);
  try {
    const { id: tabId } = await client.call("tabs.create", { url: site.origin });
    const started = Date.now();
    const refused = assert.rejects(client.call("downloads.wait", { tabId, timeoutMs: 20_000 }, { generation: 1 }), /cancelled/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await client.call("session.cancel", { before: 2 })).cancelled, 1);
    await refused;
    assert.ok(Date.now() - started < 5_000, "the wait ended with the cancel");
    // A wait of the newer generation gets the tab's next file.
    const next = client.call("downloads.wait", { tabId, timeoutMs: 15_000 }, { generation: 2 });
    await client.call("cdp", { tabId, method: "Runtime.evaluate", params: { expression: "document.querySelector('a[download]').click()" } });
    assert.match(readFileSync((await next).path, "utf8"), /^content \d+$/);
  } finally {
    client.close();
  }
});
