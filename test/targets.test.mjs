import assert from "node:assert/strict";
import { test } from "node:test";
import { elementNumber, startEnvironment } from "./harness.mjs";

async function focusPassedOn({ run, json, page, number }) {
  const fields = (first) => page(`${first}<input id=b value=kept>`).then(() => run(`await get("#a").evaluate(el=>{el.onfocus=()=>setTimeout(()=>document.querySelector("#b").focus(),0)})`));
  await fields("<input id=a aria-label=First>");
  const index = await number("First");
  for (const code of [`tab.typeText(${index},"secret")`, `tab.pressKey(${index},"x")`, 'get("#a").pressSequentially("xy")', 'get("#a").press("x")']) {
    await run("await p.evaluate(()=>document.activeElement.blur())");
    await assert.rejects(run(`await ${code}`), /does not have keyboard focus/, code);
  }
  assert.equal(await json('get("#b").inputValue()'), "kept");
  await fields("<input id=a type=number value=5 aria-label=Count>");
  await run('await get("#b").evaluate(el=>{el.type="number";el.value=7})');
  await assert.rejects(run(`await tab.performSecondaryAction(${await number("Count")},"increment")`), /does not have keyboard focus/);
  assert.equal(await json('get("#b").inputValue()'), "7");
  await fields("<div contenteditable id=a>old</div>");
  for (const code of ['get("#a").fill("secret")', 'get("#a").clear()']) {
    await run("await p.evaluate(()=>document.activeElement.blur())");
    await assert.rejects(run(`await ${code}`), /does not have keyboard focus/, code);
  }
  assert.equal(await json('get("#b").inputValue()'), "kept");
}

async function frameAndNavigationChecks(t, { run, json, page, number, site, child }) {
  await t.test("a same-process iframe keeps document-bound checks on the child without rejecting its parent", async () => {
    await page(`<iframe src="${site.origin}/same-frame"></iframe>`);
    await run('const sameBtn = p.frameLocator("iframe").getByRole("button", { name: "SameChild" }); await sameBtn.waitFor()');
    await run("await sameBtn.click({ fast: true })");
    assert.equal(await json('sameBtn.getAttribute("data-clicks")'), "1");
    const index = await number("button SameChild");
    await run(`await tab.click(${index}, { fast: true })`);
    assert.equal(await json('sameBtn.getAttribute("data-clicks")'), "2");
  });

  await t.test("combined locators of one frame keep both sides", async () => {
    for (const [origin, name] of [[`${site.origin}/same-frame`, "SameChild"], [child.origin, "Child"]]) {
      await page(`<button>Outside</button><iframe src="${origin}"></iframe>`);
      await run(`const inner = p.frameLocator("iframe"), body = inner.locator("body"), btn = inner.getByRole("button", { name: "${name}" }); await btn.waitFor()`);
      for (const [code, count] of [
        ['inner.locator("#missing").or(btn)', 1],
        ["btn.and(btn)", 1],
        ["btn.and(body)", 0],
        ['inner.locator("#missing").or(btn.and(inner.locator("button")))', 1],
        ["body.filter({ has: btn })", 1],
        ["body.filter({ hasNot: btn })", 0],
        ['body.filter({ has: p.locator("#missing").or(p.locator("button")) })', 1],
        ['body.filter({ hasNot: p.locator("button").and(p.locator("button")) })', 0],
      ]) assert.equal(await json(`${code}.count()`), count, `${name}: ${code}`);
      await assert.rejects(run('await btn.or(p.getByRole("button", { name: "Outside" })).count()'), /both locators.*same frame/);
    }
  });

  await t.test("clicking in a cross-origin frame resolves frameOwner at most twice", async () => {
    await page(`<iframe src="${child.origin}"></iframe>`);
    await run('await p.frameLocator("iframe").getByRole("button").waitFor()');
    const index = await number("button Child");
    await run(`const origOwner = tab.frameOwner.bind(tab); let ownerCalls = 0; tab.frameOwner = (...a) => { ownerCalls++; return origOwner(...a); };`);
    try {
      await run(`await tab.click(${index}, { fast: true })`);
      assert.equal(await json("ownerCalls <= 2"), true);
    } finally {
      await run("tab.frameOwner = origOwner;");
    }
  });

  await t.test("force click and nodePoint refuse to act after navigation", async () => {
    await run(`await tab.goto("${site.origin}/nav-on-hover")`);
    const index = await number("button Go");
    await assert.rejects(run(`await tab.click(${index}, { force: true })`), /The page was left for another one|no longer on the page|does not belong to the document|not found|Cannot find context/i);
    await run(`await tab.waitForURL("**/nav-dest")`);
    assert.equal(await json("p.evaluate(() => Boolean(window.wrong))"), false);
    // Even if the next page happens to reuse the same backendNodeId for an identically named button,
    // the last check before a numbered click and nodePoint still refuse to act on the new document.
    await assert.rejects(
      run(`await tab.goto("${site.origin}/nav-dest?a"); const idx = Number((await tab.getAXState({ emit: false, disableDiffing: true })).split("\\n").find((l) => l.includes("button Go")).match(/\\d+/)[0]); const ref = await tab.nodeFor(idx); await tab.goto("${site.origin}/nav-dest?b"); const next = await get("button").resolveOne(); await tab.verifyNumber({ ...ref, backendNodeId: next.id })();`),
      /The page was left for another one/,
    );
    await assert.rejects(
      run(`const found = await get("button").resolveOne(); await tab.goto("${site.origin}/nav-dest?next"); const next = await get("button").resolveOne(); await tab.nodePoint(next.id, next.sessionId, undefined, found.cdp);`),
      /The page was left for another one/,
    );
  });
}

test("input stays on the requested target", async (t) => {
  const env = await startEnvironment();
  const child = await env.site({ "/": '<button onclick="this.textContent=\'Clicked\'">Child</button><input>' });
  const site = await env.site({
    "/": "<!doctype html><title>Targets</title>",
    "/same-frame": '<button onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">SameChild</button>',
    "/nav-on-hover": '<button style="position:fixed;left:40px;top:40px;width:160px;height:60px" onmousemove="location=\'/nav-dest\'">Go</button>',
    "/nav-dest": '<button style="position:fixed;left:40px;top:40px;width:160px;height:60px" onclick="window.wrong=true">Go</button>',
  });
  try {
    const session = await env.session();
    const run = (code) => session.js(code);
    const json = (code) => session.json(code);
    const page = (html) => run(`await p.evaluate(html => document.body.innerHTML = html, ${JSON.stringify(html)})`);
    const tree = () => run("await tab.getAXState({disableDiffing:true})");
    const number = async (name) => elementNumber(await tree(), name);
    await run(`const tab=await cua.createBrowserTab("1","${site.origin}"); const p=tab.playwright, get=s=>p.locator(s)`);

    await t.test("a cross-origin frame on the same site checks its owner", async () => {
      await page(`<iframe src="${child.origin}"></iframe><button id="cover" style="position:fixed;inset:0" onclick="this.textContent='Hit'">Overlay</button>`);
      await run('const frameButton=p.frameLocator("iframe").getByRole("button"); await frameButton.waitFor()');
      await assert.rejects(run("await frameButton.click({timeoutMs:200,fast:true})"), /#cover/);
      const index = await number("button Child");
      await assert.rejects(run(`await tab.click(${index},{timeoutMs:100,fast:true})`), /#cover/);
      assert.equal(await json('get("#cover").innerText()'), "Overlay");
      await run("await frameButton.click({force:true,fast:true})");
      assert.equal(await json('get("#cover").innerText()'), "Hit");
      await run('await get("#cover").evaluate(el=>el.remove()); await frameButton.click({fast:true})');
      assert.equal(await json("frameButton.innerText()"), "Clicked");
      await run('await p.frameLocator("iframe").locator("input").pressSequentially("xy")');
      assert.equal(await json('p.frameLocator("iframe").locator("input").inputValue()'), "xy");
    });

    await t.test("a number cannot press a renamed button", async () => {
      await page('<button onclick="this.id=\'hit\'">Delete Alice</button>');
      const index = await number("Delete Alice");
      await run('await get("button").evaluate(el=>el.textContent="Delete Bob")');
      await assert.rejects(run(`await tab.click(${index},{fast:true})`), /Delete Bob/);
      assert.equal(await json('get("#hit").count()'), 0);
    });

    await t.test("hover cannot redirect a role locator, even to a second match", async () => {
      await page(`<button style="position:absolute;left:300px;top:200px;width:200px" onpointerenter="this.textContent='Delete Bob';this.nextSibling.hidden=false">Delete Alice</button><button hidden>Delete Alice</button>`);
      await run('await p.evaluate(()=>document.body.onclick=()=>document.body.dataset.hit="yes")');
      await assert.rejects(run('await p.getByRole("button",{name:"Delete Alice"}).click({fast:true})'), /Delete Bob/);
      assert.equal(await json('get("body").getAttribute("data-hit")'), null);
    });

    await t.test("a live counter and a media toggle remain usable by number", async () => {
      for (const [before, after] of [["Like 12", "Like 13"], ["Play", "Pause"]]) {
        await page(`<button onclick="this.id='hit'">${before}</button>`);
        const index = await number(before);
        await run(`await get("button").evaluate(el=>el.textContent="${after}");await tab.click(${index},{fast:true})`);
        assert.equal(await json('get("#hit").count()'), 1);
      }
    });

    await t.test("fill selects only the target editing host", async () => {
      await page("<div contenteditable id=first><p>one</p></div><div contenteditable id=second>two</div>");
      await run('await get("#second").evaluate(el=>el.focus());await get("#first p").fill("changed")');
      assert.deepEqual(await json('get("div").allTextContents()'), ["changed", "two"]);
    });

    await t.test("a paragraph cannot borrow focus from a submit button", async () => {
      await page('<form onsubmit="event.preventDefault();this.id=\'sent\'"><button>Submit</button></form><p>text</p>');
      await run('await get("button").evaluate(el=>el.focus())');
      await assert.rejects(run('await get("p").press("Enter")'), /focus/);
      assert.equal(await json('get("#sent").count()'), 0);
    });

    await t.test("a modifier cannot redirect the rest of a chord", async () => {
      await page(`<input aria-label="Shortcut" onkeydown="if(event.key==='Shift')this.nextSibling.focus()"><input onkeydown="this.value=event.key">`);
      const index = await number("Shortcut");
      for (const action of ['get("input").first().press("Shift+Enter")', `tab.pressKey(${index},"Shift+Enter")`]) {
        await assert.rejects(run("await " + action), /focus/);
        assert.equal(await json('get("input").last().evaluate(el=>el.value)'), "");
      }
    });

    await t.test("a combobox can keep focus for its active option", async () => {
      await page(`<input role=combobox aria-activedescendant=chosen onkeydown="this.value=event.key"><div role=option id=chosen>Choice</div>`);
      await run('await get("input").evaluate(el=>el.focus());await get("#chosen").press("ArrowDown")');
      assert.equal(await json('get("input").evaluate(el=>el.value)'), "ArrowDown");
    });

    await t.test("sequential input stops when focus leaves", async () => {
      await page('<input oninput="this.nextSibling.focus()"><input>');
      await assert.rejects(run('await get("input").first().pressSequentially("abc")'), /1.*tab.typeText/);
      assert.deepEqual(await json('get("input").evaluateAll(els=>els.map(el=>el.value))'), ["a", ""]);
      await run('await tab.typeText(null,"b")');
      assert.equal(await json('get("input").last().evaluate(el=>el.value)'), "b");
    });

    await t.test("paste cannot fall back into a second editor", async () => {
      await page('<input aria-label="Destination" onpaste="this.nextSibling.focus()"><input>');
      const index = await number("Destination");
      for (const format of ["text", "html"]) {
        await assert.rejects(run(`await tab.paste(${index},"secret",{format:"${format}"})`), /focus/);
        assert.equal(await json('get("input").last().evaluate(el=>el.value)'), "");
      }
    });

    await t.test("absolute XPath stays within its scope", async () => {
      await page("<button>Outside</button><section><button>Inside</button></section><aside></aside>");
      assert.equal(await json('get("aside").locator("xpath=//button").count()'), 0);
      assert.equal(await json('get("section").locator("//button").innerText()'), "Inside");
    });

    await t.test("trial checks the target without pressing", async () => {
      await page('<button onpointerdown="this.id=\'hit\'">Test</button>');
      await run('await get("button").click({trial:true,fast:true})');
      assert.equal(await json('get("#hit").count()'), 0);
      await run('await get("button").evaluate(el=>el.disabled=true)');
      await assert.rejects(run('await get("button").click({trial:true,fast:true})'), /disabled/);
    });

    await t.test("position, modifiers and delay use the requested click settings", async () => {
      await page(`<button style="width:100px;border:0" onmousedown="window.down=[event.offsetX,event.shiftKey,event.timeStamp]" onmouseup="window.up=event.timeStamp">Test</button>`);
      await run('await get("button").click({position:{x:10,y:5}, modifiers:["Shift"], delay:40, timeout:1000, fast:true, noWaitAfter:true})');
      const [x, shift, held] = await json('p.evaluate(()=>[down[0],down[1],up-down[2]])');
      assert.deepEqual([x, shift], [10, true]);
      assert.ok(held >= 30);
    });

    await t.test("invalid input options fail before any mutation", async () => {
      await page('<button onclick="this.id=\'hit\'">Test</button><input>');
      for (const action of ['get("button").click({try:true})', 'get("button").click({clickCount:0})',
        'get("button").click({force:"false"})', 'get("input").fill("bad",{trial:true})',
        'tab.typeText(null,"bad",{trial:true})', 'tab.click([20,20],{clickCount:-1})']) await assert.rejects(run("await " + action), /supported/i);
      assert.equal(await json('get("#hit").count()'), 0);
      assert.equal(await json('get("input").evaluate(el=>el.value)'), "");
    });

    await t.test("disabled and readonly fields are never settable", async () => {
      await page('<fieldset disabled><input id=a></fieldset><input id=b readonly aria-label="Locked" value="keep">');
      assert.equal(await json('get("#a").isEnabled()'), false);
      await assert.rejects(run('await get("#a").fill("bad")'), /disabled/);
      await assert.rejects(run('await get("#b").fill("bad")'), /read.?only/i);
      await assert.rejects(run(`await tab.setValue(${await number("Locked")},"bad")`), /read.?only/i);
      assert.doesNotMatch(await tree(), /settable.*Locked/);
      assert.equal(await json('get("#b").isEditable()'), false);
      assert.equal(await json('get("#b").evaluate(el=>el.value)'), "keep");
    });

    await t.test("reverted and normalized values are reported", async () => {
      await page(`<input value="keep" onchange="this.value='keep'"><input maxlength=3><input oninput="this.value=this.value.trim()">`);
      await assert.rejects(run('await get("input").first().fill("bad")'), /revert|did not keep/);
      assert.match(await run('await get("input").nth(1).fill("abcdef")'), /"abc"/);
      assert.match(await run('await get("input").last().fill(" trimmed ")'), /"trimmed"/);
    });

    await t.test("known keys dispatch events, other characters are inserted", async () => {
      await page("<input>");
      await run(`await get("input").evaluate(el=>{
        window.events=[];
        for(const name of ["keydown","keypress","input","keyup"])el.addEventListener(name,e=>events.push(e.type));
      }); await get("input").pressSequentially("a🙂")`);
      assert.deepEqual(await json('p.evaluate(()=>[events,document.querySelector("input").value])'), [["keydown","keypress","input","keyup","input"],"a🙂"]);
    });

    // Slate and Lexical work this way: a trusted input event changes the model, which is then drawn.
    await t.test("an editor with a model of its own takes a fill, and typed lines send nothing", async () => {
      await page("<div contenteditable id=ed></div>");
      await run(`await get("#ed").evaluate(el=>{
        window.model="";window.sent=0;
        el.onbeforeinput=e=>{e.preventDefault();if(!e.isTrusted)return;
          const all=String(getSelection())!==""&&String(getSelection())===el.innerText;
          const data=e.inputType==="insertText"?e.data:e.inputType.startsWith("delete")?"":"\\n";
          model=(all?"":model)+data;
          setTimeout(()=>{el.textContent=model;getSelection().selectAllChildren(el);getSelection().collapseToEnd()},40)};
        el.onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();sent++}};
      });await get("#ed").fill("first")`);
      assert.equal(await json("p.evaluate(()=>model)"), "first");
      await run('await get("#ed").fill("second")');
      assert.equal(await json("p.evaluate(()=>model)"), "second");
      await run('await get("#ed").fill("")');
      assert.equal(await json("p.evaluate(()=>model)"), "");
      await run('await get("#ed").pressSequentially("a\\nb")');
      assert.deepEqual(await json("p.evaluate(()=>[model,sent])"), ["a\nb", 0]);
      await page("<div contenteditable id=ed onbeforeinput='event.preventDefault()'>kept</div>");
      await assert.rejects(run('await get("#ed").fill("new")'), /did not take the text/);
    });

    await t.test("text and keys do not follow a focus the field passes on a moment later", () => focusPassedOn({ run, json, page, number }));

    await t.test("a click waits for a disabled button and never presses one", async () => {
      const button = (ms) => page(`<button disabled onclick="this.id='hit'">Save</button>`).then(() => run(`await get("button").evaluate((el,ms)=>{setTimeout(()=>el.disabled=false,ms)},${ms})`));
      await button(300);
      await run('await get("button").click({fast:true})');
      assert.equal(await json('get("#hit").count()'), 1);
      await button(60_000);
      await assert.rejects(run('await get("button").click({fast:true,timeoutMs:200})'), /The control is disabled/);
    });

    await t.test("field methods support delegated shadow focus and clearing", async () => {
      await page("<article></article>");
      await run(`await get("article").evaluate(el=>el.attachShadow({mode:"open",delegatesFocus:true}).innerHTML='<input value="test">');
        await get("article").focus()`);
      assert.equal(await json('get("input").evaluate(el=>el.matches(":focus"))'), true);
      assert.equal(await json('get("input").isEditable()'), true);
      await run('await get("input").clear()');
      assert.equal(await json('get("input").inputValue()'), "");
    });

    await t.test("roles skip inaccessible ancestors unless requested", async () => {
      await page('<div aria-hidden=true><button>A</button></div><div inert><button>B</button></div><button hidden>C</button><button>D</button>');
      assert.equal(await json('p.getByRole("button").count()'), 1);
      assert.equal(await json('p.getByRole("button",{includeHidden:true}).count()'), 4);
    });

    await frameAndNavigationChecks(t, { run, json, page, number, site, child });
  } finally {
    await env.close();
  }
});
