import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { elementNumber, startEnvironment } from "./harness.mjs";

let env, site, session, tree;
const number = (name, state = tree) => elementNumber(state, name);

before(async () => {
  env = await startEnvironment();
  site = await env.site({
    "/": `<!doctype html><title>Forms</title>
      <form onsubmit="event.preventDefault(); window.submitted=true"><button id="submit">Send</button></form>
      <input type="checkbox" id="toggle" aria-label="Toggle" onclick="window.clicks=(window.clicks||0)+1">
      <input type="checkbox" id="mixed" aria-label="Mixed" onclick="window.mixedClicks++">
      <input type="checkbox" id="disabled" disabled aria-label="Locked">
      <input type="checkbox" id="veto" aria-label="Veto" onclick="event.preventDefault()">
      <input type="radio" id="radio" checked aria-label="Selected radio" onclick="window.radioClicked=true">
      <button id="switch" role="switch" aria-checked="false" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Switch</button>
      <select aria-label="Delivery" id="delivery" onchange="window.changes=(window.changes||0)+1">
        <option value="A">B</option><option value="B">Other</option><option value="B">Last</option>
      </select>
      <select multiple id="multi"><option>A</option><option>B</option><optgroup disabled label="Unavailable"><option>C</option></optgroup></select>`,
  });
  session = await env.session();
  tree = await session.js(`const tab = await cua.createBrowserTab('1', ${JSON.stringify(site.origin)}); const field = id => tab.playwright.locator('#'+id);`);
});

after(async () => {
  await env?.close();
});

test("fields keep a value they refuse, and roles, names and texts are read as a browser reads them", async () => {
  await session.js(`var plain = await cua.createBrowserTab("1", ${JSON.stringify(`data:text/html,<input type=number value=5><input type=image alt=Search><div role=" alert">Now</div><p>Use foo %23bar here</p>`)}, { emit: false });`);
  await assert.rejects(session.js(`await plain.locator("[type=number]").fill("abc");`), /rejected "abc"/);
  assert.equal(await session.json(`plain.locator("[type=number]").inputValue()`), "5");
  assert.equal(await session.json(`plain.getByRole("button", { name: "Search" }).count()`), 1);
  assert.equal(await session.json(`plain.getByRole("alert").count()`), 1);
  assert.match(await session.json("plain.playwright.domSnapshot()"), /"Use foo #bar here"/);
  assert.deepEqual(await session.json("plain.locator('p, div').allInnerTexts()"), ["Now", "Use foo #bar here"]);
  const start = Date.now();
  await assert.rejects(session.js(`await plain.locator("#missing").isEnabled({ timeout: 300 });`));
  assert.ok(Date.now() - start < 3_000, `${Date.now() - start} ms`);
});

test("check refuses a submit button without triggering it", async () => {
  const result = await session.js("try { await field('submit').check() } catch (error) { nodeRepl.write(error.message) }");
  assert.equal(await session.json("tab.playwright.evaluate(() => Boolean(window.submitted))"), false);
  assert.match(result, /checkable|checkbox/i);
});

test("a check reports a disabled or cancelled action, including by element number", async () => {
  for (const [id, name] of [["disabled", "Locked"], ["veto", "Veto"]]) {
    await assert.rejects(session.js(`await field('${id}').check()`), /disabled|checked state/i);
    await assert.rejects(session.js(`await tab.setValue(${number(name)}, 'true')`), /disabled|checked state/i);
    assert.equal(await session.json(`field('${id}').isChecked()`), false);
  }
});

test("unchecking a selected radio fails before dispatching a click", async () => {
  await assert.rejects(session.js("await field('radio').uncheck()"), /radio/i);
  await assert.rejects(session.js(`await tab.setValue(${number("Selected radio")}, 'false')`), /radio/i);
  assert.equal(await session.json("tab.playwright.evaluate(() => Boolean(window.radioClicked))"), false);
});

test("native and ARIA checked states can be read and set idempotently", async () => {
  for (const id of ["toggle", "switch"]) {
    await session.js(`await field('${id}').check(); await field('${id}').setChecked(true)`);
    assert.equal(await session.json(`field('${id}').isChecked()`), true);
    await session.js(`await field('${id}').uncheck()`);
    assert.equal(await session.json(`field('${id}').isChecked()`), false);
  }
  assert.equal(await session.json("tab.playwright.evaluate(() => window.clicks)"), 2);
});

test("native mixed checkboxes use one click only when it can set the requested state", async () => {
  const mixed = number("Mixed");
  const state = () => session.json("field('mixed').evaluate(el => [el.checked, el.indeterminate, window.mixedClicks])");
  for (const checked of [false, true]) {
    await session.js(`await field('mixed').evaluate(el => {el.checked=${checked};el.indeterminate=true;window.mixedClicks=0})`);
    assert.equal(await session.json("field('mixed').isChecked()"), false);
    await assert.rejects(session.js(`await field('mixed').setChecked(${checked})`), /mixed/);
    await assert.rejects(session.js(`await tab.setValue(${mixed}, "${checked}")`), /mixed/);
    assert.deepEqual(await state(), [checked, true, 0]);
    await session.js(checked ? `await tab.setValue(${mixed}, "false")` : "await field('mixed').check()");
    assert.deepEqual(await state(), [!checked, false, 1]);
  }
});

test("the switch listed as settable in the tree can be set by number", async () => {
  const index = number("Switch");
  await session.js(`await tab.setValue(${index}, "true")`);
  assert.equal(await session.json("field('switch').isChecked()"), true);
  await session.js(`await tab.setValue(${index}, "false")`);
  assert.equal(await session.json("field('switch').isChecked()"), false);
});

test("select strings prefer values to labels, while labels can distinguish duplicate values", async () => {
  const index = () => session.json("field('delivery').evaluate(el => el.selectedIndex)");
  await session.js("await field('delivery').selectOption('B')");
  assert.equal(await index(), 1);
  await session.js(`await tab.setValue(${number("Delivery")}, 'Last')`);
  assert.equal(await index(), 2);
  await session.js("await field('delivery').selectOption({label:'B'})");
  assert.equal(await index(), 0);
});

test("all selection criteria must match and invalid requests leave the selection untouched", async () => {
  await session.js("await field('delivery').selectOption({index:2, value:'B'})");
  const state = () => session.json("tab.playwright.evaluate(() => [document.querySelector('#delivery').selectedIndex,window.changes])");
  const before = await state();
  assert.equal(before[0], 2);
  await assert.rejects(session.js("await field('delivery').selectOption({index:0, value:'B'})"), /option/i);
  await assert.rejects(session.js("await field('delivery').selectOption(['A','B'])"), /multiple/i);
  assert.deepEqual(await state(), before);
  await session.js("await field('multi').selectOption(['A','B'])");
  await assert.rejects(session.js("await field('multi').selectOption(['A','C'])"), /disabled/i);
  assert.deepEqual(await session.json("field('multi').evaluate(el => Array.from(el.selectedOptions, o => o.value))"), ["A", "B"]);
});

test("visible option labels take priority over other options' underlying text", async () => {
  await session.js(`await tab.playwright.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<select id="speed"><option value="exp" label="Express">Standard</option><option value="std" label="Standard">Regular</option></select>');
  }); await field("speed").selectOption("Standard");`);
  assert.equal(await session.json("field('speed').evaluate(el => el.value)"), "std");
});

test("hidden option text cannot select a different label or fire events", async () => {
  await session.js(`await tab.playwright.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<select id="hiddenText" aria-label="Method"><option value="">Choose</option><option value="std" label="Standard">Express</option></select>');
    const select = document.querySelector("#hiddenText");
    window.methodEvents = 0;
    select.oninput = select.onchange = () => window.methodEvents++;
  })`);
  const index = number("Method", await session.js("await tab.getAXState({disableDiffing:true})"));
  await assert.rejects(session.js(`await field("hiddenText").selectOption("Express")`), /not found/);
  await assert.rejects(session.js(`await tab.setValue(${index}, "Express")`), /not found/);
  assert.deepEqual(await session.json("field('hiddenText').evaluate(el => [el.value, window.methodEvents])"), ["", 0]);
});

test("a selected option rewritten in place cannot confirm the original choice", async () => {
  for (const [event, key] of [["input", "value"], ["change", "label"]]) {
    await session.js(`await field("delivery").evaluate(el => {
      el.selectedIndex = 0;
      window.changes = 0;
      el.addEventListener("${event}", () => el.selectedOptions[0].${key} = "Rewritten", {once:true});
    })`);
    try {
      await assert.rejects(session.js('await field("delivery").selectOption("Last")'), /did not keep/);
      assert.equal(await session.json("tab.playwright.evaluate(() => window.changes)"), event === "input" ? 0 : 1);
    } finally {
      await session.js('await field("delivery").evaluate(el => {el.options[2].value="B";el.options[2].removeAttribute("label")})');
    }
  }
});

for (const [markup, action] of [
  ['<select id="swap"><option>A</option><option>B</option></select>', "selectOption('B')"],
  ['<input id="swap" type="checkbox">', "fill('true')"],
]) {
  test(`a control replaced during ${action} cannot confirm the change`, async () => {
    await session.js(`await tab.playwright.evaluate(html => {
      document.querySelector('#swap')?.remove();
      document.body.insertAdjacentHTML("beforeend", html);
      const el = document.querySelector('#swap');
      el.onchange = () => el.outerHTML = html;
    }, ${JSON.stringify(markup)});`);
    await assert.rejects(session.js(`await field('swap').${action}`), /replaced|detached/);
  });
}
