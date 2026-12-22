import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { lastJson, startEnvironment, startSite } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

// A js call that times out or is cancelled loses its own code, not the REPL: earlier variables and tabs
// keep working, nothing of the stopped code runs on, and the agent is told to check what it had sent.

let env, site, session;
before(async () => {
  env = await startEnvironment();
  site = await startSite({ "/": `<title>Page</title><button onclick="document.body.dataset.clicks = Number(document.body.dataset.clicks ?? 0) + 1">Count</button>` });
  session = await env.session();
  await session.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(site.origin)}, { emit: false }); let steps = 0;`);
});
after(async () => {
  await env?.close();
  await site?.close();
});

const run = async (code, timeout_ms) => {
  const { result } = await session.request("tools/call", { name: "js", arguments: { code, timeout_ms } });
  return { isError: result.isError, text: result.content.map((item) => item.text ?? "").join("\n") };
};
const value = async (code) => lastJson(await session.js(`nodeRepl.write(JSON.stringify(${code}));`));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a call that times out keeps the REPL, and its loop runs no further", async () => {
  const { isError, text } = await run(`for (;;) { steps++; await tab.title(); await new Promise((resolve) => setTimeout(resolve, 20)); }`, 700);
  assert.equal(isError, true);
  assert.match(text, /The call timed out\. Its code was stopped.*Variables and tabs from earlier calls are kept/s);
  const [first, title] = await value("[steps, await tab.title()]");
  assert.equal(title, "Page");
  assert.ok(first > 0);
  await pause(300);
  assert.equal(await value("steps"), first);
});

test("a press cut off by the timeout is not said to have had no effect", async () => {
  const { text } = await run(`await tab.playwright.getByRole("button").click(); await tab.playwright.getByRole("button", { name: "Never there" }).click({ timeoutMs: 20000 });`, 6_000);
  assert.match(text, /may have taken effect: check the page before repeating/);
  assert.doesNotMatch(text, /no effect/);
  assert.equal(await value("await tab.playwright.evaluate(() => document.body.dataset.clicks)"), "1");
});

test("a cancelled call keeps the REPL too", async () => {
  const id = session.nextRequestId;
  session.request("tools/call", { name: "js", arguments: { code: "await new Promise((resolve) => setTimeout(resolve, 20000));" } }).catch(ignore("a cancelled call gets no reply"));
  await pause(300);
  session.notify("notifications/cancelled", { requestId: id });
  const { isError, text } = await run("nodeRepl.write(await tab.title());");
  assert.equal(isError, false, text);
  assert.match(text, /Page/);
  assert.match(text, /The previous call was cancelled\. .*are kept/s);
});

test("a stopped call ends its requests and the loops of earlier calls, and takes nothing from the next", async () => {
  await session.js(`let asked = 0, ticks = 0;
    const waiting = tab.playwright.waitForEvent("download", { timeoutMs: 60000 }); waiting.catch(() => {});
    (async () => { for (;;) { await tab.playwright.evaluate(() => { document.body.dataset.ticks = Number(document.body.dataset.ticks ?? 0) + 1; }); ticks++; await new Promise((resolve) => setTimeout(resolve, 20)); } })();`);
  const id = session.nextRequestId;
  session.request("tools/call", { name: "js", arguments: { timeout_ms: 2_000, code: `const { setTimeout: sleep } = await import("node:timers/promises");
    for (;;) { await fetch(${JSON.stringify(site.origin)}); asked++; await sleep(20); cua.help("tab"); }` } }).catch(ignore("a cancelled call gets no reply"));
  await pause(500);
  session.notify("notifications/cancelled", { requestId: id });
  await pause(200);
  const [asked, ticks] = await value("[asked, ticks]");
  assert.ok(asked > 0 && ticks > 0);
  // The stopped call's own timeout passes meanwhile.
  const { isError, text } = await run("await new Promise((resolve) => setTimeout(resolve, 2000)); nodeRepl.write(await tab.title());");
  assert.equal(isError, false, text);
  assert.match(text, /Page/);
  assert.doesNotMatch(text, /getByRole/, "the stopped call wrote into this one");
  assert.deepEqual(await value("[asked, ticks]"), [asked, ticks]);
  assert.match((await run("await (await waiting).path();", 3_000)).text, /cancelled when a js call was stopped/);
});

test("a call stuck in a loop that never yields is replaced and says so", async () => {
  const { text } = await run("const stuck = true; await null; for (;;) {}", 500);
  assert.match(text, /The REPL had to be restarted\. Its variables are gone/);
  await session.js(`const tab = await cua.getTab((await cua.listTabs({ emit: false }))[0].id, { emit: false });`);
});

test("a wait longer than its call fails with what it saw, before the call ends", async () => {
  for (const { wait, expected } of [
    { wait: 'waitForURL("**/never", { timeoutMs: 30000 })', expected: /URL did not match .*; the page is at http/ },
    { wait: "expectNavigation(async () => {})", expected: /No new page loaded within \d+ ms; the page is at http/ },
    { wait: 'waitForEvent("filechooser")', expected: /did not happen in time/ },
  ]) {
    const { isError, text } = await run(`await tab.playwright.${wait};`, 2_000);
    assert.equal(isError, true);
    assert.match(text, expected);
    assert.doesNotMatch(text, /timed out/, text);
  }
  const download = await run(`const { path } = await tab.playwright.waitForEvent("download"); await path();`, 2_000);
  assert.match(download.text, /has not finished within this call/);
});

test("a failure nobody awaited and an error that only sounds like a timeout reach the agent", async () => {
  const stray = await run(`Promise.reject(new Error("left alone")); await new Promise((resolve) => setTimeout(resolve, 50));`);
  assert.equal(stray.isError, false);
  assert.match(stray.text, /failed without being awaited: left alone/);
  const { text } = await run(`throw new Error("Script execution timed out after a while");`);
  assert.doesNotMatch(text, /The call timed out/);
});
