import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { elementNumber as number, lastJson, startEnvironment } from "./harness.mjs";

let env, site, frame, session;
before(async () => {
  env = await startEnvironment();
  frame = await env.site({ "/": "<label>Frame input <input></label><button onclick=\"this.dataset.clicks=String(Number(this.dataset.clicks||0)+1);this.textContent='Frame clicked'\">Frame button</button>" }, "localhost");
  site = await env.site({
    "/": `<!doctype html><title>Actions</title>
    <button onclick="this.textContent='Changed'">Change</button><p>Unchanged marker</p>
    <form onsubmit="event.preventDefault(); window.submitted=true"><label>Typed <input name="typed"></label><label>Set input <input name="set"></label><label>Choice <select><option>First</option><option>Second</option></select></label><label>Agree <input type="checkbox"></label><button>Submit</button></form>
    <button onclick="window.roleClicked=true">Role action</button><button>Duplicate</button><button>Duplicate</button>
    <button onclick="window.deleted=true"><svg aria-label="Delete"></svg></button><a href="#home"><img alt="Home"></a>
    <label>Label field <input></label><input placeholder="Placeholder field"><input data-testid="test-field"><div class="item">Alpha</div><div class="item">Beta</div>
    <div style="position:relative;width:160px;height:40px"><button id="covered" style="position:absolute;inset:0">Covered</button><div id="overlay" style="position:absolute;inset:0" onclick="window.overlayClicked=true">Overlay</div></div>
    <iframe src="${frame.origin}/"></iframe><button onclick="window.confirmed=confirm('Proceed?')">Confirm</button>
    <button onclick="console.log('hello log');console.log('user:', null, undefined, 0, false);console.error('hello error')">Log</button><input aria-label="Keys" value="select me">
    <button onclick="while(true){}">Hang</button>`,
    "/pointer": `<!doctype html><title>Pointer</title><button style="position:absolute;left:400px;top:300px;width:120px;height:40px">Target</button><div aria-label="Drag area" role="button" style="position:absolute;left:100px;top:100px;width:60px;height:60px">Drag area</div>
    <script>window.events = []; for (const type of ["pointermove", "pointerdown", "pointerup"]) addEventListener(type, (event) => { for (const e of (type === "pointermove" && event.getCoalescedEvents?.().length ? event.getCoalescedEvents() : [event])) events.push({ type, x: e.clientX, y: e.clientY, pressure: e.pressure, buttons: e.buttons, at: e.timeStamp }); }, true);</script>`,
    "/file": '<!doctype html><title>File</title><label>Upload <input type="file" multiple></label>',
    "/hover": `<!doctype html><title>Hover</title>
      <style>button {position:absolute; left:300px; top:180px; width:160px; height:40px}</style>
      <button onpointerenter="document.querySelector('#overlay').hidden=false">Preview</button>
      <button hidden id="overlay" onpointerdown="window.wrong=true">Delete</button>`,
    "/nested": `<!doctype html><title>Nested targets</title>
      <style>
        .area {position:absolute; left:160px; width:160px; height:40px}
        .cover {position:absolute; inset:0; width:100%; height:100%; margin:0}
      </style>
      <div class="area" role="button" aria-label="Preview" style="top:80px" onpointerenter="this.lastElementChild.hidden=false">
        Preview <button class="cover" hidden onpointerdown="window.wrong=true"><span class="cover">Delete</span></button>
      </div>
      <label class="area" style="top:160px" onpointerenter="this.lastElementChild.hidden=false">
        <input id="agree" type="checkbox" class="cover">
        <a class="cover" href="#terms" hidden onpointerdown="window.wrong=true">Terms</a>
      </label>
      <label class="area" style="top:240px; left:400px">
        <input id="ok" type="checkbox" class="cover"><span class="cover">Accept</span>
      </label>`,
    "/redirected": (_req, res) => res.writeHead(303, { location: "/end" }).end(),
    "/end": "done",
    "/alert-while-loading": '<!doctype html><title>Alert</title><script>alert("Before load")</script><img src="/never">',
    "/long": `<!doctype html><title>Long</title>${Array.from({ length: 3200 }, (_, i) => `<p>Message ${i}</p>`).join("")}<textarea aria-label="Composer"></textarea><button>Send after history</button>`,
  });
  session = await env.session();
});
after(async () => {
  await env?.close();
});

test("numbered AX tree, diffs and full state", async () => {
  const tree = await session.js(`var tab = await cua.createBrowserTab('1', ${JSON.stringify(site.origin)});`);
  assert.match(tree, /\d+ button Change/);
  await session.js(`await tab.click(${number(tree, "button Change")});`);
  const diff = await session.js("await tab.getAXState();");
  assert.match(diff, /Changed/);
  assert.doesNotMatch(diff, /Unchanged marker/);
  const full = await session.js("await tab.getAXState({disableDiffing:true});");
  assert.match(full, /Changed/);
  assert.match(full, /Unchanged marker/);
});

test("element numbers operate form controls", async () => {
  const tree = await session.js("await tab.getAXState({disableDiffing:true});");
  await session.js(
    `await tab.click(${number(tree, "text field (settable) Typed")}); await tab.typeText(null, 'hello'); await tab.setValue(${number(tree, "text field (settable) Set input")}, 'world'); await tab.setValue(${number(tree, "combo box (settable, collapsed) Choice")}, 'Second'); await tab.setValue(${number(tree, "checkbox (settable) Agree")}, 'true'); await tab.click(${number(tree, "text field (settable) Typed")}); await tab.pressKey(null, 'Return');`,
  );
  assert.deepEqual(
    await session.json(
      `tab.playwright.evaluate(() => [document.querySelector('[name=typed]').value, document.querySelector('[name=set]').value, document.querySelector('select').value, document.querySelector('[type=checkbox]').checked, window.submitted])`,
    ),
    ["hello", "world", "Second", true, true],
  );
});

test("locators identify and operate elements, and enforce strictness", async () => {
  await session.js(`await tab.playwright.getByRole('button',{name:'Role action'}).click(); await tab.playwright.getByRole('button',{name:'Delete'}).click();`);
  assert.equal(await session.json(`tab.playwright.getByRole('link',{name:'Home'}).count()`), 1);
  assert.equal(await session.json(`tab.playwright.getByRole('button',{name:'Duplicate'}).count()`), 2);
  await assert.rejects(session.js(`await tab.playwright.getByRole('button',{name:'Duplicate'}).click();`), /matched 2 elements/);
  await session.js(
    `await tab.playwright.getByLabel('Label field').fill('label'); await tab.playwright.getByPlaceholder('Placeholder field').fill('placeholder'); await tab.playwright.getByTestId('test-field').fill('test');`,
  );
  assert.equal(await session.json(`tab.playwright.locator('.item').filter({hasText:'Beta'}).textContent()`), "Beta");
  assert.deepEqual(
    await session.json(
      `tab.playwright.evaluate(() => [window.roleClicked,window.deleted,...Array.from(document.querySelectorAll('input')).slice(-4,-1).map(x=>x.value)])`,
    ),
    [true, true, "label", "placeholder", "test"],
  );
});

test("locator reads find and read the element in one step with the same rules", async () => {
  await assert.rejects(session.js(`await tab.playwright.getByRole('button',{name:'Duplicate'}).textContent({timeoutMs:200});`), /matched 2 elements/);
  await assert.rejects(session.js(`await tab.playwright.locator('#missing').getAttribute('id',{timeoutMs:300});`), /matched no element within 300 ms/);
  assert.deepEqual(await session.json(`tab.playwright.locator('.item').first().evaluate((el, arg) => [arg === undefined, el.isConnected])`), [true, true]);
  assert.deepEqual(await session.json(`tab.playwright.locator('.item').first().evaluate((el, arg) => arg, [1, null, 'x'])`), [1, null, "x"]);
  await session.js(`await tab.playwright.evaluate(() => setTimeout(() => document.body.append(Object.assign(document.createElement('p'), {id:'late', textContent:'Late'})), 300));`);
  assert.equal(await session.json(`tab.playwright.locator('#late').textContent()`), "Late");
  await assert.rejects(session.js(`await tab.playwright.locator('#late').isChecked();`), /Expected a checkable element/);
  await assert.rejects(session.js(`await tab.playwright.locator('#late').evaluate(async () => { throw new Error('Thrown by the page'); });`), /Thrown by the page/);
});

test("overlay prevents click unless forced", async () => {
  await assert.rejects(session.js(`await tab.playwright.locator('#covered').click({timeoutMs:1000});`), /overlay/i);
  await session.js(`await tab.playwright.locator('#covered').click({force:true});`);
  assert.equal(await session.json(`tab.playwright.evaluate(() => window.overlayClicked)`), true);
});

test("a control that appears under the pointer does not receive another element's press", async () => {
  const tree = await session.js(`var hoverTab = await cua.createBrowserTab('1', "${site.origin}/hover");`);
  const preview = number(tree, "button Preview");
  await assert.rejects(session.js(`await hoverTab.click(${preview});`), /overlay/i);
  assert.equal(await session.json("hoverTab.playwright.evaluate(() => !!window.wrong)"), false);
  await session.js("await hoverTab.hover([10, 10]); await hoverTab.playwright.evaluate(() => document.querySelector('#overlay').hidden = true);");
  await assert.rejects(session.js("await hoverTab.playwright.getByText('Preview').click({ fast: true, timeoutMs: 500 });"), /overlay/i);
  assert.equal(await session.json("hoverTab.playwright.evaluate(() => !!window.wrong)"), false);
  await session.js(`await hoverTab.click(${preview}, { force: true });`);
  assert.equal(await session.json("hoverTab.playwright.evaluate(() => !!window.wrong)"), true);
});

test("a nested button revealed on hover cannot take its parent's press", async () => {
  const tree = await session.js(`const previewTab = await cua.createBrowserTab('1', "${site.origin}/nested");`);
  await assert.rejects(session.js(`await previewTab.click(${number(tree, "button Preview")})`), /target changed|would reach/);
  assert.equal(await session.json("previewTab.playwright.evaluate(() => !!window.wrong)"), false);
});

test("a checkbox can be pressed through label text but not through a link in its label", async () => {
  await session.js(`const labelTab = await cua.createBrowserTab('1', "${site.origin}/nested");`);
  await session.js("await labelTab.playwright.locator('#ok').check()");
  assert.equal(await session.json("labelTab.playwright.locator('#ok').isChecked()"), true);
  await assert.rejects(session.js("await labelTab.playwright.locator('#agree').check({timeoutMs:1000})"), /target changed|would reach/);
  assert.deepEqual(await session.json("labelTab.playwright.evaluate(() => [!!window.wrong,location.hash])"), [false, ""]);
});

// Some pages (Gemini) treat a click whose move, press and release arrive at once as automation.
test("clicks and drags move and press the pointer as a mouse does", async () => {
  const tree = await session.js(`var pointerTab = await cua.createBrowserTab('1', ${JSON.stringify(`${site.origin}/pointer`)});`);
  const events = () => session.json("pointerTab.playwright.evaluate(() => window.events.splice(0))");
  // Input that arrives before the page's first frames is not delivered to it.
  await session.js("await pointerTab.playwright.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));");
  await session.js(`await pointerTab.click(${number(tree, "button Target")});`);
  const click = await events();
  const down = click.findIndex((e) => e.type === "pointerdown");
  const moves = click.slice(0, down).filter((e) => e.type === "pointermove");
  // The browser merges moves that arrive within one frame, so a busy machine may show only two of them.
  assert.ok(new Set(moves.map((e) => `${e.x},${e.y}`)).size >= 2, `the pointer travels to the click: ${JSON.stringify(click)}`);
  assert.ok(click[down].at - moves.at(-1).at >= 40, "the pointer rests before the press");
  assert.deepEqual([click[down].pressure, click[down].buttons], [0.5, 1]);
  const up = click.find((e) => e.type === "pointerup");
  assert.ok(up.at - click[down].at >= 40, "the button is held briefly");
  assert.equal(up.buttons, 0);

  await session.js(`await pointerTab.drag(${number(tree, "button Drag area")}, [300, 250]);`);
  const drag = await events();
  const pressed = drag.findIndex((e) => e.type === "pointerdown");
  const held = drag.slice(pressed + 1).filter((e) => e.type === "pointermove");
  assert.ok(held.length >= 2 && held.every((e) => e.buttons === 1), `the drag moves in steps with the button down: ${JSON.stringify(drag)}`);
  assert.deepEqual([drag.at(-1).type, drag.at(-1).x, drag.at(-1).y], ["pointerup", 300, 250]);

  await session.js(`await pointerTab.click(${number(tree, "button Target")}, { fast: true });`);
  const fast = await events();
  assert.deepEqual(fast.map((e) => e.type), ["pointermove", "pointerdown", "pointerup"], "a fast click jumps to the point");
});

test("cross-origin frame appears in AX tree and accepts both action styles", async () => {
  const tree = await session.js("await tab.getAXState({disableDiffing:true});");
  await session.js(
    `await tab.typeText(${number(tree, "text field (settable) Frame input")}, 'inside'); await tab.playwright.frameLocator('iframe').getByRole('button',{name:'Frame button'}).click();`,
  );
  assert.equal(await session.json(`tab.playwright.frameLocator('iframe').getByLabel('Frame input').evaluate(el => el.value)`), "inside");
  assert.equal(await session.json(`tab.playwright.frameLocator('iframe').getByRole('button',{name:'Frame clicked'}).count()`), 1);
  assert.equal(await session.json(`tab.playwright.frameLocator('iframe').getByRole('button').getAttribute('data-clicks')`), "1");
  const clicked = await session.js("await tab.getAXState({disableDiffing:true});");
  await session.js(`await tab.click(${number(clicked, "button Frame clicked")});`);
  assert.equal(await session.json(`tab.playwright.frameLocator('iframe').getByRole('button').getAttribute('data-clicks')`), "2");
});

test("confirm notification and acceptance", async () => {
  const output = await session.js(`await tab.playwright.getByRole('button',{name:'Confirm'}).click();`);
  assert.match(output, /opened a JavaScript confirm dialog: "Proceed\?"/);
  assert.deepEqual(await session.json(`(async()=>{const d=await tab.getJsDialog(); return [d.type,d.message]})()`), ["confirm", "Proceed?"]);
  await session.js(`await (await tab.getJsDialog()).accept();`);
  assert.equal(await session.json(`tab.playwright.evaluate(() => window.confirmed)`), true);
});

test("a load wait that a dialog ends says so instead of reporting a timeout", async () => {
  await session.js(`const alerting = await cua.createBrowserTab("1", "${site.origin}/");`);
  const output = await session.js(`await alerting.goto("${site.origin}/alert-while-loading").catch(() => {}); try { await alerting.playwright.waitForLoadState({ timeoutMs: 20000 }); nodeRepl.write("loaded"); } catch (error) { nodeRepl.write(String(error.message)); } finally { await (await alerting.getJsDialog())?.accept(); await alerting.close(); }`);
  assert.match(output, /opened a JavaScript dialog before it finished loading/);
});

test("console logs include page messages", async () => {
  await session.js(`await tab.playwright.getByRole('button',{name:'Log'}).click();`);
  const logs = await session.json("tab.dev.logs()");
  assert.ok(logs.some((x) => x.level === "log" && x.message.includes("hello log")));
  assert.ok(logs.some((x) => x.level === "error" && x.message.includes("hello error")));
  assert.ok(logs.some((x) => x.message === "user: null undefined 0 false"), JSON.stringify(logs));
});

test("a redirected request is listed with the status of its answer", async () => {
  await session.js(`await tab.evaluate(() => fetch("/redirected", { method: "POST" }).then((response) => response.text()));`);
  const requests = await session.json("tab.dev.requests()");
  const status = (path) => requests.findLast((request) => request.url === site.origin + path)?.status;
  assert.deepEqual([status("/redirected"), status("/end")], [303, 200], JSON.stringify(requests));
});

test("ControlOrMeta+A selects input text", async () => {
  await session.js(`await tab.playwright.getByLabel('Keys').press('ControlOrMeta+A');`);
  assert.deepEqual(await session.json(`tab.playwright.getByLabel('Keys').evaluate(el => [el.selectionStart,el.selectionEnd])`), [0, 9]);
});

test("Shift with a character key types its shifted character", async () => {
  await session.js(`const keys = tab.playwright.getByLabel('Keys'); await keys.fill(''); for (const key of ['shift+a', 'shift+1', 'shift+/', 'shift+A', 'b']) await keys.press(key);`);
  assert.equal(await session.json("keys.inputValue()"), "A!?Ab");
  await assert.rejects(session.js("await keys.press('');"), /key is empty/);
  // A shortcut with Shift keeps its editing command.
  await session.js("await keys.press('ControlOrMeta+a'); await keys.press('x'); await keys.press('ControlOrMeta+z'); await keys.press('ControlOrMeta+shift+z');");
  assert.equal(await session.json("keys.inputValue()"), "x");
});

test("unresponsive page commands time out", { timeout: 60000 }, async () => {
  await assert.rejects(session.js(`await tab.playwright.getByRole('button',{name:'Hang',exact:true}).click();`, 40000), /did not respond within 8 s/);
  const reads = await session.json(`Promise.allSettled(['textContent','innerText','getAttribute','isEnabled'].map((read) => tab.playwright.getByRole('button',{name:'Hang',exact:true})[read](...(read === 'getAttribute' ? ['id'] : [])))).then((all) => all.map((read) => read.reason?.message ?? 'answered'))`);
  for (const message of reads) assert.match(message, /did not respond within 8 s/);
  const start = Date.now();
  await assert.rejects(session.js(`await tab.pressKey(null, 'Tab');`, 40000), /did not respond within 8 s/);
  assert.ok(Date.now() - start < 20000);
});

test("a file chooser that opens before interception is confirmed is caught", async (t) => {
  await session.js(`var fileTab = await cua.createBrowserTab("1", ${JSON.stringify(`${site.origin}/file`)});`);
  // The extension hears the browser's confirmation that interception is on 1.5 s late, so the chooser the
  // click opens is reported before it.
  const worker = await env.worker();
  t.after(async () => {
    await worker.evaluate("globalThis.restoreSendCommand?.()");
    await worker.close();
  });
  await worker.evaluate(`(() => {
    const original = chrome.debugger.sendCommand;
    globalThis.restoreSendCommand = () => (chrome.debugger.sendCommand = original);
    chrome.debugger.sendCommand = function (target, method, params, callback) {
      if (method !== "Page.setInterceptFileChooserDialog" || !params?.enabled || typeof callback !== "function") return original.apply(this, arguments);
      return original.call(this, target, method, params, (result) => setTimeout(() => callback(result), 1_500));
    };
  })()`);
  const output = await session.js(`
    const chooser = fileTab.playwright.waitForEvent("filechooser", { timeoutMs: 6_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fileTab.playwright.getByLabel("Upload").click();
    nodeRepl.write(JSON.stringify((await chooser).isMultiple()));`);
  assert.equal(lastJson(output), true);
});

test("a text field after a truncated tree is still listed and usable", async () => {
  const seen = await session.json(`(async () => {
    globalThis.longTab = await cua.createBrowserTab('1', ${JSON.stringify(site.origin + "/long")}, { emit: false });
    const tree = await longTab.getAXState({ emit: false, disableDiffing: true });
    return { truncated: tree.includes("truncated after 3000 elements"), composer: tree.split("\\n").find((line) => line.includes("Composer")) ?? null, later: tree.includes("Send after history") };
  })()`);
  assert.equal(seen.truncated, true);
  assert.equal(seen.later, false);
  assert.match(seen.composer ?? "", /\d+ text field \(settable\) Composer/);
  await session.js(`await longTab.click(${Number(seen.composer.match(/\d+/)[0])}); await longTab.typeText(null, "typed past the limit");`);
  assert.equal(await session.json("longTab.playwright.evaluate(() => document.querySelector('textarea').value)"), "typed past the limit");
});

test("text excludes the document title and scoped locators enter a host's shadow root", async () => {
  await session.js(`const parts = await cua.createBrowserTab('1', ${JSON.stringify(site.origin)}, {emit:false});
    await parts.playwright.evaluate(() => {
      document.title = "Orders";
      document.body.innerHTML = '<button>Orders</button><article></article>';
      document.querySelector("article").attachShadow({ mode:"open" }).innerHTML =
        '<button>Save</button><input data-testid="code" placeholder="Postal code"><span hidden>First</span><span>Second</span>';
    });
    const pw = parts.playwright, host = pw.locator("article");`);
  assert.equal(await session.json("pw.getByText('Orders').count()"), 1);
  assert.equal(await session.json("host.getByRole('button').innerText()"), "Save");
  assert.equal(await session.json("host.locator('button').innerText()"), "Save");
  assert.equal(await session.json("host.getByPlaceholder('Postal code').count()"), 1);
  assert.equal(await session.json("host.getByTestId('code').count()"), 1);
  await session.js("await host.locator('span').waitFor({state:'hidden',timeoutMs:500}); await host.locator('span').last().waitFor({state:'visible',timeoutMs:500});");
  assert.equal(await session.json("host.locator('span').isVisible()"), false);
  assert.equal(await session.json("host.locator('span').last().isVisible()"), true);
  assert.equal(await session.json("host.locator('aside').isVisible()"), false);
});

test("controls past long histories have stable numbers and switching views resets the diff", async () => {
  const full = await session.js(`const chat = await cua.createBrowserTab('1', "${site.origin}/long");`);
  assert.match(full, /… \d+ more within 0\n[\s\S]*Message 2998/);
  const composer = number(full, "text field (settable) Composer");
  const controls = await session.js("await chat.getAXState({interactiveOnly:true});");
  assert.doesNotMatch(controls, /Message |truncated|Removed:/);
  assert.equal(number(controls, "text field (settable) Composer"), composer);
  const send = number(controls, "button Send after history");
  await session.js(`await chat.playwright.evaluate(() => document.querySelector("button").onclick = () => document.querySelector("button").textContent = "Sent"); await chat.click(${send});`);
  const diff = await session.js("await chat.getAXState({interactiveOnly:true});");
  assert.match(diff, /~\s*\d+ button Sent/);
  assert.doesNotMatch(diff, /Composer/);
  const again = await session.js("await chat.getAXState();");
  assert.match(again, /Message 0/);
  assert.equal(number(again, "text field (settable) Composer"), composer);
  await session.js(`await chat.playwright.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", "<input>".repeat(22) + '<input aria-label="Last field">');
    document.body.lastElementChild.focus();
  });`);
  const focused = await session.js("await chat.getAXState();");
  assert.match(focused, /Focus: \d+ text field .*Last field/);
  assert.equal((focused.match(/\+\s*\d+ text field/g) ?? []).length, 19);
  const reopened = await session.js("await cua.getTab(chat.id, {interactiveOnly:true});");
  assert.match(reopened, /button Sent/);
  assert.doesNotMatch(reopened, /Message 0/);
  const pair = await session.json("(async () => { const {state, screenshot} = await chat.getAXStateAndScreenshot({emit:false, disableDiffing:true, interactiveOnly:true}); return [state.includes('button Sent'),state.includes('Message 0'),screenshot.length > 0] })()");
  assert.deepEqual(pair, [true, false, true]);
});

test("a conflicting debugger does not leave a phantom session", async (t) => {
  const worker = await env.worker();
  t.after(async () => {
    await worker.evaluate("globalThis.restoreAttach?.()");
    await worker.close();
  });
  await session.js(`var conflict = await cua.createBrowserTab('1', "${site.origin}/pointer", {emit:false});`);
  // The tab was attached while it opened.
  await session.js("nodeRepl.write(conflict.id);").then((id) => worker.evaluate(`chrome.debugger.detach({ tabId: ${Number(id)} })`));
  await worker.evaluate(`(() => {
    const original = chrome.debugger.attach;
    globalThis.restoreAttach = () => { chrome.debugger.attach = original; };
    chrome.debugger.attach = async () => { throw new Error("Another debugger is already attached"); };
  })()`);
  await assert.rejects(session.js("await conflict.getAXState();"), /Close DevTools/);
  await worker.evaluate("restoreAttach()");
  assert.match(await session.js("await conflict.getAXState();"), /Target/);
  await session.js("await conflict.close();");
});
