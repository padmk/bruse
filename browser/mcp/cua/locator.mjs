// Playwright-style locators evaluated with the in-page locator engine. Single-element actions are
// strict: they wait for exactly one match and fail on ambiguity.

import { verifyIdentity } from "./ax-tree.mjs";
import { DOCUMENT_ID, PAGE_CODE_MS, callOn, fillNode, focusNode, pageException, takeFocus } from "./elements.mjs";
import { dragBetween, inputOptions, moveTo, sleep } from "./pointer.mjs";
import { inputText, pressChord, typeCharacter } from "./keys.mjs";
import { CHECKED_STATE, FIELD_STATE, LOCATOR_ENGINE, SELECT_OPTIONS } from "./page-scripts.mjs";
import { ignore } from "../../extension/shared.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const POLL_MS = 100;

// Regular expressions created in the REPL come from another realm, so instanceof RegExp is false.
/** @param {unknown} value @returns {value is RegExp} */
export function isRegExp(value) {
  return Object.prototype.toString.call(value) === "[object RegExp]";
}

function serializeMatcher(matcher) {
  return isRegExp(matcher) ? { regex: matcher.source, flags: matcher.flags } : matcher;
}

// Accepts a function, a function source string or an expression string.
export function functionSource(fn, parameters) {
  if (typeof fn === "function") return fn.toString();
  const source = String(fn).trim();
  if (/^(async\s+)?(function\b|\(?[\w\s,{}[\]]*\)?\s*=>)/.test(source)) return source;
  return `function (${parameters}) { return (${source}); }`;
}

/** @typedef {string | RegExp} TextMatcher */
/** @typedef {{ exact?: boolean }} ExactOptions */
/** @typedef {{ timeout?: number, timeoutMs?: number }} TimeoutOptions */
/** @typedef {TimeoutOptions & { delay?: number, noWaitAfter?: boolean }} KeyOptions */

function actionTimeout(options, extra = "") {
  inputOptions(options, ("timeoutMs timeout " + extra).trim());
  return options.timeoutMs ?? options.timeout ?? DEFAULT_TIMEOUT_MS;
}

/** @typedef {{ has?: Locator, hasNot?: Locator, hasText?: TextMatcher, hasNotText?: TextMatcher, visible?: boolean }} FilterOptions */
/** @typedef {KeyOptions & { button?: string, modifiers?: string[], clickCount?: number, force?: boolean, fast?: boolean, trial?: boolean, allowPopup?: boolean, position?: { x: number, y: number } }} ClickOptions */

const MAX_LISTED = 6;
const LIST_ELEMENTS = `(elements, max) => elements.slice(0, max).map((el) => {
  const text = (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.getAttribute("name") || "").replace(/\\s+/g, " ").trim();
  return "<" + el.localName + (el.id ? "#" + el.id : "") + "> " + JSON.stringify(text.length > 60 ? text.slice(0, 60) + "…" : text);
})`;

// A locator's steps as the code that makes them.
function describeSteps(steps) {
  const matcher = (value) => (value && typeof value === "object" ? `/${value.regex}/${value.flags}` : JSON.stringify(value));
  return steps.map((step) => {
    if (step.kind === "css") return `locator(${matcher(step.selector)})`;
    if (step.kind === "role") return `getByRole(${matcher(step.role)}${step.name === undefined ? "" : `, { name: ${matcher(step.name)} }`})`;
    if (step.kind === "text") return `getByText(${matcher(step.text)})`;
    if (step.kind === "label") return `getByLabel(${matcher(step.text)})`;
    if (step.kind === "placeholder") return `getByPlaceholder(${matcher(step.text)})`;
    if (step.kind === "testid") return `getByTestId(${matcher(step.id)})`;
    if (step.kind === "frame") return `frameLocator(${matcher(step.selector)})`;
    if (step.kind === "nth") return `nth(${step.index})`;
    return `${step.kind}(…)`;
  }).join(".") || "The locator";
}

// Steps after `entry`, the steps that lead into a frame. The locators combined with them started outside
// the frame too: they lose the same entry, or they would look for the frame inside itself. A locator
// for has or hasNot may also start inside the filtered element, so only and() and or() need the entry.
function stepsInFrame(steps, entry) {
  const inner = (nested, required) => {
    const same = JSON.stringify(nested.slice(0, entry.length)) === JSON.stringify(entry);
    if (!same && required) throw new Error("and() and or() inside a frame need both locators in that same frame: start each from the same frameLocator()");
    return same ? stepsInFrame(nested.slice(entry.length), entry) : nested;
  };
  return steps.map((step) => {
    if (step.kind === "and" || step.kind === "or") return { ...step, steps: inner(step.steps, true) };
    if (step.kind === "filter") return { ...step, has: step.has && inner(step.has, false), hasNot: step.hasNot && inner(step.hasNot, false) };
    return step;
  });
}

export class Locator {
  constructor(tab, steps) {
    this.tab = tab;
    this.steps = steps;
  }

  chain(step) {
    return new Locator(this.tab, [...this.steps, step]);
  }

  locator(selector, options = {}) {
    const next = this.chain({ kind: "css", selector });
    return Object.keys(options).length ? next.filter(options) : next;
  }
  /** @param {string} role @param {ExactOptions & { name?: TextMatcher, includeHidden?: boolean }} [options] */
  getByRole(role, { name, exact, includeHidden } = {}) {
    return this.chain({ kind: "role", role, name: name === undefined ? undefined : serializeMatcher(name), exact, includeHidden });
  }
  /** @param {TextMatcher} text @param {ExactOptions} [options] */
  getByText(text, { exact } = {}) {
    return this.chain({ kind: "text", text: serializeMatcher(text), exact });
  }
  /** @param {TextMatcher} text @param {ExactOptions} [options] */
  getByLabel(text, { exact } = {}) {
    return this.chain({ kind: "label", text: serializeMatcher(text), exact });
  }
  /** @param {TextMatcher} text @param {ExactOptions} [options] */
  getByPlaceholder(text, { exact } = {}) {
    return this.chain({ kind: "placeholder", text: serializeMatcher(text), exact });
  }
  getByTestId(id) {
    return this.chain({ kind: "testid", id });
  }
  frameLocator(selector) {
    return this.chain({ kind: "frame", selector });
  }
  nth(index) {
    return this.chain({ kind: "nth", index });
  }
  first() {
    return this.nth(0);
  }
  last() {
    return this.nth(-1);
  }
  /** @param {FilterOptions} [options] */
  filter({ has, hasNot, hasText, hasNotText, visible } = {}) {
    return this.chain({
      kind: "filter",
      has: has?.steps,
      hasNot: hasNot?.steps,
      hasText: hasText === undefined ? undefined : serializeMatcher(hasText),
      hasNotText: hasNotText === undefined ? undefined : serializeMatcher(hasNotText),
      visible,
    });
  }
  and(other) {
    return this.chain({ kind: "and", steps: other.steps });
  }
  or(other) {
    return this.chain({ kind: "or", steps: other.steps });
  }

  // Where the steps run. Each frame step moves into the frame's document: a frame in another process
  // (a cross-origin iframe) through its own CDP session, a frame in the same process through its owner
  // element (`rootId`). Returns { sessionId, rootId, steps } for the remaining steps.
  async scope() {
    let sessionId = null;
    let rootId = null;
    let steps = this.steps;
    for (;;) {
      const cut = steps.findIndex((step) => step.kind === "frame");
      if (cut < 0) return { sessionId, rootId, steps };
      const owners = await this.matchIn({ sessionId, rootId }, [...steps.slice(0, cut), { kind: "css", selector: steps[cut].selector }]);
      // Several or no matching frames are left to the in-page engine, which can only enter same-origin ones.
      if (owners.length !== 1) return { sessionId, rootId, steps };
      const { node } = await this.tab.cdpSender(sessionId)("DOM.describeNode", { backendNodeId: owners[0] });
      const { frames } = await this.tab.pageState();
      const frame = frames.find((f) => f.frameId === node.frameId);
      if (frame) [sessionId, rootId] = [frame.sessionId, null];
      else rootId = owners[0];
      steps = stepsInFrame(steps.slice(cut + 1), steps.slice(0, cut + 1));
    }
  }

  // Runs the locator engine on `steps` in a scope and passes its result to `consume` (a function source
  // taking the matched elements and `arg`). Returns the CDP result object.
  async runEngine({ sessionId, rootId }, steps, consume, arg, options, timeoutMs) {
    const cdp = this.tab.cdpSender(sessionId, timeoutMs ? { timeoutMs } : undefined);
    const run = `(root, steps, arg) => (root ? (${consume})((${LOCATOR_ENGINE})(steps, root), arg) : (${consume})([], arg))`;
    // Without a frame root the engine runs on the page's document in one command. The steps and the
    // argument go in as JSON literals, the values Runtime.callFunctionOn would pass.
    if (!rootId) {
      const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
        expression: `(${run})(document, ${JSON.stringify(steps)}, ${JSON.stringify(arg ?? null)})`,
        awaitPromise: true,
        ...options,
      });
      if (exceptionDetails) throw pageException(exceptionDetails);
      return result;
    }
    // A frame's document resolves in the frame's own context, so this also works for a cross-origin
    // frame that shares the parent's process (same site), whose contentDocument the parent cannot read.
    const objectGroup = options.objectGroup ?? `engine-${Math.random().toString(36).slice(2)}`;
    const { node } = await cdp("DOM.describeNode", { backendNodeId: rootId });
    const documentId = node.contentDocument?.backendNodeId ?? rootId;
    const { objectId } = (await cdp("DOM.resolveNode", { backendNodeId: documentId, objectGroup })).object;
    try {
      const { result, exceptionDetails } = await cdp("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function (steps, arg) { return (${run})(this.nodeType === 9 ? this : this.contentDocument, steps, arg); }`,
        arguments: [{ value: steps }, { value: arg ?? null }],
        awaitPromise: true,
        ...options,
        objectGroup,
      });
      if (exceptionDetails) throw pageException(exceptionDetails);
      return result;
    } finally {
      // Without a group of the caller's, nothing from this call is needed afterwards.
      if (!options.objectGroup) cdp("Runtime.releaseObjectGroup", { objectGroup }).catch(ignore("the group goes with its page when the page is gone"));
    }
  }

  // Runs the engine as runEngine does and returns the entries of the array `consume` makes: an element as
  // { backendNodeId, … }, a primitive as it is. Handles live in one object group released at the end.
  async runForNodes(scope, steps, consume) {
    const objectGroup = `locator-${Math.random().toString(36).slice(2)}`;
    try {
      const { deepSerializedValue } = await this.runEngine(scope, steps, consume, null, { objectGroup, serializationOptions: { serialization: "deep", additionalParameters: { maxNodeDepth: 0 } } });
      return deepSerializedValue.value.map((item) => item.value);
    } finally {
      this.tab.cdpSender(scope.sessionId)("Runtime.releaseObjectGroup", { objectGroup }).catch(ignore("the group goes with its page when the page is gone"));
    }
  }

  // Backend node IDs matched by `steps` in a scope.
  async matchIn(scope, steps) {
    return (await this.runForNodes(scope, steps, "(elements) => elements")).map((node) => node.backendNodeId);
  }

  // The single element matched by `steps` in a scope, as { count, id, document }: its backend node ID and
  // document (see DOCUMENT_ID) when exactly one element matches. All come from one run in the page.
  async matchOneIn(scope, steps) {
    const [count, document, node] = await this.runForNodes(scope, steps, `(elements) => (elements.length === 1 ? [1, ${DOCUMENT_ID}(elements[0]), elements[0]] : [elements.length])`);
    return { count, id: node?.backendNodeId ?? null, document: document ?? null };
  }

  // Waits for exactly one match and returns { id, sessionId, cdp }.
  async resolveOne({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const scope = await this.scope();
      const { count, id, document } = await this.matchOneIn(scope, scope.steps);
      if (count === 1) return { id, document, sessionId: scope.sessionId, cdp: this.tab.cdpSender(scope.sessionId, { document }) };
      if (count > 1 || Date.now() > deadline) throw await this.mismatch(scope, count, timeoutMs);
      await sleep(POLL_MS);
    }
  }

  // Waits for exactly one match and returns, by value, what `functionDeclaration` returns when called
  // with the element as `this` and `args`, as callOn does. Matching and reading take one engine run per
  // attempt. JSON has no undefined, so the arguments that are undefined are listed apart.
  /** @param {string} functionDeclaration @param {unknown[]} [args] @param {TimeoutOptions} [options] @param {number} [commandTimeoutMs] */
  async readOne(functionDeclaration, args = [], { timeout = DEFAULT_TIMEOUT_MS, timeoutMs = timeout } = {}, commandTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    await this.tab.answered();
    const consume = `async (elements, { values, absent }) => {
      if (elements.length !== 1) return { count: elements.length };
      return { value: await (${functionDeclaration}).apply(elements[0], values.map((value, i) => (absent.includes(i) ? undefined : value))) };
    }`;
    const passed = { values: args.map((value) => value ?? null), absent: args.flatMap((value, i) => (value === undefined ? [i] : [])) };
    for (;;) {
      const scope = await this.scope();
      const { value: read } = await this.runEngine(scope, scope.steps, consume, passed, { returnByValue: true }, commandTimeoutMs);
      if (!("count" in read)) return read.value;
      if (read.count > 1 || Date.now() > deadline) throw await this.mismatch(scope, read.count, timeoutMs);
      await sleep(POLL_MS);
    }
  }

  // The error for a locator that matched no or several elements, with what the agent needs to correct it:
  // the page's address and the elements that matched, or those a role locator would match without its name.
  /** @param {{ sessionId: string | null, rootId: number | null, steps: any[] }} scope @param {number} count @param {number} timeoutMs */
  async mismatch(scope, count, timeoutMs) {
    const last = scope.steps.at(-1);
    const nearby = !count && last?.kind === "role" && last.name !== undefined ? [...scope.steps.slice(0, -1), { ...last, name: undefined }] : null;
    const steps = count ? scope.steps : nearby;
    const seen = steps ? await this.runEngine(scope, steps, LIST_ELEMENTS, MAX_LISTED, { returnByValue: true }).then(({ value }) => value, () => []) : [];
    const url = await this.tab.url().catch(() => undefined);
    const what = describeSteps(this.steps);
    if (count) return new Error(`${what} matched ${count} elements on ${url}; add filter(), nth() or a more specific name:\n${seen.map((text, i) => `  nth(${i}) ${text}`).join("\n")}`);
    const others = seen.length ? ` Elements with this role: ${seen.join(", ")}.` : "";
    return new Error(`${what} matched no element within ${timeoutMs} ms on ${url}.${others}`);
  }

  async count() {
    await this.tab.answered();
    const scope = await this.scope();
    return (await this.runEngine(scope, scope.steps, "(elements) => elements.length", null, { returnByValue: true })).value;
  }
  async all() {
    const n = await this.count();
    return Array.from({ length: n }, (_, i) => this.nth(i));
  }

  // The agent's own code may take its time; it gets the long command limit.
  /** @param {Function | string} fn @param {unknown} [arg] @param {TimeoutOptions} [options] */
  async evaluate(fn, arg, { timeout, timeoutMs = timeout } = {}) {
    return this.tab.ranCode(this.readOne(`function (arg) { return (${functionSource(fn, "element, arg")})(this, arg); }`, [arg], { timeoutMs }, PAGE_CODE_MS));
  }
  async evaluateAll(fn, arg) {
    await this.tab.answered();
    const scope = await this.scope();
    return (await this.tab.ranCode(this.runEngine(scope, scope.steps, functionSource(fn, "elements, arg"), arg, { returnByValue: true }, PAGE_CODE_MS))).value;
  }

  // The built-in reads keep the quick command limit, so a stuck page fails as fast as it does for a click.
  /** @param {TimeoutOptions} [options] */
  async textContent(options) {
    return this.readOne("function () { return this.textContent; }", [], options);
  }
  /** @param {TimeoutOptions} [options] */
  async innerText(options) {
    return this.readOne("function () { return this.innerText; }", [], options);
  }
  async allTextContents() {
    return this.evaluateAll((els) => els.map((el) => el.textContent));
  }
  async allInnerTexts() {
    return this.evaluateAll((els) => els.map((el) => el.innerText));
  }
  /** @param {string} name @param {TimeoutOptions} [options] */
  async getAttribute(name, options) {
    return this.readOne("function (name) { return this.getAttribute(name); }", [name], options);
  }
  async isVisible() {
    return (await this.first().filter({ visible: true }).count()) > 0;
  }
  async isEnabled(options = {}) {
    return this.readOne(`function () { return !(${FIELD_STATE})(this).disabled; }`, [], { timeoutMs: actionTimeout(options) });
  }
  async isEditable(options = {}) {
    return this.readOne(`function () { return (${FIELD_STATE})(this).editable; }`, [], { timeoutMs: actionTimeout(options) });
  }
  async inputValue(options = {}) {
    return this.readOne(`function () {
      if (!this.matches("input,textarea,select")) throw new Error("inputValue needs an input, textarea or select");
      return this.value;
    }`, [], { timeoutMs: actionTimeout(options) });
  }

  async waitFor({ state = "visible", timeout = DEFAULT_TIMEOUT_MS, timeoutMs = timeout } = {}) {
    if (!["visible", "hidden", "attached", "detached"].includes(state)) {
      throw new Error(`Unknown waitFor state ${JSON.stringify(state)}; use "visible", "hidden", "attached" or "detached"`);
    }
    timeoutMs = this.tab.waitTime(timeoutMs);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const done = state === "attached" || state === "detached"
        ? ((await this.count()) > 0) === (state === "attached")
        : (await this.isVisible()) === (state !== "hidden");
      if (done) return;
      if (Date.now() > deadline) throw new Error(`${describeSteps(this.steps)} did not become ${state} within ${timeoutMs} ms on ${await this.tab.url()}`);
      await sleep(POLL_MS);
    }
  }

  // Check once without waiting or substituting a new match, including the frame
  // selectors. A failed match reports what the original node has become.
  verifyMatch({ id, document, sessionId, cdp }) {
    return async () => {
      const scope = await this.scope();
      const now = scope.sessionId === sessionId ? await this.matchOneIn(scope, scope.steps) : null;
      if (!now || now.id !== id || now.document !== document) await verifyIdentity(cdp, id, null);
    };
  }

  /** @param {ClickOptions} [options] */
  async click(options = {}) {
    const timeoutMs = actionTimeout(options, "button modifiers clickCount force fast trial allowPopup position delay noWaitAfter");
    const { button, modifiers = [], delay, ...rest } = options;
    const deadline = Date.now() + timeoutMs;
    const node = await this.resolveOne({ timeoutMs });
    await this.tab.clickNode(node.id, node.sessionId, {
      ...rest, cdp: node.cdp, mouseButton: button, key: modifiers.join("+"), durationMs: delay,
      verifyIdentity: this.verifyMatch(node), timeoutMs: Math.max(0, deadline - Date.now()),
    });
  }
  async dblclick(options = {}) {
    actionTimeout(options, "button modifiers force fast trial allowPopup position delay noWaitAfter");
    return this.click({ ...options, clickCount: 2 });
  }

  /** @param {TimeoutOptions} [options] */
  async hover(options = {}) {
    const { id, sessionId, cdp } = await this.resolveOne({ timeoutMs: actionTimeout(options) });
    await moveTo(this.tab, await this.tab.nodePoint(id, sessionId, undefined, cdp));
    await this.tab.afterInput({ changes: true });
  }

  /** @param {Locator} target @param {TimeoutOptions} [options] */
  async dragTo(target, options = {}) {
    const timeoutMs = actionTimeout(options);
    const [from, to] = [await this.resolveOne({ timeoutMs }), await target.resolveOne({ timeoutMs })];
    const source = await this.tab.pressTarget(from.id, from.sessionId, { cdp: from.cdp, verifyIdentity: this.verifyMatch(from) });
    await dragBetween(this.tab, source, await this.tab.nodePoint(to.id, to.sessionId, undefined, to.cdp));
    await this.tab.afterInput();
  }

  /** @param {string} value @param {TimeoutOptions} [options] */
  async fill(value, options = {}) {
    const { id, cdp } = await this.resolveOne({ timeoutMs: actionTimeout(options) });
    await fillNode(cdp, this.tab.cdpSender(), id, value);
    await this.tab.afterInput();
  }
  async clear(options = {}) {
    return this.fill("", options);
  }
  async focus(options = {}) {
    const { id, cdp } = await this.resolveOne({ timeoutMs: actionTimeout(options) });
    await focusNode(cdp, id);
    await this.tab.afterInput();
  }

  /** @param {string} text @param {TimeoutOptions & { delay?: number }} [options] */
  async pressSequentially(text, options = {}) {
    text = inputText(text);
    const { id, cdp } = await this.resolveOne({ timeoutMs: actionTimeout(options, "delay") });
    const singleLine = text.includes("\n") && await callOn(cdp, id, 'function () { return this.matches("input"); }');
    let sent = 0;
    for (const char of text.replace(/\r\n?/g, "\n")) {
      try {
        await (sent ? focusNode(cdp, id, true) : takeFocus(cdp, id));
      } catch (error) {
        throw new Error(`${error.message} Sent ${sent} character${sent === 1 ? "" : "s"}. For auto-advancing fields, use tab.typeText(null, char) for each remaining character.`);
      }
      await typeCharacter(this.tab.cdpSender(), char, { delay: options.delay, singleLine });
      sent++;
    }
    await this.tab.afterInput();
  }
  async type(text, options) {
    return this.pressSequentially(text, options);
  }
  /** @param {string} key @param {KeyOptions} [options] */
  async press(key, options = {}) {
    key = inputText(key);
    const { id, cdp } = await this.resolveOne({ timeoutMs: actionTimeout(options, "delay noWaitAfter") });
    await takeFocus(cdp, id);
    await pressChord(this.tab.cdpSender(), key, { durationMs: options.delay, verifyFocus: () => focusNode(cdp, id, true) });
    await this.tab.afterInput({ mayNavigate: !options.noWaitAfter });
  }

  async isChecked(options) {
    return (await this.readOne(CHECKED_STATE, [], options)) === true;
  }

  /** @param {boolean} checked @param {TimeoutOptions & { force?: boolean, fast?: boolean, trial?: boolean }} [options] */
  async setChecked(checked, options = {}) {
    const timeoutMs = actionTimeout(options, "force fast trial");
    const { force, fast, trial } = options;
    if (typeof checked !== "boolean") throw new Error("setChecked expects true or false");
    const deadline = Date.now() + timeoutMs;
    const node = await this.resolveOne({ timeoutMs });
    const { id, sessionId, cdp } = node;
    if ((await callOn(cdp, id, CHECKED_STATE, [checked])) === checked) return;
    // Keep the node we inspected: a state-dependent locator can match another control after the click.
    await this.tab.clickNode(id, sessionId, { timeoutMs: Math.max(0, deadline - Date.now()), cdp, force, fast, trial, verifyIdentity: this.verifyMatch(node) });
    if (trial) return;
    if ((await callOn(cdp, id, CHECKED_STATE)) !== checked) throw new Error("The click did not set the requested checked state");
  }
  async check(options) {
    return this.setChecked(true, options);
  }
  async uncheck(options) {
    return this.setChecked(false, options);
  }

  /** @param {unknown} values @param {TimeoutOptions} [options] */
  async selectOption(values, options = {}) {
    const timeoutMs = actionTimeout(options);
    const { id, cdp } = await this.resolveOne({ timeoutMs });
    await callOn(cdp, id, SELECT_OPTIONS, [Array.isArray(values) ? values : [values]]);
    await this.tab.afterInput();
  }

  /** @param {string | string[]} files @param {TimeoutOptions} [options] */
  async setInputFiles(files, options = {}) {
    const timeoutMs = actionTimeout(options);
    const { id, cdp } = await this.resolveOne({ timeoutMs });
    // The files go to no page but the one the field was found in.
    await callOn(cdp, id, "function () {}");
    await cdp("DOM.setFileInputFiles", { backendNodeId: id, files: Array.isArray(files) ? files : [files] });
    await this.tab.afterInput();
  }
}
