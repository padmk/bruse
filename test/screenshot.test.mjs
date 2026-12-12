import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { decodeScreenshot } from "../browser/mcp/cua/screenshot-png.mjs";
import { lastJson, startEnvironment, startSite } from "./harness.mjs";

let env, site;
before(async () => {
  site = await startSite({
    "/": `<!doctype html><style>
      html { background: white; scrollbar-width: none }
      body { height: 5000px; margin: 0 }
      div { position: absolute; left: 20px; top: 1040px; width: 40px; height: 30px }
    </style><div></div>`,
  });
  env = await startEnvironment();
});
// Each scenario owns its REPL. A timeout in Chromium can reset that worker.
async function openScreen(t, visible = true) {
  const session = await env.session();
  t.after(() => session.close());
  await session.js(`const openTab = () => cua.createBrowserTab("1", "${site.origin}/", {emit:false}); const screenTab = await openTab()`);
  const json = async (code) => lastJson(await session.js(`nodeRepl.write(JSON.stringify(await (${code})))`));
  // Only the disposable headless profile. Chromium can stop producing frames
  // for idle background tabs, so use a visible tab for exact pixel assertions.
  const activate = async () => {
    const id = await json("screenTab.id");
    const worker = await env.worker();
    try {
      await worker.evaluate(`chrome.tabs.update(${Number(id)}, { active: true })`);
    } finally {
      await worker.close();
    }
  };
  if (visible) await activate();
  return { session, json, activate };
}
after(async () => {
  await env?.close();
  await site?.close();
});

test("the changed rectangle is a screenshot clip after scrolling, zoom and device scaling", async (t) => {
  const { session, json } = await openScreen(t);
  await session.js(`
    await screenTab.setViewport({width:320,height:240,deviceScaleFactor:2});
    await screenTab.cdpSender()("Emulation.setPageScaleFactor",{pageScaleFactor:1.25});
    await screenTab.playwright.evaluate(() => scrollTo(0,1000));
    const position = () => screenTab.playwright.evaluate(() => [scrollY, visualViewport.scale, innerWidth, innerHeight, devicePixelRatio]);
    const initialPosition = await position();
    const ref = await screenTab.screenshotBaseline();
  `);
  const size = { width: 256, height: 192 };
  assert.deepEqual(await json("ref"), size);
  assert.deepEqual(await json("screenTab.compareScreenshot(ref)"), { ...size, changedPixels: 0, ratio: 0, bounds: null });
  await session.js(`
    await screenTab.playwright.evaluate(() => {document.querySelector("div").style.background = "red"});
    const diff = await screenTab.compareScreenshot(ref);
  `);
  assert.deepEqual(await json("diff"), {
    ...size, changedPixels: 1200, ratio: 1200 / (256 * 192), bounds: { x: 20, y: 40, width: 40, height: 30 },
  });
  assert.deepEqual(await json("position()"), await json("initialPosition"));
  // Decode the actual JPEG independently, including its center pixel.
  const crop = await json(`(async () => {
    const image = await screenTab.screenshot({clip:diff.bounds});
    return screenTab.playwright.evaluate(async bytes => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      return [bytes[0],bytes[1],bitmap.width,bitmap.height,...ctx.getImageData(20,15,1,1).data];
    }, Array.from(image));
  })()`);
  assert.deepEqual(crop.slice(0, 4), [0xff, 0xd8, 40, 30]);
  assert.ok(crop[4] > 245 && crop[5] < 10 && crop[6] < 10);
});

test("threshold counts each changed pixel once and leaves the reference reusable", async (t) => {
  const { session, json } = await openScreen(t);
  await session.js(`
    await screenTab.setViewport({width:320,height:240,deviceScaleFactor:1});
    const saved = await screenTab.screenshotBaseline();
    await screenTab.playwright.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<i style="position:fixed;inset:0 auto auto 0;width:1px;height:1px;background:#fafafa"></i><i style="position:fixed;inset:auto 0 0 auto;width:1px;height:1px;background:#00ffff"></i>');
    });
  `);
  const result = [];
  for (const threshold of [5, 4, 255]) result.push(await json(`screenTab.compareScreenshot(saved, {threshold:${threshold}})`));
  assert.equal(result[0].changedPixels, 1);
  assert.deepEqual(result[0].bounds, { x: 319, y: 239, width: 1, height: 1 });
  assert.equal(result[1].changedPixels, 2);
  assert.deepEqual(result[1].bounds, { x: 0, y: 0, width: 320, height: 240 });
  assert.equal(result[2].changedPixels, 0);
});

test("a missing frame fails without resetting the REPL or losing its reference", async (t) => {
  const { session, json, activate } = await openScreen(t, false);
  // Headless Chrome on macOS can resize a tab when it becomes active.
  await session.js("await screenTab.setViewport({width:320,height:240,deviceScaleFactor:1}); const ref = await screenTab.screenshotBaseline()");
  const held = await env.holdCall("chrome.debugger.sendCommand", 'args[1] === "Page.captureScreenshot"');
  try {
    const failed = assert.rejects(session.js("await screenTab.compareScreenshot(ref)"), /No screenshot frame arrived/);
    await Promise.all([held.held(), failed]);
    await activate();
  } finally {
    await held.release();
  }
  await session.js('await screenTab.playwright.evaluate(() => {document.body.style.background = "red"})');
  const diff = await json("screenTab.compareScreenshot(ref)");
  assert.ok(diff.changedPixels > 0);
});

test("a baseline is valid only for its tab, lifetime and viewport", async (t) => {
  const { session } = await openScreen(t);
  await session.js("const a = screenTab, b = await openTab(); await a.setViewport({width:320,height:240}); const saved = await a.screenshotBaseline()");
  await assert.rejects(session.js("await b.compareScreenshot(saved)"), /on this tab/);
  await assert.rejects(session.js("await a.compareScreenshot({...saved})"), /on this tab/);
  await assert.rejects(session.js("await a.compareScreenshot(saved,{threshold:NaN})"), /threshold/);
  await session.js("await a.setViewport({width:240,height:320})");
  await assert.rejects(session.js("await a.compareScreenshot(saved)"), /dimensions/);
  await session.js("await a.close(); await b.close()");
  await assert.rejects(session.js("await a.compareScreenshot(saved)"), /on this tab/);
});

// Two RGB pixels per row. Every filter reconstructs red channels 10 and 25.
function fixture(rows) {
  const chunk = (type, bytes) => {
    const part = Buffer.alloc(12 + bytes.length);
    part.writeUInt32BE(bytes.length);
    part.write(type, 4);
    part.set(bytes, 8);
    part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
    return part;
  };
  const data = deflateSync(Buffer.from(rows));
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000002000000050802000000", "hex")),
    chunk("IDAT", data.subarray(0, 4)), chunk("IDAT", data.subarray(4)), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

test("all five PNG filters, split image data and exact inflate bounds", () => {
  const rows = [0, 10,0,0, 25,0,0, 1, 10,0,0, 15,0,0, 2, 0,0,0, 0,0,0, 3, 5,0,0, 8,0,0, 4, 0,0,0, 0,0,0];
  const { pixels } = decodeScreenshot(fixture(rows), 2, 5);
  for (let i = 0; i < 5; i++) assert.deepEqual([...pixels.subarray(i * 7 + 1, i * 7 + 7)], [10, 0, 0, 25, 0, 0]);
  const damaged = Buffer.from(fixture(rows), "base64");
  damaged[41] ^= 1;
  assert.throws(() => decodeScreenshot(damaged.toString("base64"), 2, 5), /Damaged/);
  assert.throws(() => decodeScreenshot(fixture(rows), 8192, 8192), /viewport size/);
  assert.throws(() => decodeScreenshot(fixture(rows), 5, 2), /dimensions/);
  assert.throws(() => decodeScreenshot(fixture(rows.slice(1)), 2, 5), /Incomplete/);
  assert.throws(() => decodeScreenshot(fixture([...rows, 0]), 2, 5), { code: "ERR_BUFFER_TOO_LARGE" });
  assert.throws(() => decodeScreenshot(fixture([5, ...rows.slice(1)]), 2, 5), /filter/);
});
