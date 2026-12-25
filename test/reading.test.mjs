import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ignore } from "../browser/extension/shared.js";
import { startEnvironment } from "./harness.mjs";
import { withScheme } from "../browser/mcp/cua/tab.mjs";
import { GUIDE, help } from "../browser/mcp/cua/docs.mjs";

// What a read after an action waits for, and reading only part of a page.

let env, site, session;
let loads = 0;
const later = (ms, body) => (_req, res) => setTimeout(() => res.end(body), ms);
const rows = Array.from({ length: 400 }, (_, i) => `<tr><td>Invoice ${4300 + i}</td><td>Customer ${i}</td><td><button onclick="out.textContent='Deleted ${4300 + i}'">Delete</button></td></tr>`).join("");
before(async () => {
  env = await startEnvironment();
  site = await env.site({
    "/late": `<title>Late</title><button onclick="setTimeout(()=>out.textContent='Saved order',300)">Save</button><p id=out></p>`,
    "/menu": `<title>Menu</title><button id=menu onmouseenter="setTimeout(()=>out.textContent='Menu open',300)">Menu</button><p id=out></p><p style="margin-top:300px">End</p>`,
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
    "/leaving": `<title>Leaving</title><h1>Old page</h1><a href="/arrived">Go</a><button onclick="setTimeout(() => location = '/arrived', 300)">Later</button><button onclick="setTimeout(() => location = '/arrived', 10)">Soon</button><img src="/picture">`,
    "/arrived": (_req, res) => setTimeout(() => res.writeHead(200, { "content-type": "text/html" }).end(`<title>Arrived</title><h1>New page</h1>`), 900),
    "/reloads": (_req, res) => setTimeout(() => res.writeHead(200, { "content-type": "text/html" }).end(`<title>Reloads</title><h1>Load ${++loads}</h1><img src="/picture">`), 900),
    "/filter": `<title>Filter</title><h1>Invoices</h1><button onclick="fetch('/data').then(r=>r.text()).then(t=>out.textContent=t)">Apply</button><button onclick="setTimeout(()=>fetch('/slow').then(r=>r.text()).then(t=>out.textContent=t),300)">Search</button><p id=out></p>`,
    "/slow": later(1_000, "Late result"),
    "/article": `<title>Article</title><nav><a href="/arrived">Home</a> <a href="#part7">Part seven</a></nav><main>${Array.from({ length: 18 }, (_, i) => `<section aria-label="Part ${i}"><h2 id=part${i}>Heading ${i}</h2>${Array.from({ length: 12 }, (_, n) => `<p>Sentence ${i}.${n} tells of <a href="/wiki/%C5%81%C3%B3d%C5%BA?part=${i}&n=${n}">topic ${i}.${n}</a> at length</p>`).join("")}${i === 12 ? "<label>Comment <input></label>" : ""}</section>`).join("")}</main><footer><button onclick="out.textContent='Sent'">Send feedback</button><p id=out></p></footer>`,
    "/cards": `<title>Cards</title><p>Read <a href="/guide">the guide</a> before you order.</p>
      <table><tr><th>Name</th><th>Size</th></tr><tr><td><a href="/notes">notes.txt</a></td><td>2 KB</td></tr><tr><td>Amount</td><td><input aria-label="Amount"></td></tr></table>
      <article><a href="/lamp"><img src="data:," alt="Blue lamp"></a><h3><a href="/lamp">Blue lamp</a></h3><p>£20</p><button onclick="document.body.insertAdjacentHTML('beforeend', '<p>Added <a href=/basket>Basket</a> now</p>')">Add</button></article>
      <select aria-label="Size"><option>S<option selected>M<option disabled>L</select>
      <dl><dt>order_all(items)</dt><dd><p>Orders everything at once.</p><p>Added in version 3.</p></dd></dl>`,
    "/menus": `<title>Menus</title>${["header", "main", "footer"].map((tag) => `<${tag}>${tag === "main" ? "<h1>Between</h1><label><input type=radio name=size> Small</label><p>One</p>" : `<nav aria-label=Site>${Array.from({ length: 12 }, (_, i) => `<a href="/part${i}">Part number ${i}</a>`).join(" ")}<input aria-label="Search"></nav><nav aria-label="Pages of a table">${Array.from({ length: 9 }, (_, i) => `<a href="/page${i}">Page number ${i}</a>`).join(" ")}<button>Next</button></nav>`}</${tag}>`).join("")}`,
    "/workers": `<title>Workers</title><p>Ready</p><script>new Worker("/worker.js"); new SharedWorker("/worker.js?shared");</script>`,
    "/worker.js": (_req, res) => res.writeHead(200, { "content-type": "text/javascript" }).end("self.ready = true;"),
    "/links": `<title>Links</title><a href="/wiki/%C5%81%C3%B3d%C5%BA?a=b%20c">City</a> <a href="#below">Below</a> <a href="/named" title="Search the site [ctrl-option-f]">Search</a><button id=go><span><span>Go</span> <span>on</span></span></button>`,
    "/rows": `<title>Rows</title><table role=grid><tr><th>One</th><th>Two</th><th>Three</th></tr><tr tabindex=0 aria-selected=true><td>Alice</td><td></td><td>5</td></tr><tr><td></td><td>7</td><td></td></tr></table>
      <ul><li>Home <a href="#">Edit</a> Work <a href="#">Edit</a></li><li><a href="javascript:void(0)">Reply all</a> <a href="javascript:void(0)">Reply</a></li><li><a href="/x">Remove card</a> <a href="/x">Remove</a></li><li>${Array.from({ length: 120 }, (_, i) => `<a href="/tag${i}">tag ${i}</a>`).join(" ")} needle here</li></ul>`,
    "/steps": `<title>Steps</title><button onclick="let n=0;const t=setInterval(()=>{out.textContent=++n>3?'All done':'Step '+n;if(n>3)clearInterval(t)},45)">Run</button><p id=out>none</p>`,
    "/search": `<title>Search</title>${Array.from({ length: 20 }, (_, i) => `<input aria-label="Field ${i}">`).join("")}<main>${Array.from({ length: 260 }, (_, i) => `<p>Old sentence number ${i} of the page</p>`).join("")}</main><button onclick="document.querySelectorAll('main p')[130].insertAdjacentHTML('afterend', '<div role=alert>Search stopped: quota used up</div>' + Array.from({ length: 150 }, (_, i) => '<p>Result ' + i + ' found with some more words</p>').join(''))">More</button>`,
    "/states": `<title>States</title><h2><button disabled aria-expanded="false">Billing</button></h2><p><a href="/same">Report</a> or <a href="/same" aria-disabled="true">Report</a> or <a href="/same">Report</a></p>`,
    "/shift": `<title>Shift</title><table><tr><th>One</th><th>Two</th><th>Three</th></tr><tr><td>first</td><td id=empty></td><td>last</td></tr><tr><td>own</td><td></td><td>5</td><td><input aria-label="Note"></td></tr></table><button onclick="for (const cell of document.querySelectorAll('td:empty')) cell.nextSibling.after(cell)">Shift</button>`,
    "/opens": `<title>Opens</title><a href="/split" target="_blank">Details</a><button onclick="setTimeout(()=>out.textContent='Saved order',450)">Save</button><p id=out></p>`,
    "/split": `<title>Split</title><p>You have <b>3</b> new messages</p><form><label>Name <input></label></form>`,
  });
  session = await env.session();
  await session.js(`const tab = await cua.createBrowserTab("1", "about:blank", { emit: false });`);
});
after(async () => {
  await env?.close();
});
const open = (path) => session.js(`await tab.goto("${site.origin}${path}"); await tab.getAXState();`);
const number = (text, name) => Number(text.split("\n").find((line) => line.includes(name))?.match(/\d+/)?.[0]);

test("a read after a click includes what the page shows a moment later", async () => {
  const save = number(await open("/late"), "button Save");
  assert.match(await session.js(`await tab.click(${save}); await tab.getAXState();`), /Saved order/);
  const load = number(await open("/fetch"), "button Load");
  assert.match(await session.js(`await tab.click(${load}); await tab.getAXState();`), /Result ready/);
});

test("a read after a hover includes a menu that opens a moment later, whatever names the element", async () => {
  for (const hover of ["tab.hover(NUMBER)", "tab.hover('#menu')", "tab.locator('#menu').hover()"]) {
    const menu = number(await open("/menu"), "button Menu");
    assert.match(await session.js(`await ${hover.replace("NUMBER", String(menu))}; await tab.getAXState();`), /Menu open/, hover);
  }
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
  const after = await session.js(`await tab.click(${found.match(/\[(\d+) button Delete\]/)?.[1]}); await tab.waitFor("Deleted 4650");`);
  assert.match(after, /Deleted 4650/);
  assert.ok(after.length < 700, after);
  assert.match(await session.js("await tab.find(/Invoice 43\\d\\d/, { limit: 2 });"), /100 matches for .*the first 2 are shown/);
  assert.match(await session.js('await tab.find("nowhere");'), /Nothing on the page matches "nowhere"/);
  // A large page read as a whole shows the ends of its long table, unless all of it is asked for.
  const whole = await session.js("await tab.getAXState();");
  assert.match(whole, /Invoice 4300[\s\S]*… 390 more of 400 items within \d+\n[\s\S]*Invoice 4699[\s\S]*find\(text\) shows/);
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
  // Subsequent reads on the same already-usable document do not wait for load again.
  const secondRead = await session.js(`let loadWaits = 0; const origWait = pictures.waitUntilUsable.bind(pictures); pictures.waitUntilUsable = (...a) => { loadWaits++; return origWait(...a); }; await pictures.getAXState({ emit: false }); nodeRepl.write(String(loadWaits));`);
  assert.equal(secondRead, "0");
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
  assert.match(text, /\/half (?:loading|complete)\nNotifications:\n- This call slept for a fixed time[^\n]*$/);
  assert.doesNotMatch(await session.js("await new Promise((resolve) => setTimeout(resolve, 1_000));"), /slept/);
  assert.doesNotMatch(text, /controls are ready/);
});

test("a shortened list names no list inside the items it leaves out", async () => {
  const lines = (await open("/orders")).split("\n").filter((line) => line.includes("more of"));
  assert.equal(lines.filter((line) => line.includes("of 60 items")).length, 1, lines.join("\n"));
  assert.ok(lines.length <= 11, `${lines.length} notes`);
});

test("a long page is folded to its outline, and what it leaves out is one call away", async () => {
  const text = await open("/article");
  const tree = text.slice(text.indexOf("AXWebArea"));
  assert.ok(tree.length < 10_000, `${tree.length} characters`);
  // The controls around the content and the field in the middle of it stay; the addresses go.
  for (const part of [/link Home\n/, /link Part seven\n/, /region Part 0\n/, /region Part 17\n/, /text field \(settable\) Comment/, /button Send feedback/, /find\(text\) shows/]) assert.match(tree, part);
  assert.doesNotMatch(tree, /Sentence 12\.6|Value: \/wiki/);
  assert.ok((tree.match(/more within/g) ?? []).length > 5, tree);
  const [, count, region] = tree.match(/… (\d+) more within (\d+)/) ?? assert.fail(tree);
  const whole = await session.js(`await tab.getAXState({ within: ${region} });`);
  assert.ok(whole.split("\n").length > Number(count), whole);
  assert.match(whole, /link topic \d+\.\d+, Value: \/wiki\/Łódź\?part=/);
  assert.match(await session.js('await tab.find("Sentence 12.6");'), /1 match[\s\S]*topic 12\.6/);
  // The next read compares with the whole page, not with the outline.
  const send = await session.js(`await tab.click(${number(tree, "button Send feedback")}); await tab.getAXState();`);
  assert.match(send, /\+\s+\d+ text Sent/);
  assert.ok(send.length < 1_000, send);
  assert.match(await session.js("await tab.getAXState({ disableDiffing: true });"), /Sentence 12\.6[\s\S]*Value: \/wiki/);
});

test("waitFor on a page the agent has not seen shows only the parts with the text", async () => {
  await open("/split");
  const found = await session.js(`await tab.goto("${site.origin}/article"); await tab.waitFor("Sentence 17.5");`);
  assert.match(found, /1 match[\s\S]*link topic 17\.5/);
  assert.ok(found.length < 1_500, `${found.length} characters`);
});

test("a paragraph, a row, a card and a closed list are one line each, with the numbers of their controls", async () => {
  const text = await open("/cards");
  assert.match(text, /\d+ text group: Read \[\d+ link the guide\] before you order\.\n/);
  assert.match(text, /\d+ row: \[\d+ link notes\.txt\] \| 2 KB\n/);
  // The picture and the title of a card lead to the same page: one link.
  assert.match(text, /\d+ article: \[\d+ link Blue lamp\] £20 \[\d+ button Add\]\n/);
  assert.equal(text.match(/Blue lamp/g)?.length, 1);
  assert.match(text, /combo box \(settable, collapsed\) Size, Value: M, Options: S \| M \| L \(disabled\)\n/);
  // A text field keeps its own line and number, also in a row.
  assert.match(text, /\n\t+\d+ text field \(settable\) Amount/);
  const [, add] = text.match(/\[(\d+) button Add\]/) ?? [];
  assert.match(await session.js(`await tab.click(${add}); await tab.getAXState();`), /Changes since[^\n]*\n\+\s+\d+ text group: Added \[\d+ link Basket\] now/);
  const [, row] = text.match(/(\d+) row: \[/) ?? [];
  assert.match(await session.js(`await tab.getAXState({ within: ${row} });`), /cell notes\.txt\n\t+\d+ link notes\.txt, Value: \/notes\n[\s\S]*\d+ cell 2 KB/);
  assert.match(await session.js('await tab.find("order_all");'), /1 match[\s\S]*term order_all\(items\)[\s\S]*Added in version 3/);
});

test("one line loses no control, state or column", async () => {
  const text = await open("/rows");
  assert.match(text, /\d+ row \(selected\): \[\d+ cell Alice\] \|\s+\| \[\d+ cell 5\]\n/);
  assert.match(text, /\d+ row:\s+\| \[\d+ cell 7\]\n/);
  assert.match(text, /Home \[\d+ link Edit\] Work \[\d+ link Edit\]/);
  assert.match(text, /\[\d+ link Reply all\] \[\d+ link Reply\]/);
  assert.match(text, /\[\d+ link Remove card\] \[\d+ link Remove\]/);
  assert.match(await session.js('await tab.find("needle here");'), /1 match[^\n]*\n[^]*needle here/);
});

test("a control keeps its state in a heading and beside an equal link, and a value that moves to another column is a change", async () => {
  const states = await open("/states");
  assert.match(states, /heading Billing, Value: 2 \[\d+ button \(disabled, collapsed\)\]/);
  assert.match(states, /\[\d+ link Report\] or \[\d+ link \(disabled\) Report\] or\n?/);
  assert.equal(states.match(/link[^\]]* Report/g)?.length, 2);
  assert.match(await open("/shift"), /row: first \| {2}\| last\n/);
  const moved = await session.js(`await tab.getByRole("button", { name: "Shift" }).click(); await tab.getAXState();`);
  assert.match(moved, /~\t*\d+ row: first \| last/);
  // A row with a field has a line for each cell, which does not tell the column.
  assert.equal(moved.match(/~\t*\d+ row/g)?.length, 2);
});

test("an action after one that opened a tab gets its own time to show an effect", async () => {
  await open("/opens");
  const text = await session.js(`await tab.getByRole("link", { name: "Details" }).click(); await tab.getByRole("button", { name: "Save" }).click(); await tab.getAXState();`);
  assert.match(text, /Saved order/);
});

test("a read after the agent's own code waits for what that code started", async () => {
  const read = await session.js(`await tab.goto("${site.origin}/steps"); await tab.evaluate(() => document.querySelector("button").click()); await tab.getAXState();`);
  assert.match(read, /All done/);
  assert.match(await session.js(`await tab.reload(); await tab.locator("button").evaluate((button) => button.click()); await tab.getAXState();`), /All done/);
});

test("very many changes come as a short list that keeps the alert and tells where they are", async () => {
  const before = await open("/search");
  assert.equal(before.match(/text field \(settable\) Field/g)?.length, 20);
  const after = await session.js(`await tab.click(${number(before, "button More")}); await tab.getAXState();`);
  assert.match(after, /\d+ changes since the last state[^\n]*\n\t\d+ main\n\+\t\t\d+ alert/);
  assert.match(after, /… \d+ more within \d+/);
  assert.doesNotMatch(after, /Field \d/, "what did not change is not told again");
  assert.match(after, /Search stopped: quota used up/);
  assert.ok(after.length < 10_000, `${after.length} characters`);
});

test("a menu given again is named by the first, and a read without news names no page again", async () => {
  const text = await open("/menus");
  const [, first] = text.match(/(\d+) navigation Site\n/) ?? [];
  assert.match(text, new RegExp(`Between[\\s\\S]*\\d+ navigation Site: the same as ${first}`));
  assert.equal(text.match(/Part number 7/g)?.length, 1);
  // Equal buttons may act on different things.
  assert.equal(text.match(/button Next/g)?.length, 2);
  assert.match(await session.js("await tab.getAXState();"), /^Browser tab: \d+, same page\.\nThere has been no change/);
  assert.match(await session.js("await tab.getAXState({ disableDiffing: true });"), /Title: "Menus"[\s\S]*Part number 7[\s\S]*Part number 7/);
});

test("evaluate and a locator's text wait for the page's answer to an action", async () => {
  assert.match(await session.js(`await tab.goto("${site.origin}/fetch"); await tab.getByRole("button").click(); nodeRepl.write(await tab.evaluate(() => out.textContent));`), /Result ready/);
  assert.match(await session.js(`await tab.reload(); await tab.getByRole("button").click(); nodeRepl.write(await tab.locator("#out").innerText());`), /Result ready/);
});

test("the scripts of a page's workers hold up neither a read nor the wait for an idle network", async () => {
  const start = Date.now();
  assert.match(await session.js(`await tab.goto("${site.origin}/workers"); await tab.getAXState();`), /Ready/);
  assert.ok(Date.now() - start < 1_300, `${Date.now() - start} ms`);
  await session.js("await tab.waitForLoadState('networkidle', { timeoutMs: 3000 });");
});

test("a line says a thing once and in letters", async () => {
  const text = await open("/links");
  assert.match(text, /link City\n[\s\S]*link Search, Help: Search the site\n/);
  assert.equal(text.match(/AXWebArea.*/)?.[0], "AXWebArea");
  const all = await session.js("await tab.getAXState({ disableDiffing: true });");
  assert.match(all, /link City, Value: \/wiki\/Łódź\?a=b%20c\n/);
  assert.match(all, /link Below, Value: #below\n/);
  assert.match(text, /button Go on(?![\s\S]*(?:text Go|ID: go))/);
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

test("a page left while its images still load is not taken for the one that comes", async () => {
  await open("/leaving");
  assert.match(await session.js('await tab.locator("a").click(); nodeRepl.write(await tab.url());'), /\/arrived$/);
  // The page answers the click a few milliseconds later, as many do.
  await session.js(`await tab.goto("${site.origin}/leaving");`);
  assert.match(await session.js('await tab.getByRole("button", { name: "Soon" }).click({ fast: true }); nodeRepl.write(await tab.url());'), /\/arrived$/);
  const go = number(await open("/leaving"), "link Go");
  assert.match(await session.js(`await tab.click(${go}); await tab.getAXState({ disableDiffing: true });`), /New page/);
  await open("/reloads");
  assert.match(await session.js('await tab.reload(); nodeRepl.write(await tab.evaluate(() => document.querySelector("h1").textContent));'), /Load 2$/);
});

test("a navigation or a request the page starts late is waited for before a read says nothing changed", async () => {
  const wait = number(await open("/leaving"), "button Later");
  assert.match(await session.js(`await tab.click(${wait}); await tab.getAXState();`), /New page/);
  const search = number(await open("/filter"), "button Search");
  assert.match(await session.js(`await tab.click(${search}); await tab.getAXState();`), /Late result/);
});

test("a change after the last look at a page that is slow to read is not called no change", async () => {
  const save = number(await open("/late"), "button Save");
  await session.js(`const quickRead = tab.readState;
    tab.readState = async (...args) => { const state = await quickRead.apply(tab, args); await new Promise((resolve) => setTimeout(resolve, 400)); return { ...state, readMs: state.readMs + 400 }; };`);
  try {
    assert.match(await session.js(`await tab.click(${save}); await tab.getAXState();`), /Saved order/);
  } finally {
    await session.js("tab.readState = quickRead;");
  }
});

test("waitFor right after an action waits for the answers to the page's requests", async () => {
  const apply = number(await open("/filter"), "button Apply");
  assert.match(await session.js(`await tab.click(${apply}); await tab.waitFor("Invoices");`), /Result ready/);
});

test("an address without a scheme opens", async () => {
  await session.js(`await tab.goto("${site.origin.replace("http://", "").replace("127.0.0.1", "localhost")}/late");`);
  assert.match(await session.js("nodeRepl.write(await tab.url());"), /^http:\/\/localhost:/);
  for (const [address, url] of Object.entries({
    "example.com/a": "https://example.com/a", "example.com:8080": "http://example.com:8080", "example.com:443": "https://example.com:443",
    "192.168.1.1": "http://192.168.1.1", "[::1]:3000/x": "http://[::1]:3000/x", "printer.local": "http://printer.local", "app.localhost?q=1": "http://app.localhost?q=1",
    "about:blank": "about:blank", "tel:123456": "tel:123456", "https://example.com:8080": "https://example.com:8080", "notes": "notes",
  })) assert.equal(withScheme(address), url);
});

test("shortening a long list keeps long text in visible items when the reply stays short", async () => {
  await session.js(`const chatList = await cua.createBrowserTab("1", "${site.origin}/split", { emit: false });
    await chatList.evaluate(() => {
      const table = document.createElement("table");
      for (let i = 0; i < 99; i++) {
        const tr = document.createElement("tr");
        tr.innerHTML = "<td>Msg " + i + "</td><td>" + "x".repeat(90) + "</td>";
        table.append(tr);
      }
      const last = document.createElement("tr");
      last.innerHTML = "<td>Reply</td><td>" + "answer ".repeat(120) + "FINAL_LIST_TOKEN</td>";
      table.append(last);
      document.body.replaceChildren(table);
    });`);
  const state = await session.js("await chatList.getAXState();");
  assert.match(state, /more of 100 items/);
  assert.match(state, /FINAL_LIST_TOKEN/);
  await session.js("await chatList.close();");
});

test("waitForLoadState and locator.waitFor reject unknown state names", async () => {
  await open("/split");
  await assert.rejects(session.js('await tab.waitForLoadState("loaded");'), /Unknown load state "loaded"/);
  await assert.rejects(session.js('await tab.locator("p").waitFor({ state: "shown" });'), /Unknown waitFor state "shown"/);
});

test("a read after a click without effect reuses its first and its last look at the page", async () => {
  // Each read's start and end, counted from the action. The first one moves the action to its own end,
  // so that the whole window for a late change is left however slow the machine is.
  await session.js(`const countTab = await cua.createBrowserTab("1", "${site.origin}/split", { emit: false });
    await countTab.evaluate(() => { const b = document.createElement("button"); b.id = "noop"; b.textContent = "Noop"; document.body.append(b); });
    await countTab.getAXState({ emit: false });
    const origRead = countTab.readState.bind(countTab);
    let reads = [], anew = true;
    countTab.readState = async (...args) => {
      const read = { start: Date.now() - countTab.lastActionAt };
      reads.push(read);
      const state = await origRead(...args);
      if (anew && reads.length === 1) countTab.lastActionAt = Date.now();
      read.end = Date.now() - countTab.lastActionAt;
      return state;
    };`);
  const reads = await session.json(`(async () => { await countTab.locator("#noop").click({ fast: true }); await countTab.getAXState({ emit: false }); return reads; })()`);
  const [first, ...later] = reads;
  const seen = JSON.stringify(reads);
  // How many looks fit in the window depends on their speed; the first comes after a pause of 100 ms.
  if (later.length) assert.ok(later[0].start - first.end >= 90, `the page was read again at once: ${seen}`);
  // A look that is 200 ms old by then says too little about the page, and one the window cut short says nothing.
  const finishedBefore = (/** @type {number} */ i) => later.slice(0, i).findLast(({ end }) => end !== undefined)?.start ?? first.end;
  assert.ok(later.every(({ start }, i) => start < 1_000 || start - finishedBefore(i) >= 200), `the page was read again after the window: ${seen}`);
  assert.equal(await session.json(`(async () => { reads = []; anew = false; countTab.lastActionAt = 0; await countTab.waitFor("new messages", { emit: false }); return reads.length; })()`), 1);
  await session.js("await countTab.close();");
});

test("locators with global regexes match every item reliably", async () => {
  await session.js(`const reTab = await cua.createBrowserTab("1", "${site.origin}/split", { emit: false });
    await reTab.evaluate(() => { document.body.innerHTML = "<p>Item 1</p><p>Item 2</p><p>Item 3</p>"; });`);
  assert.equal(await session.js("nodeRepl.write(String(await reTab.getByText(/Item \\d+/g).count()));"), "3");
  await session.js("await reTab.close();");
});

test("waitFor takes an anchored pattern per element, as find does", async () => {
  await open("/split");
  await session.js(`await tab.evaluate(() => { document.body.innerHTML = "<p>Order 7</p><p id=state>Loading</p>"; setTimeout(() => state.textContent = "Done", 700); });`);
  assert.match(await session.js("await tab.waitFor({ gone: /^Loading$/ });"), /^(?![\s\S]*at any time)[\s\S]*Done/);
  assert.match(await session.js("await tab.waitFor(/^Done$/, { timeoutMs: 2000 });"), /Browser tab:/);
  await assert.rejects(session.js("await tab.waitFor(/^Order$/, { timeoutMs: 300 });"), /Still waiting/);
});

test("a tab opened in a call is shown once, at the end or by the call's own read", async () => {
  const count = (/** @type {string} */ text) => text.match(/Title: "Search"/g)?.length ?? 0;
  const url = JSON.stringify(`${site.origin}/search`);
  const text = await session.js(`const once = await cua.createBrowserTab("1", ${url}); nodeRepl.write("first"); await once.getAXState();`);
  assert.equal(count(text), 1);
  assert.match(text, /button More/);
  assert.match(await session.js(`const last = await cua.createBrowserTab("1", ${url}); nodeRepl.write(await last.evaluate(() => "from the page"));`), /^from the page\nBrowser tab: [\s\S]*button More/);
  assert.doesNotMatch(await session.js(`const part = await cua.createBrowserTab("1", ${url}); await part.find("More");`), /Field 1/);
  // A page the call had no time to show is not taken for one the agent has seen.
  const bound = `cua.getTab("${await session.json(`(await cua.createBrowserTab("1", ${url}, { emit: false })).id`)}")`;
  const { result } = await session.request("tools/call", { name: "js", arguments: { code: `const late = await ${bound};`, timeout_ms: 400 } });
  assert.match(result.content[0].text, /has no time left to show it/);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.match(await session.js("await late.getAXState();"), /button More/);
  // Nor does a page that crashed after a click keep its tab from being bound.
  await session.js(`const crashed = await cua.createBrowserTab("1", ${JSON.stringify(`${site.origin}/search?crash`)}); await crashed.getAXState(); await crashed.getByRole("button", { name: "More" }).click();`);
  const { cdp } = env.browser;
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: (await env.browser.pages()).find((page) => page.url.endsWith("?crash")).targetId, flatten: true });
  cdp.send("Page.crash", {}, sessionId).catch(ignore("the crash ends the target before it can answer"));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.match(await session.js("const again = await cua.getTab(crashed.id); await again.reload(); nodeRepl.write(await again.title());"), /Search$/);
  // The agent compares what a click brings with the state before it.
  assert.match(await session.js(`const acted = await cua.createBrowserTab("1", ${url}); await acted.getByRole("button", { name: "More" }).click(); await acted.getAXState();`), /button More[\s\S]*changes since the last state/);
  // A failed step still shows the page it failed on.
  await assert.rejects(session.js(`const failed = await cua.createBrowserTab("1", ${url}); await failed.getByRole("button", { name: "None" }).click({ timeoutMs: 100 });`), /button More[\s\S]*matched no element/);
});
