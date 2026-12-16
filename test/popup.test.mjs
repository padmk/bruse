import assert from "node:assert/strict";
import { test } from "node:test";
import { startEnvironment, startSite, until } from "./harness.mjs";

// A regular tab hides popup auto-sizing bugs. In Chrome for Testing a max-height
// based on 100vh locked the popup at its initial height even after Access opened.
test("toolbar popup follows the connection, grows for Access and offers one Stop per share", async (t) => {
  const site = await startSite({ "/": `<title>Report ${"W".repeat(500)}</title>` });
  t.after(() => site.close());
  const env = await startEnvironment();
  t.after(() => env.close());
  const { cdp, extensionId } = env.browser;
  const session = await env.session();
  await session.js("await cua.getState()");
  await cdp.send("Target.createTarget", { url: site.origin + "/" });
  const worker = await env.worker();
  try {
    await worker.evaluate("chrome.action.openPopup()");
    const url = `chrome-extension://${extensionId}/popup.html`;
    const popup = await until(async () => (await cdp.send("Target.getTargets")).targetInfos.find((target) => target.url === url), { message: "toolbar popup" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: popup.targetId, flatten: true });
    const read = async (expression) => {
      const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      assert.equal(exceptionDetails, undefined, exceptionDetails?.exception?.description);
      return result.value;
    };
    const wait = (expression) => until(() => read(expression), { message: expression });
    const click = (selector) => read(`document.querySelector('${selector}').click()`);
    await wait("document.querySelector('#mascot')?.dataset.mood === 'ready' && !document.querySelector('#share').disabled");
    const fits = "document.body.scrollWidth <= innerWidth && document.querySelector('.panels').scrollHeight <= document.querySelector('.panels').clientHeight";
    await wait(`${fits} && innerHeight >= document.body.offsetHeight - 1`);
    const collapsed = await read("innerHeight");
    assert.equal(await read("document.querySelector('#scope').textContent"), "Agent tabs + shared tabs");
    await click("summary");
    await wait(`innerHeight > ${collapsed} && ${fits}`);
    await click("#share");
    await wait("document.querySelector('#share').hidden && document.querySelectorAll('#shared button').length === 1");
    assert.match(await read("document.querySelector('#shared button').ariaLabel"), /^Stop sharing Report W{500}/);
    assert.ok(await read(fits));
    await click('[value="all-tabs"]');
    await wait("document.querySelector('#scope').textContent === 'All tabs' && document.querySelector('#sharing').hidden");
    await click('[value="agent-tabs"]');
    await wait("!!document.querySelector('#shared button')");
    await click("#shared button");
    await wait("!document.querySelector('#share').hidden && !document.querySelector('#shared button')");
    await click("#toggle");
    await wait("document.querySelector('#mascot').dataset.mood === 'paused' && !document.querySelector('#toggle').disabled");
    await click("#toggle");
    await wait("document.querySelector('#mascot').dataset.mood === 'ready'");
    await session.close();
    await wait("document.querySelector('#status').textContent === 'Offline'");
    const next = await env.session();
    await next.js("await cua.getState()");
    await wait("document.querySelector('#status').textContent === 'Connected'");
    await next.js(`const order=await cua.createBrowserTab('1','${site.origin}/')`);
    await wait("document.querySelector('#mascot').dataset.mood === 'working'");
    await next.js('await order.requestHandoff("review")');
    await wait("document.querySelector('#mascot').dataset.mood === 'waiting'");
    assert.ok(await read("document.querySelector('#requests button').textContent === 'Show tab'"));
    // A real tab switch can destroy the popup. Simulate a stale popup that
    // survives the switch and receives a click before it closes.
    await read("chrome.tabs.query = async () => [{ id: -1 }]");
    await click("#share");
    await wait("!!document.querySelector('#error').textContent || !!document.querySelector('#shared button')");
    assert.equal(await read("document.querySelectorAll('#shared button').length"), 0);
    assert.match(await read("document.querySelector('#error').textContent"), /tab changed/i);
  } finally {
    await worker.close();
  }
});

test("optional switches reflect permission refusals and removals", async (t) => {
  const env = await startEnvironment();
  t.after(() => env.close());
  // Avoid opening a native permission prompt. Read back the stored setting even
  // if the browser reports that a request completed but the grant did not stick.
  const states = await env.inPopup(`(async () => {
    await import("./popup.js");
    const granted = new Set();
    let approve = false;
    chrome.permissions.request = async ({ permissions: [name] }) => {
      if (approve) granted.add(name);
      return true;
    };
    chrome.permissions.contains = async ({ permissions: [name] }) => granted.has(name);
    chrome.permissions.remove = async ({ permissions: [name] }) => granted.delete(name);
    const results = [];
    for (const id of ["perm-history", "perm-bookmarks"]) {
      const box = document.getElementById(id);
      for (approve of [false, true, true]) {
        box.click();
        for (let i = 0; i < 50 && box.disabled; i++) await new Promise(resolve => setTimeout(resolve, 10));
        results.push([box.checked, box.disabled]);
      }
    }
    return results;
  })()`);
  const sequence = [[false, false], [true, false], [false, false]];
  assert.deepEqual(states, [...sequence, ...sequence]);
});
