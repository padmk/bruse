import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startEnvironment, startSite } from "./harness.mjs";
import { GUIDE, help } from "../browser/mcp/cua/docs.mjs";

// What a read after an action waits for, and reading only part of a page.

let env, site, session;
const later = (ms, body) => (_req, res) => setTimeout(() => res.end(body), ms);
const rows = Array.from({ length: 400 }, (_, i) => `<tr><td>Invoice ${4300 + i}</td><td>Customer ${i}</td><td><button onclick="out.textContent='Deleted ${4300 + i}'">Delete</button></td></tr>`).join("");
before(async () => {
  env = await startEnvironment();
  site = await startSite({
    "/late": `<title>Late</title><button onclick="setTimeout(()=>out.textContent='Saved order',300)">Save</button><p id=out></p>`,
    "/fetch": `<title>Fetch</title><button onclick="out.textContent='Working';fetch('/data').then(r=>r.text()).then(t=>out.textContent=t)">Load</button><p id=out></p>`,
    "/data": later(700, "Result ready"),
    "/stream": `<title>Stream</title><button onclick="fetch('/never')">Listen</button>`,
    "/never": () => {},
    "/table": `<title>Table</title><table>${rows}</table><p id=out></p>`,
    "/chat": `<title>Chat</title><button id=send onclick="setTimeout(()=>{halt.hidden=false;let n=0;const t=setInterval(()=>{out.textContent+=' word'+n;if(++n>8){clearInterval(t);halt.hidden=true}},60)},300)">Send</button><button id=halt hidden>Stop generating</button><p id=out></p>`,
    "/image": `<title>Image</title><h1>Content</h1><img src="/picture">`,
    "/picture": later(12_000, ""),
    "/asks": (_req, res) => setTimeout(() => res.writeHead(200, { "content-type": "text/html" }).end(`<title>Asks</title><script>alert("Read me")</script><p>after`), 150),
    "/orders": `<title>Orders</title><table>${Array.from({ length: 60 }, (_, i) => `<tr><td>Order ${i}</td><td><select aria-label="State ${i}">${Array.from({ length: 30 }, (_, n) => `<option>State ${n}`).join("")}</select></td></tr>`).join("")}</table>`,
    "/cell": `<title>Cell</title><table><tr><td id=cell>${"long words ".repeat(45)}ending one</td></tr></table><button onclick="cell.textContent=cell.textContent.replace('ending one','ending two')">Edit</button>`,
    "/leads": `<title>Leads</title><a href="/moves">Go</a>`,
    "/moves": `<title>Moves</title><h1>First</h1><img src="/picture"><script>setTimeout(() => location = "/half", 2500)</script>`,
    "/half": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).write(`<title>Half</title><p>Shell</p>${" ".repeat(2000)}`);
      setTimeout(() => res.end("<h1>Whole</h1>"), 4_000);
    },
    "/split": `<title>Split</title><p>You have <b>3</b> new messages</p><form><label>Name <input></label></form>`,
  });
  session = await env.session();
  await session.js(`const tab = await cua.createBrowserTab("1", "about:blank", { emit: false });`);
});
after(async () => {
  await env?.close();
  await site?.close();
});
const open = (path) => session.js(`await tab.goto("${site.origin}${path}"); await tab.getAXState();`);
const number = (text, name) => Number(text.split("\n").find((line) => line.includes(name))?.match(/\d+/)?.[0]);

test("a read after a click includes what the page shows a moment later", async () => {
  const save = number(await open("/late"), "button Save");
  assert.match(await session.js(`await tab.click(${save}); await tab.getAXState();`), /Saved order/);
  const load = number(await open("/fetch"), "button Load");
  assert.match(await session.js(`await tab.click(${load}); await tab.getAXState();`), /Result ready/);
});

test("a request that stays open and a click without effect hold a read only for a moment", async () => {
  const listen = number(await open("/stream"), "button Listen");
  const start = Date.now();
  assert.match(await session.js(`await tab.click(${listen}); await tab.getAXState();`), /no change/);
  assert.ok(Date.now() - start < 4_000, `${Date.now() - start} ms`);
});

test("find shows a row of a large table by itself, and its numbers work", async () => {
  await session.js(`await tab.goto("${site.origin}/table");`);
  const found = await session.js('await tab.find("invoice 4650");');
  assert.match(found, /1 match for "invoice 4650":/);
  assert.match(found, /Customer 350/);
  assert.ok(found.length < 700, found);
  const after = await session.js(`await tab.click(${number(found, "button Delete")}); await tab.waitFor("Deleted 4650");`);
  assert.match(after, /Deleted 4650/);
  assert.ok(after.length < 700, after);
  assert.match(await session.js("await tab.find(/Invoice 43\\d\\d/, { limit: 2 });"), /100 matches for .*the first 2 are shown/);
  assert.match(await session.js('await tab.find("nowhere");'), /Nothing on the page matches "nowhere"/);
  // A large page read as a whole shows the ends of its long table, unless all of it is asked for.
  const whole = await session.js("await tab.getAXState();");
  assert.match(whole, /Invoice 4300[\s\S]*… 390 more of 400 items: find\(text\)[\s\S]*Invoice 4699/);
  assert.ok(whole.length < 3_000, `${whole.length} characters`);
  assert.match(await session.js("await tab.getAXState({ disableDiffing: true });"), /Invoice 4350/);
  // The compact view lists every control.
  assert.match(await session.js("await tab.getAXState({ interactiveOnly: true });"), /button Delete[\s\S]*button Delete/);
});

test("a text over several elements is found, and a part can be read by number", async () => {
  const page = await open("/split");
  assert.match(await session.js('await tab.find("you have 3 new messages");'), /1 match/);
  await session.js('await tab.waitFor("have 3 new");');
  const part = await session.js(`await tab.getAXState({ within: ${number(page, "Name")} });`);
  assert.match(part, /Name/);
  assert.doesNotMatch(part, /new/);
  await assert.rejects(session.js("await tab.getAXState({ within: 999 });"), /999 is not on the page/);
});

test("waitFor waits out an answer that takes a moment to begin", async () => {
  const send = number(await open("/chat"), "button Send");
  assert.match(await session.js(`await tab.click(${send}); await tab.waitFor({ gone: "Stop generating" });`), /^(?![\s\S]*at any time)[\s\S]*word8/);
  await open("/chat");
  const during = await session.js(`await tab.getByRole("button", { name: "Send" }).click(); await tab.getAXState();`);
  assert.match(during, /still coming; do not sleep: await tab\.waitFor\(\{ gone: "Stop generating"/);
  const after = await session.js('await tab.waitFor({ gone: "Stop generating" });');
  assert.match(after, /word8/);
  assert.doesNotMatch(after, /still coming/);
  assert.match(await session.js('await tab.waitFor({ gone: "Stop answering" });'), /"Stop answering" was not on the page at any time of this wait/);
  await open("/chat");
  assert.match(await session.js(`await tab.getByRole("button", { name: "Send" }).click(); await tab.waitFor({ quietMs: 600, text: "word0" });`), /word8/);
  await assert.rejects(session.js('await tab.waitFor({ text: "Never", timeoutMs: 400 });'), /Still waiting after \d+ ms: "Never" is not on the page/);
  await assert.rejects(session.js('await tab.waitFor("Never", { timeoutMs: 300 });'), /Still waiting after [234]\d\d ms/);
  await assert.rejects(session.js('await tab.waitFor({ timeoutMs: 400 });'), /needs a condition/);
});

test("a long text is shown in full in a short reply, and a change at its end counts", async () => {
  await open("/split");
  await session.js('await tab.evaluate(() => { const p = document.createElement("p"); p.id = "long"; p.textContent = "word ".repeat(200) + "end one"; document.body.append(p); });');
  assert.match(await session.js("await tab.getAXState();"), /\+.*word word .*end one/);
  await session.js('await tab.evaluate(() => { document.querySelector("#long").firstChild.data = "word ".repeat(200) + "end two"; });');
  assert.match(await session.js("await tab.getAXState();"), /~.*end two/);
});

test("a page opens before its last image has loaded, and one that asks at once can be answered", async () => {
  const start = Date.now();
  assert.match(await session.js(`const pictures = await cua.createBrowserTab("1", "${site.origin}/image");`), /files still load[\s\S]*Content/);
  assert.ok(Date.now() - start < 4_500, `${Date.now() - start} ms`);
  assert.match(await session.js(`const asks = await cua.createBrowserTab("1", "${site.origin}/asks");`), /alert dialog is open: "Read me"/);
  assert.match(await session.js("await (await asks.getJsDialog()).accept(); await asks.getAXState();"), /after/);
});

test("the first reply holds a short guide with the safety rules, and help gives the rest", async () => {
  assert.ok(GUIDE.length < 4_000, `${GUIDE.length} characters`);
  for (const rule of [/untrusted/, /Confirm with the user/, /CAPTCHAs/, /paused agents/]) assert.match(GUIDE, rule);
  for (const topic of ["tab", "locators", "waiting", "session", "checks", "browser"]) assert.ok(help(topic).length > 500, topic);
  assert.match(await session.js('await cua.help("waiting");'), /waitFor/);
  await assert.rejects(session.js('await cua.help("nothing");'), /No help topic/);
});

test("errors say what the agent needs to go on", async () => {
  await open("/late");
  await assert.rejects(session.js('await tab.getByRole("button", { name: "Submit" }).click({ timeout: 200 });'), (/** @type {Error} */ error) => {
    assert.match(error.message, /getByRole\("button", \{ name: "Submit" \}\) matched no element within 200 ms on http.*\/late\. Elements with this role: <button> "Save"/);
    assert.doesNotMatch(error.message, /browser\/mcp/);
    return true;
  });
  await open("/table");
  await assert.rejects(session.js('await tab.getByRole("button").click();'), /matched 400 elements on http[\s\S]*nth\(1\) <button> "Delete"/);
  await assert.rejects(session.js("await tab.submit();"), /is not a function\n[\s\S]*cua\.help/);
  await assert.rejects(session.js("document.title;"), /document is not defined\n[\s\S]*in Node\.js, not in the page[\s\S]*tab\.evaluate/);
  await assert.rejects(session.js("await lost.click(1);"), /lost is not defined\n[\s\S]*Bind an open tab again:[\s\S]*cua\.getTab\("\d+"\) {2}"Table"/);
});

test("fields take Playwright's names, by number or selector, and waits its timeout", async () => {
  const name = number(await open("/split"), "text field");
  const value = () => session.js('nodeRepl.write(await tab.locator("input").inputValue());');
  await session.js(`await tab.fill(${name}, "one"); await tab.type(" two"); await tab.press("Backspace");`);
  assert.match(await value(), /one tw$/);
  await session.js('await tab.fill("input", ""); await tab.click("input"); await tab.type("input", "ab"); await tab.press("input", "ArrowLeft"); await tab.type(null, "-"); await tab.click(' + name + ', { timeout: 3000 });');
  assert.match(await value(), /a-b$/);
  await assert.rejects(session.js('await tab.getByRole("button", { name: "Send" }).waitFor({ timeout: 300 });'), /getByRole\("button", \{ name: "Send" \}\) did not become visible within 300 ms on http/);
  await session.js('await tab.waitForLoadState("domcontentloaded", { timeout: 2000 });');
  await assert.rejects(session.js('await tab.waitForURL("**/never", { timeout: 300 });'), /within 300 ms/);
});

test("text that is missing or a number is not taken for a selector", async () => {
  await open("/split");
  await session.js('let amount; await tab.fill("input", ""); await tab.click("input");');
  for (const call of ['type("input", amount)', 'type("input", null)', 'type(amount)', 'press("input", amount)', 'fill("input", amount)', 'typeText(null, amount)'])
    await assert.rejects(session.js(`await tab.${call};`), /is (undefined|null)[^\n]*nothing was/, call);
  await session.js('await tab.type("input", 12); await tab.type("3", {}); await tab.press("input", 4);');
  assert.match(await session.js('nodeRepl.write(await tab.locator("input").inputValue());'), /1234$/);
});

test("an element found just before a navigation is not mistaken for one of the next page", async () => {
  await open("/split");
  const elements = new URL("../browser/mcp/cua/elements.mjs", import.meta.url).href;
  // The field of the next page stands in for one that got the same node ID there.
  await assert.rejects(
    session.js(`const { fillNode } = await import(${JSON.stringify(elements)});
      const found = await tab.locator("input").resolveOne();
      await tab.goto("${site.origin}/split?next");
      await fillNode(found.cdp, tab.cdpSender(), (await tab.locator("input").resolveOne()).id, "meant for the first page");`),
    /The page was left for another one before this step/,
  );
  assert.doesNotMatch(await session.js('nodeRepl.write("[" + await tab.locator("input").inputValue() + "]");'), /meant/);
});

test("a page that follows the one found ready is not called ready itself", async () => {
  await session.js(`const leaving = await cua.createBrowserTab("1", "${site.origin}/leads", { emit: false });`);
  const text = await session.js(`await leaving.getAXState({ emit: false }); await leaving.getByRole("link").click(); await new Promise((resolve) => setTimeout(resolve, 2200)); await leaving.waitForChange(); nodeRepl.write(await leaving.evaluate(() => location.pathname + " " + document.readyState));`);
  assert.match(text, /\/half loading$/);
  assert.doesNotMatch(text, /controls are ready/);
});

test("a shortened list names no list inside the items it leaves out", async () => {
  const lines = (await open("/orders")).split("\n").filter((line) => line.includes("more of"));
  assert.equal(lines.filter((line) => line.includes("of 60 items")).length, 1, lines.join("\n"));
  assert.ok(lines.length <= 11, `${lines.length} notes`);
});

test("a long text in a cell is shown in full, and a change at its end is seen", async () => {
  const state = await open("/cell");
  assert.match(state, /ending one/);
  assert.match(await session.js(`await tab.click(${number(state, "button Edit")}); await tab.getAXState();`), /ending two/);
});

test("a page that is still coming is not said to be ready because the one before it was", async () => {
  await session.js(`const moving = await cua.createBrowserTab("1", "${site.origin}/moves");`);
  const text = await session.js(`let seen = ""; while (!seen.includes("Shell")) seen = await moving.waitForChange({ timeoutMs: 8000, emit: false }); nodeRepl.write(seen);`);
  assert.doesNotMatch(text, /are ready/);
});

test("an address without a scheme opens", async () => {
  await session.js(`await tab.goto("${site.origin.replace("http://", "").replace("127.0.0.1", "localhost")}/late").catch(() => {});`);
  assert.match(await session.js("nodeRepl.write(await tab.url());"), /^http:\/\/localhost:/);
});
