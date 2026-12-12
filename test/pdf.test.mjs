import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { lastJson, startEnvironment, startSite, until } from "./harness.mjs";
import { checkPdfSize } from "../browser/extension/shared.js";

let env, site, session;
before(async () => {
  site = await startSite({
    "/": `<title>Report</title><p>First page</p><p style="break-before:page">Second page</p>
      <button onclick="confirm('Printing not supported')">Dialog</button>
      <script>window.prints = 0; addEventListener("beforeprint", () => window.prints++)</script>`,
    "/shared": "<title>Shared report</title>Shared document",
  });
  env = await startEnvironment();
  session = await env.session();
  await session.js(`const report = await cua.createBrowserTab("1", "${site.origin}/");`);
});
after(async () => {
  await env?.close();
  await site?.close();
});

test("tab.pdf returns a complete in-memory PDF with A4 pages by default", async () => {
  const result = lastJson(await session.js(`
    const bytes = await report.pdf();
    const pdf = Buffer.from(bytes).toString("latin1");
    nodeRepl.write(JSON.stringify({
      type: Object.prototype.toString.call(bytes), signature: pdf.slice(0,5), end: pdf.trimEnd().slice(-5),
      pages: [...pdf.matchAll(/\\/MediaBox \\[0 0 ([\\d.]+) ([\\d.]+)\\]/g)].map(m=>[Math.round(m[1]),Math.round(m[2])])
    }));
  `));
  assert.equal(result.type, "[object Uint8Array]");
  assert.equal(result.signature, "%PDF-");
  assert.equal(result.end, "%%EOF");
  assert.equal(result.pages.length, 2);
  for (const [width, height] of result.pages) assert.ok(Math.abs(width - 595) <= 1 && Math.abs(height - 842) <= 1);
});

test("page selection, landscape paper and CSS page sizes reach Chromium", async () => {
  const page = lastJson(await session.js(`
    const boxes = bytes => Buffer.from(bytes).toString('latin1').match(/\\/MediaBox .+/g);
    nodeRepl.write(JSON.stringify(boxes(await report.pdf({format:"Letter", landscape:true, pageRanges:"2", printBackground:true, scale:0.9, marginMm:0}))));
  `));
  assert.deepEqual(page, ["/MediaBox [0 0 792 612]"]);
  await assert.rejects(session.js('await report.pdf({pageRanges:"20"})'), /page range/i);
  const css = lastJson(await session.js(`
    await report.playwright.evaluate(() => {document.head.appendChild(document.createElement('style')).textContent = '@page {size: 5in 6in}';});
    nodeRepl.write(JSON.stringify(boxes(await report.pdf({preferCSSPageSize:true, pageRanges:"1-2, 1"}))));
  `));
  assert.deepEqual(css, ["/MediaBox [0 0 360 432]", "/MediaBox [0 0 360 432]"]);
});

test("invalid options and raw DevTools parameters are rejected before the page receives beforeprint", async () => {
  const result = lastJson(await session.js(`
    const prints = () => report.playwright.evaluate(() => window.prints);
    const before = await prints(), refused = [];
    for (const options of [{format:"constructor"}, {scale:NaN}, {marginMm:-1}, {format:"A5",marginMm:74},
      {landscape:1}, {pageRanges:"0"}, {pageRanges:"3-1"}, {pageRanges:" "}, {pageRanges:"1,"},
      {pageRanges:"1,".repeat(2050)+"1"}, {pageRanges:"9".repeat(90)},
      {headerTemplate:"<div>test</div>"}, {transferMode:"ReturnAsStream"}, {path:"report.pdf"}]) {
      try { await report.pdf(options); } catch (e) { refused.push(e.message); }
    }
    nodeRepl.write(JSON.stringify([refused.length, (await prints()) - before]));
  `));
  assert.deepEqual(result, [14, 0]);
});

test("printing refuses an open dialog and leaves it for the agent", async () => {
  await session.js('await report.playwright.getByRole("button").click()');
  try {
    await assert.rejects(session.js("await report.pdf()"), /dialog.*getJsDialog/i);
  } finally {
    await session.js("await (await report.getJsDialog()).dismiss()");
  }
});

for (const [command, code] of [["Page.printToPDF", "shared.pdf()"], ["Page.captureScreenshot", "shared.screenshot()"]]) {
  test(`a completed ${command} is withheld if the user stopped sharing`, async () => {
    const url = site.origin + "/shared?" + command;
    await env.browser.cdp.send("Target.createTarget", { url });
    const id = await until(() => env.inPopup(`chrome.tabs.query({}).then(tabs => tabs.find(t => t.url === "${url}")?.id)`));
    await env.share(id);
    await session.js(`const shared = await cua.getTab("${id}")`);
    const worker = await env.worker();
    try {
      // Hold only the completed capture callback, so detaching on unshare cannot cancel the capture itself.
      await worker.evaluate(`(() => {
        const original = chrome.debugger.sendCommand;
        chrome.debugger.sendCommand = function(target, method, params, done) {
          if (method !== '${command}') return original.apply(this, arguments);
          chrome.debugger.sendCommand = original;
          return original.call(this, target, method, params, result => {
            globalThis.heldCapture = { method, bytes: result?.data?.length, finish: () => done(result) };
          });
        };
      })()`);
      const refused = assert.rejects(session.js("await " + code), /stopped sharing|access setting/);
      await until(() => worker.evaluate(`globalThis.heldCapture?.method === '${command}' && globalThis.heldCapture.bytes > 0`), { message: "Chromium to capture the shared tab" });
      await env.share(id, false);
      await worker.evaluate("globalThis.heldCapture.finish(); delete globalThis.heldCapture");
      await refused;
    } finally {
      await worker.close();
    }
  });
}

test("the transport limit accounts for base64 padding at exactly 32 MiB", () => {
  const body = "A".repeat(Math.ceil(32 * 1024 * 1024 / 3) * 4 - 1);
  assert.doesNotThrow(() => checkPdfSize(body + "="));
  assert.throws(() => checkPdfSize(body + "A"), /32 MiB.*pageRanges/);
});
