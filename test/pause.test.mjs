// The user's pause switch in the toolbar popup: agents are refused and detached until the user resumes.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hubClient, startEnvironment, until } from "./harness.mjs";
import { ignore } from "../browser/extension/shared.js";

const GRACE_MS = 2_000;
let env;
let site;
let session;
let accepted = 0;

before(async () => {
  env = await startEnvironment({ absentSessionGraceMs: GRACE_MS });
  site = await env.site({
    "/": "<title>Page</title><button>Press</button>",
    "/accepted": (_req, res) => {
      accepted++;
      res.writeHead(204).end();
    },
  });
  session = await env.session();
  // The session makes a call so that it runs the hub.
  await session.js("await cua.getState();");
});

after(async () => {
  await env?.close();
});

// Opens the extension's popup page as a tab and clicks its button, the way the user does.
const clickPopupButton = () =>
  env.inPopup(`import("./popup.js").then(async () => {
    const label = document.getElementById("toggle-label"), before = label.textContent;
    document.getElementById("toggle").click();
    while (label.textContent === before) await new Promise((resolve) => setTimeout(resolve, 10));
    return label.textContent;
  })`);

const agentTabAttached = async (url) => (await env.browser.pages()).find((page) => page.url === url)?.attached;

test("pausing refuses agent requests and detaches from tabs until resumed", async () => {
  const url = `${site.origin}/`;
  await session.js(`const tab = await cua.createBrowserTab("1", ${JSON.stringify(url)});`);
  assert.equal(await agentTabAttached(url), true, "the agent's tab is attached while in use");

  assert.equal(await clickPopupButton(), "Resume agents");
  await until(async () => (await agentTabAttached(url)) === false, { message: "the extension to detach from the agent's tab" });
  await assert.rejects(session.js("await tab.getAXState();"), /paused/);
  await assert.rejects(session.js(`await cua.createBrowserTab("1", ${JSON.stringify(`${url}?while-paused`)});`), /paused/);
  assert.ok(!(await env.browser.pages()).some((page) => page.url.includes("while-paused")), "no tab opens while paused");

  assert.equal(await clickPopupButton(), "Pause agents");
  assert.match(await session.js("await tab.getAXState({ disableDiffing: true });"), /button Press/);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const present = async (url) => (await env.browser.pages()).some((page) => page.url === url);
const setPaused = (paused) => env.inPopup(`import("./pause.js").then((pause) => pause.setPaused(${paused}))`);

test("a session that ends while paused keeps its tabs until the user resumes", async (t) => {
  const client = await hubClient(env.port, env.stateDir);
  t.after(() => client.close());
  const url = `${site.origin}/?ended-while-paused`;
  await client.call("tabs.create", { url });
  await setPaused(true);
  t.after(() => setPaused(false));
  await client.call("session.end");
  await sleep(1_000);
  assert.equal(await present(url), true, "the tab stays open while paused");
  await setPaused(false);
  await until(async () => !(await present(url)), { message: "the ended session's tab to close after resume" });
});

test("a session ended for its absence while paused that reconnects before the resume keeps its tabs", async (t) => {
  const url = `${site.origin}/?absent-then-back`;
  const first = await hubClient(env.port, env.stateDir);
  await first.call("tabs.create", { url });
  await setPaused(true);
  t.after(() => setPaused(false));
  first.close();
  // The end for its absence lands in the moment the pause starts (the extension read the pause state
  // just before); this records it the way that end does.
  await env.inPopup(`chrome.storage.local.get("agentState").then(({ agentState }) => chrome.storage.local.set({
    agentState: { ...agentState, pausedEnds: [...(agentState.pausedEnds ?? []), ${JSON.stringify(first.sessionId)}], absentEnds: [${JSON.stringify(first.sessionId)}] },
  }))`);
  const back = await hubClient(env.port, env.stateDir, { sessionId: first.sessionId });
  t.after(() => back.close());
  // Forgotten at the reconnect, not only passed over at the resume: a left entry would announce tabs to
  // close and could end the session when the service worker next starts.
  const recorded = `chrome.storage.local.get("agentState").then(({ agentState }) => [...(agentState.pausedEnds ?? []), ...(agentState.absentEnds ?? [])].includes(${JSON.stringify(first.sessionId)}))`;
  await until(async () => !(await env.inPopup(recorded)), { message: "the recorded end to be forgotten" });
  await setPaused(false);
  await sleep(1_500);
  assert.equal(await present(url), true, "the reconnected session's tab stays open after resume");
});

// Holds the first call of chrome.storage.local[method] by the extension's end of a session
// (endSessionNow) for which `holds`, an expression of the call's arguments `args`, is true, until
// `release()`; so that the user and the hub can act while the extension ends a session.
const holdSessionEnd = (t, method, holds) => env.holdCall(`chrome.storage.local.${method}`, `(${holds}) && stack.includes("endSessionNow")`, { t, timeoutMs: GRACE_MS + 15_000 });

test("a session whose end is under way when the user pauses keeps its tabs until the user resumes", async (t) => {
  const client = await hubClient(env.port, env.stateDir);
  t.after(() => client.close());
  const url = `${site.origin}/?pause-during-end`;
  const tab = await client.call("tabs.create", { url });
  // Holds the write that forgets this session's tab, the last step before the extension closes it.
  const hold = await holdSessionEnd(t, "set", `args[0].agentState && !args[0].agentState.tabs[${tab.id}]`);
  const ending = client.call("session.end");
  await hold.held();
  await setPaused(true);
  t.after(() => setPaused(false));
  await hold.release();
  await ending;
  await sleep(1_000);
  assert.equal(await present(url), true, "the tab stays open while paused");
  await setPaused(false);
  await until(async () => !(await present(url)), { message: "the ended session's tab to close after resume" });
});

test("a tab that the agent is closing when the user pauses stays open", async (t) => {
  const client = await hubClient(env.port, env.stateDir);
  t.after(() => client.close());
  const url = `${site.origin}/?close-during-pause`;
  const tab = await client.call("tabs.create", { url });
  // Holds the check of the session's ownership, after the request passed the check for a pause.
  const hold = await env.holdCall("chrome.storage.local.get", `args[0] === "agentState" && stack.includes("tabs.close")`, { t });
  const refused = assert.rejects(client.call("tabs.close", { tabId: tab.id }), /paused/);
  await hold.held();
  await setPaused(true);
  t.after(() => setPaused(false));
  await hold.release();
  await refused;
  await sleep(500);
  assert.equal(await present(url), true, "the tab stays open while paused");
  assert.equal(await agentTabAttached(url), false, "no debugger stays attached while paused");
});

test("a tab that the agent is closing when the user pauses gets no answer to a dialog", async (t) => {
  const client = await hubClient(env.port, env.stateDir);
  t.after(() => client.close());
  const url = `${site.origin}/?dialog-during-pause`;
  const tab = await client.call("tabs.create", { url });
  // Holds the removal, after the close passed its last check.
  const hold = await env.holdCall("chrome.tabs.remove", `args[0] === ${tab.id}`, { t });
  const closing = client.call("tabs.close", { tabId: tab.id }).catch(ignore("the test looks at the dialog, not at how the close ends"));
  await hold.held();
  await setPaused(true);
  t.after(() => setPaused(false));
  // The page asks for a confirmation while its tab is being closed; accepting it would act on the page.
  const { cdp } = env.browser;
  const { targetId } = (await env.browser.pages()).find((page) => page.url === url);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Runtime.evaluate", { expression: `setTimeout(() => confirm("Delete?") && fetch("/accepted"), 0)` }, sessionId);
  await sleep(1_000);
  assert.equal(accepted, 0, "the dialog was accepted while agents were paused");
  await cdp.send("Target.detachFromTarget", { sessionId });
  await hold.release();
  await closing;
});

test("a session ended for its absence while paused that is reported live as the user resumes keeps its tabs", async (t) => {
  const url = `${site.origin}/?absent-back-at-resume`;
  const first = await hubClient(env.port, env.stateDir);
  await first.call("tabs.create", { url });
  await setPaused(true);
  t.after(() => setPaused(false));
  first.close();
  // Recorded the way an end for its absence does in the moment the pause starts (see above).
  await env.inPopup(`chrome.storage.local.get("agentState").then(({ agentState }) => chrome.storage.local.set({
    agentState: { ...agentState, pausedEnds: [...(agentState.pausedEnds ?? []), ${JSON.stringify(first.sessionId)}], absentEnds: [${JSON.stringify(first.sessionId)}] },
  }))`);
  // Holds the read with which the resume starts ending the session.
  const hold = await env.holdCall("chrome.storage.local.get", `args[0] === "agentState" && stack.includes("endPausedEnds")`, { t });
  await setPaused(false);
  await hold.held();
  const back = await hubClient(env.port, env.stateDir, { sessionId: first.sessionId });
  t.after(() => back.close());
  await sleep(1_000);
  await hold.release();
  await sleep(1_500);
  assert.equal(await present(url), true, "the reconnected session's tab stays open after resume");
});

test("pausing ends a download wait in progress", async (t) => {
  const client = await hubClient(env.port, env.stateDir);
  t.after(() => client.close());
  const tab = await client.call("tabs.create", { url: `${site.origin}/?download-wait` });
  const refused = assert.rejects(client.call("downloads.wait", { tabId: tab.id, timeoutMs: 10_000 }), /paused/);
  await sleep(500);
  await setPaused(true);
  t.after(() => setPaused(false));
  await refused;
});

test("extension.reload is refused while paused", async (t) => {
  const client = await hubClient(env.port, env.stateDir);
  t.after(() => client.close());
  await setPaused(true);
  t.after(() => setPaused(false));
  await assert.rejects(client.call("extension.reload"), /paused/);
});

// Kills the hub's session; the session it starts is the hub afterwards.
let nextHub;
test("a session that vanishes from the live report while paused keeps its tabs until the user resumes", async (t) => {
  const url = `${site.origin}/?vanished-while-paused`;
  await session.js(`await cua.createBrowserTab("1", ${JSON.stringify(url)});`);
  const other = (nextHub = await env.session());
  await other.js("await cua.getState();");
  await setPaused(true);
  t.after(() => setPaused(false));
  // The other session becomes the hub and reports only itself.
  session.kill();
  await sleep(GRACE_MS + 5_000);
  assert.equal(await present(url), true, "the tab stays open while paused");
  await setPaused(false);
  await until(async () => !(await present(url)), { timeoutMs: GRACE_MS + 30_000, message: "the vanished session's tab to close after resume" });
});

// Kills the hub.
test("a session that reconnects while its end for its absence is under way and the user pauses keeps its tabs", async (t) => {
  const url = `${site.origin}/?absent-pause-back`;
  const first = await hubClient(env.port, env.stateDir);
  await first.call("tabs.create", { url });
  const next = await env.session();
  await next.js("await cua.getState();");
  const killed = nextHub;
  nextHub = next;
  const hold = await holdSessionEnd(t, "get", `args[0] === "agentState"`);
  // The next session becomes the hub and reports only itself, so the first one is absent.
  killed.kill();
  // The grace period passes while agents run, so the extension starts ending the session.
  await hold.held();
  await setPaused(true);
  t.after(() => setPaused(false));
  const back = await hubClient(env.port, env.stateDir, { sessionId: first.sessionId });
  t.after(() => back.close());
  await sleep(1_000);
  await hold.release();
  await sleep(1_000);
  await setPaused(false);
  await sleep(1_500);
  assert.equal(await present(url), true, "the reconnected session's tab stays open after resume");
});

// Runs last: it kills the hub.
test("a session reported live again while its end for its absence is saved keeps its tabs", async (t) => {
  const url = `${site.origin}/?absent-back-after-save`;
  // A client of the hub, which ends no session when the hub is killed.
  const first = await hubClient(env.port, env.stateDir);
  const tab = await first.call("tabs.create", { url });
  const next = await env.session();
  await next.js("await cua.getState();");
  // Holds the write that forgets the session's tab, after the end checked for a newer report.
  const hold = await holdSessionEnd(t, "set", `args[0].agentState && !args[0].agentState.tabs[${tab.id}]`);
  // The next session becomes the hub and reports only itself, so the first one is absent.
  nextHub.kill();
  await hold.held();
  const back = await hubClient(env.port, env.stateDir, { sessionId: first.sessionId });
  t.after(() => back.close());
  await sleep(1_000);
  await hold.release();
  await sleep(1_500);
  assert.equal(await present(url), true, "the returned session's tab stays open");
  assert.ok(String(tab.id) in (await back.call("tabs.agent")), "the tab is still the session's");
});
