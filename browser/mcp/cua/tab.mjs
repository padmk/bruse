// A bound browser tab: accessibility state, screenshots, input by element index or point, navigation,
// dialogs, Playwright-style locators and console logs.

import { ariaSnapshot } from "./aria-snapshot.mjs";
import { squareToQuad } from "./geometry.mjs";
import { AXTracker, fetchPageTree, findReplacement, holdsNode, simplifyTree, verifyIdentity } from "./ax-tree.mjs";
import { createContentApi } from "./content.mjs";
import { DISABLED, OFF_PAGE, PAGE_CODE_MS, callOn, coveringElement, elementCenter, documentOf, fillNode, focusNode, pageException, prepareClick, takeFocus, watchFramePointer, STALE_ELEMENT_MESSAGE } from "./elements.mjs";
import { inputText, modifierMask, pressChord } from "./keys.mjs";
import { clickAt, dragBetween, inputOptions, moveTo, sleep } from "./pointer.mjs";
import { Locator, functionSource, isRegExp } from "./locator.mjs";
import { emitImage, emitText } from "./output.mjs";
import { isReliable, waitForChange, waitForCondition } from "./change-wait.mjs";
import { pickNumber, pickText } from "./find.mjs";
import { answerNotice, pageNotice } from "./page-notice.mjs";
import { printPdf } from "./pdf.mjs";
import { captureScreenshot, screenshotBaseline, compareScreenshot, forgetScreenshots } from "./screenshot-diff.mjs";
import { FOCUSED_FRAME, PASTE_INTO_FOCUSED, SELECT_TEXT } from "./page-scripts.mjs";
import { ignore, isPressInput } from "../../extension/shared.js";

/** @param {unknown} value @returns {value is object} */
const isOptions = (value) => typeof value === "object" && value !== null;

const SETTLE_LOAD_MS = 5_000;
const READY_CHECK_MS = 1_000;
// How long after a click or key press a navigation it started is looked for. In a page that draws nothing,
// Chromium holds the page's timers for up to 50 ms after input, and a navigation may wait for one.
const NAVIGATION_START_MS = 80;
// After an action, state reads wait until the DOM has had no mutations for QUIET_MS, for at most
// SETTLE_WINDOW_MS from the action.
const QUIET_MS = 60;
const SETTLE_WINDOW_MS = 1_000;
// A read that found no change says so for the end of that window only when it began less than this before.
const FRESH_READ_MS = 200;
// They also wait for the answers of fetch, XHR and script requests, each for at most DATA_REQUEST_MS (a
// request open for longer is a stream or a long poll), until DATA_WINDOW_MS from the action.
const DATA_REQUEST_MS = 1_500;
const DATA_WINDOW_MS = 3_000;
const DEFAULT_WAIT_MS = 30_000;
const MAX_FOUND_PARTS = 10;
const MAX_FOUND_LINES = 40;
const MAX_REGION_LINES = 1_000;
// Resolves when nothing in the document has scrolled for a moment.
const WAIT_FOR_SCROLL_END = `(quietMs, maxMs) => new Promise((resolve) => {
  const done = () => { removeEventListener("scroll", moved, true); clearTimeout(timer); clearTimeout(limit); resolve(); };
  const moved = () => { clearTimeout(timer); timer = setTimeout(done, quietMs); };
  addEventListener("scroll", moved, true);
  let timer = setTimeout(done, quietMs);
  const limit = setTimeout(done, maxMs);
})`;
const SCROLL_QUIET_MS = 120;
const SCROLL_MAX_MS = 1_500;
const WAIT_FOR_QUIET_DOM = `(quietMs, maxMs) => new Promise((resolve) => {
  let timer;
  const done = () => { observer.disconnect(); clearTimeout(timer); clearTimeout(limit); resolve(); };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, quietMs); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  timer = setTimeout(done, quietMs);
  const limit = setTimeout(done, Math.max(quietMs, maxMs));
})`;
const SCROLL_PAGE_FRACTION = 0.85;
const NETWORK_IDLE_MS = 500;
const MAX_TIMER_MS = 2 ** 31 - 1;
const QUICK_COMMAND_MS = 8_000;
const DOWNLOAD_WAIT_MS = 30_000;
// Default timeout of waits for loads, URLs and navigations, as in Playwright.
const NAVIGATION_TIMEOUT_MS = 30_000;
// How long before the running js call times out its waits end, so that they fail with what they saw instead.
const WAIT_MARGIN_MS = 1_000;
// The error of such a wait whose page did not reach `what` (a load state) within `timeoutMs`.
const notReached = (what, timeoutMs) => new Error(`The page did not reach ${what} within ${timeoutMs} ms`);
// The error of a load wait that ended without a load: why it ended, or the timeout when the extension gave no other reason.
const LOAD_ENDED = {
  dialog: "The page opened a JavaScript dialog before it finished loading; handle it with `const dialog = await tab.getJsDialog()` and `dialog.accept()` or `dialog.dismiss()`",
  crashed: "The page crashed before it finished loading",
  closed: "The tab closed before its page finished loading",
};
/** @param {{ reason?: string }} end @param {number} timeoutMs */
const notLoaded = (end, timeoutMs) => (end.reason && Object.hasOwn(LOAD_ENDED, end.reason) ? new Error(LOAD_ENDED[end.reason]) : notReached("load", timeoutMs));
// Shorter than a call's default timeout, so the wait ends (and stops intercepting) within the call.
const FILE_CHOOSER_WAIT_MS = 20_000;
// How long a click by element number waits for something covering the element (an animation, a toast) to go away.
const COVERED_WAIT_MS = 1_000;
const FRAME_POINTER_WAIT_MS = 3_000;
// How many nested frames the focus is followed through; pages do not nest frames deeper.
const MAX_FOCUS_FRAME_DEPTH = 16;
const NAVIGATED_MESSAGE = "The page or the element's frame loaded a new document since this element number was read; call getAXState() for current element numbers";
const DIRECTIONS = { up: [0, -1], u: [0, -1], down: [0, 1], d: [0, 1], left: [-1, 0], l: [-1, 0], right: [1, 0], r: [1, 0] };
const LOAD_STATES = new Set(["load", "domcontentloaded", "networkidle"]);

// An address as people write it gets the scheme a browser would give it: http for this machine, the local
// network and a port of its own, https for the rest. localhost:3000 alone would read as an address of the
// scheme "localhost".
/** @template T @param {T} address */
export function withScheme(address) {
  if (typeof address !== "string") return address;
  const [, host, port] = /^(\[[\da-f:.]+\]|[\w-]+(?:\.[\w-]+)*)(?::(\d+))?(?:[/?#]|$)/i.exec(address) ?? [];
  const local = /^\[|^\d+(\.\d+){3}$|^(.+\.)?localhost$|\.local$/i.test(host ?? "");
  if (!host || (!local && !host.includes("."))) return address;
  return `${(port ? port !== "443" : local) ? "http" : "https"}://${address}`;
}

function urlMatches(url, pattern) {
  if (isRegExp(pattern)) return pattern.test(url);
  if (typeof pattern === "function") return pattern(new URL(url));
  if (pattern.includes("*")) {
    const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);
    return regex.test(url);
  }
  return url === pattern;
}

/**
 * What a tab reaches the browser through.
 * @typedef {object} TabContext
 * @property {import("../../extension/shared.js").BrowserCall} call
 * @property {(id: string) => void} forget
 * @property {() => number} timeLeft milliseconds until the running js call times out
 * @property {(predicate: (event: BrowserEvent) => boolean, timeoutMs: number) => Promise<BrowserEvent>} waitForEvent
 */
/** @typedef {{ tabId: number, method: string, params: Record<string, unknown> }} BrowserEvent */
/** @typedef {import("../../extension/shared.js").CdpSender & { document?: number | null }} BoundCdpSender */

export class Tab {
  /** @param {TabContext} context @param {import("../../extension/shared.js").TabInfo} info */
  constructor(context, info) {
    this.context = context;
    this.tabId = info.id;
    this.id = String(info.id);
    this.tracker = new AXTracker();
    /** @type {{ header: string, interactiveOnly: boolean } | null} */
    this.lastAX = null;
    this.lastActionAt = 0;
    // The action (its lastActionAt) whose answer was last waited for, and when that wait ended.
    this.settled = { action: 0, at: 0 };
    this.changeExpected = false;
    this.openedTab = false; // whether the page opened a tab since the last action began
    this.pressing = false; // whether that action began with a press
    // The options of a state the agent is still to be shown, as for a tab it just opened (see owe).
    /** @type {object | null} */
    this.owed = null;
    // The document (loader ID) a wait found ready before all its files were.
    /** @type {string | null | undefined} */
    this.usable = null;
    this.playwright = this.createPlaywright();
    // The locators and waits agents know from Playwright's page, also on the tab itself.
    this.evaluate = this.playwright.evaluate;
    this.locator = this.playwright.locator;
    this.getByRole = this.playwright.getByRole;
    this.getByText = this.playwright.getByText;
    this.getByLabel = this.playwright.getByLabel;
    this.getByPlaceholder = this.playwright.getByPlaceholder;
    this.getByTestId = this.playwright.getByTestId;
    this.frameLocator = this.playwright.frameLocator;
    this.waitForURL = this.playwright.waitForURL;
    this.waitForLoadState = this.playwright.waitForLoadState;
    this.waitForEvent = this.playwright.waitForEvent;
    this.waitForTimeout = this.playwright.waitForTimeout;
    this.expectNavigation = this.playwright.expectNavigation;
    this.dev = { logs: (options) => this.logs(options), requests: (options) => this.requests(options) };
    this.clipboard = {
      readText: () => this.evaluateInPage("navigator.clipboard.readText()", { userGesture: true }),
      writeText: (text) => this.evaluateInPage(`navigator.clipboard.writeText(${JSON.stringify(text)})`, { userGesture: true }),
    };
    this.content = createContentApi(this);
  }

  // CDP sender for the tab, or for a cross-origin frame's session.
  // Commands of the tool's own quick operations fail after QUICK_COMMAND_MS, so a stuck page gives an
  // error instead of a hang; reading whole pages and code the agent runs in them get PAGE_CODE_MS.
  // A sender with a `document` (see DOCUMENT_ID) runs page code on a node only while that is the node's.
  // With `ownWindows` the page opens the windows its scripts ask for itself, in front of the user.
  /** @param {string | null} [sessionId] @param {{ timeoutMs?: number, document?: number | null, ownWindows?: boolean }} [options] @returns {BoundCdpSender} */
  cdpSender(sessionId = null, { timeoutMs = QUICK_COMMAND_MS, document = null, ownWindows = false } = {}) {
    /**
     * The browser's reply to a command has the type the protocol defines for that command.
     * @template {import("../../extension/shared.js").CdpMethod} C
     * @param {C} method
     * @param {import("../../extension/shared.js").CdpCommands[C]["paramsType"][0]} [params]
     */
    const send = async (method, params = {}) => {
      if (method.startsWith("Input.")) await this.payOwed();
      if (params && "type" in params && isPressInput(method, params)) {
        this.pressing = true;
        this.openedTab = false;
      }
      return /** @type {Promise<import("../../extension/shared.js").CdpCommands[C]["returnType"]>} */ (
        this.context.call("cdp", { tabId: this.tabId, method, params, timeoutMs, ...(sessionId ? { sessionId } : {}), ownWindows })
      );
    };
    return Object.assign(send, { document });
  }

  // `timeoutMs`, or less when the running js call ends before.
  /** @param {number} timeoutMs */
  waitTime(timeoutMs) {
    return Math.max(1, Math.min(timeoutMs, Math.floor(this.context.timeLeft() - WAIT_MARGIN_MS)));
  }

  async info() {
    return this.context.call("tabs.get", { tabId: this.tabId });
  }

  async pageState() {
    return this.context.call("page.state", { tabId: this.tabId });
  }

  // The out-of-process frame that matches, from the extension's current list.
  async frameWhere(matches) {
    const frame = (await this.pageState()).frames.find(matches);
    if (!frame) throw new Error("The frame of this element is gone; call getAXState() again");
    return frame;
  }

  // Waits for a loading page (until it can be used) and, after a recent action, until the answers to its
  // requests have come and the DOM has been quiet for a moment.
  // Returns whether anything may have changed while waiting, along with any final `info`/`state` already
  // read after the last wait so readState() need not fetch them again, and in `waited` whether it waited for
  // a page or an answer.
  async settle(info, state) {
    const action = this.lastActionAt;
    const result = await this.settleNow(info, state);
    this.settled = { action, at: Date.now() };
    return result;
  }
  // For what reads the page by itself (evaluate, the locators' reads): the first one after an action waits for
  // the page's answer, as getAXState does, so that nobody has to sleep before it.
  async answered() {
    if (this.settled.action !== this.lastActionAt && Date.now() - this.lastActionAt < DATA_WINDOW_MS) await this.settle();
  }
  // After code of the agent, which may have acted on the page, the next state read looks for quiet again.
  /** @template T @param {Promise<T>} code @returns {Promise<T>} */
  ranCode(code) {
    return code.finally(() => (this.settled.at = 0));
  }
  async settleNow(info, state) {
    // Behind an open dialog the page neither loads nor changes, so there is nothing to wait for.
    const currentState = state ?? (await this.pageState());
    if (currentState.dialog) return { changed: false, waited: false };
    const sinceAction = Date.now() - this.lastActionAt;
    const currentInfo = info ?? (await this.info());
    const loading = currentInfo.status === "loading";
    const waitedLoad = loading && !(await this.isSameUsableDocument());
    if (waitedLoad) await this.waitUntilUsable();
    if (sinceAction < DATA_WINDOW_MS) {
      // A read right after another finds the page as quiet as that one left it.
      const justSettled = this.settled.action === this.lastActionAt && Date.now() - this.settled.at < FRESH_READ_MS;
      if (sinceAction < SETTLE_WINDOW_MS && !justSettled) await this.waitForQuietDom(SETTLE_WINDOW_MS - sinceAction);
      const data = await this.waitForData();
      if (data.waited) await this.waitForQuietDom(SETTLE_WINDOW_MS / 2);
      // The action may have started a navigation meanwhile (a form submission, a link): the new
      // document is read once it has loaded, not while it is being parsed.
      const afterInfo = await this.info();
      if (afterInfo.status === "loading" && !(await this.isSameUsableDocument())) {
        await this.waitUntilUsable();
        await this.waitForQuietDom(QUIET_MS);
        return { changed: true, waited: true };
      }
      return { changed: true, waited: waitedLoad || data.waited, info: afterInfo, state: data.waited ? undefined : data.state };
    }
    return { changed: waitedLoad, waited: waitedLoad };
  }

  async isSameUsableDocument() {
    return Boolean(this.usable && (await this.readyLoader().catch(() => null)) === this.usable);
  }

  async waitUntilUsable() {
    const end = await this.context.call("tabs.waitForLoad", { tabId: this.tabId, timeoutMs: SETTLE_LOAD_MS, usable: true }).catch(ignore("settling is best effort: the state is read as it is"));
    this.usable = end?.loaded ? await this.readyLoader().catch(ignore("a page that cannot be asked is not called ready")) : null;
  }

  // The document that is ready to use, null while one is still being parsed: the page found usable may have
  // been left meanwhile.
  async readyLoader() {
    const cdp = this.cdpSender(null, { timeoutMs: READY_CHECK_MS });
    const { frameTree } = await cdp("Page.getFrameTree");
    const { result } = await cdp("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
    return result.value === "loading" ? null : frameTree.frame.loaderId;
  }

  // Returns whether there was an answer to wait for, plus the latest pageState read.
  async waitForData() {
    for (let waited = false; ; waited = true) {
      const state = await this.pageState();
      const { dialog, dataRequestAges = [] } = state;
      if (dialog || !dataRequestAges.some((age) => age < DATA_REQUEST_MS) || Date.now() - this.lastActionAt > DATA_WINDOW_MS) return { waited, state };
      await sleep(50);
    }
  }

  waitForQuietDom(maxMs) {
    return this.evaluateInPage(`(${WAIT_FOR_QUIET_DOM})(${QUIET_MS}, ${maxMs})`).catch(() => sleep(QUIET_MS));
  }

  // `mayNavigate`: the input was a click or key press, which may start a navigation (a link, a form
  // submission). The tab reports one within a few milliseconds; the call then waits until the new
  // page has loaded, as Playwright's click does, so that the next url(), evaluate() or state read sees it.
  // `changes`: the input usually changes the page, so a read that finds no change waits for one.
  async afterInput({ mayNavigate = false, changes = mayNavigate } = {}) {
    const start = Date.now();
    this.lastActionAt = start;
    this.changeExpected = changes;
    // An action without a press, such as choosing an option, begins here.
    if (!this.pressing) this.openedTab = false;
    this.pressing = false;
    if (!mayNavigate) return;
    while (Date.now() - start < NAVIGATION_START_MS) {
      // A click may also close the tab.
      const info = await this.info().catch(() => null);
      if (!info) return;
      // A page whose images still load reports the same while nothing leaves it, and is found usable at
      // once; the navigation may start a moment later, so it is looked at until the time is up.
      if (info.status === "loading" && !(await this.isSameUsableDocument())) {
        await this.waitUntilUsable();
        // The new page may have taken seconds to come, and it, too, gets the time to ask for its data.
        this.lastActionAt = Date.now();
      } else await sleep(5);
    }
  }

  // `userGesture` lets the code use APIs that need user activation (the clipboard). State reads run
  // without it, so a page cannot use the agent's reads to open popups or pickers.
  async evaluateInPage(expression, { userGesture = false } = {}) {
    const { result, exceptionDetails } = await this.cdpSender(null, { timeoutMs: PAGE_CODE_MS })("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (exceptionDetails) throw pageException(exceptionDetails);
    return result.value;
  }

  // The node of an element number. When a page script has replaced the element since the snapshot (a
  // search field that a widget takes over after load) and the page has not navigated, the element that
  // took its place is used. The element of a number that only an earlier snapshot shows is used while the
  // page's tree still has it (the later one was compact or cut short), otherwise its replacement, never the
  // departed node itself, which may only be hidden. An element the page already
  // had at that snapshot never counts as the replacement (see findReplacement).
  async nodeFor(index) {
    await this.payOwed();
    const ref = await this.withFrameSession(this.tracker.nodeRef(index));
    // Read before the check of the page, which then tells that it is the document the number was read in.
    const document = ref.departed ? null : await documentOf(this.cdpSender(ref.sessionId), ref.backendNodeId);
    if (!(await this.inSameDocument(ref))) throw new Error(NAVIGATED_MESSAGE);
    if (document !== null) return this.bound(ref, document);
    const state = await this.pageState();
    const page = await fetchPageTree((sessionId) => this.cdpSender(sessionId, { timeoutMs: PAGE_CODE_MS }), state.frames);
    // Only within the element's own document: after a navigation of its frame an element with the same
    // name is a different element, so the action fails and asks for a new state.
    const root = simplifyTree(page);
    if (ref.departed && holdsNode(root, ref)) {
      const itsDocument = await documentOf(this.cdpSender(ref.sessionId), ref.backendNodeId);
      if (!(await this.inSameDocument(ref))) throw new Error(NAVIGATED_MESSAGE);
      if (itsDocument !== null) return this.bound(ref, itsDocument);
    }
    const replacement = findReplacement(root, ref, (element) => this.tracker.addedSince(element, ref));
    if (!replacement) throw new Error(STALE_ELEMENT_MESSAGE);
    // Further replacements must be new since this observation, including its hidden DOM elements.
    this.tracker.recordSnapshot(root, page.domNodes);
    this.tracker.replaceNode(index, replacement);
    const current = await this.withFrameSession(replacement);
    const itsDocument = await documentOf(this.cdpSender(current.sessionId), current.backendNodeId);
    if (!(await this.inSameDocument(ref))) throw new Error(NAVIGATED_MESSAGE);
    if (itsDocument === null) throw new Error(STALE_ELEMENT_MESSAGE);
    return this.bound(current, itsDocument);
  }

  // `cdp` of a node reference works on the node only in the document it was found in.
  bound(ref, document) {
    return { ...ref, cdp: this.cdpSender(ref.sessionId, { document }) };
  }

  // Whether the frame of an element number still shows the document the number was read in. Backend
  // node IDs start over in the process of a new document, so after a navigation the ID of a number may
  // name an unrelated element there.
  async inSameDocument(ref) {
    if (!ref.loaderId) return false;
    const { frameTree } = await this.cdpSender(ref.sessionId)("Page.getFrameTree");
    const loaderOf = (tree) => (tree.frame.id === ref.documentFrameId ? tree.frame.loaderId : (tree.childFrames ?? []).map(loaderOf).find(Boolean));
    return loaderOf(frameTree) === ref.loaderId;
  }

  // A cross-origin frame's session is looked up again by frame: the debugger may have attached anew
  // (after an idle detach) and given the frame a new session.
  async withFrameSession(ref) {
    if (!ref.frameId) return ref;
    const frame = await this.frameWhere((f) => f.frameId === ref.frameId);
    return { ...ref, sessionId: frame.sessionId };
  }

  // A frame session's owner element in its parent session, with the quad of the frame's content box
  // there and the frame's viewport size, which together map points into the parent (also through CSS
  // transforms such as scale).
  async frameOwner(sessionId) {
    const frame = await this.frameWhere((f) => f.sessionId === sessionId);
    const parent = this.cdpSender(frame.parentSessionId);
    const { backendNodeId } = await parent("DOM.getFrameOwner", { frameId: frame.frameId });
    const [{ model }, { result }] = await Promise.all([
      parent("DOM.getBoxModel", { backendNodeId }),
      this.cdpSender(sessionId)("Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }),
    ]);
    const [width, height] = result.value ?? [model.width, model.height];
    const toUnit = squareToQuad(model.content);
    /** @param {number[]} p */
    const toParent = ([x, y]) => toUnit(x / width, y / height);
    return { parentSessionId: frame.parentSessionId, backendNodeId, toParent };
  }

  // A point in a frame session's viewport mapped to main-page coordinates.
  async pagePoint(sessionId, point) {
    if (!sessionId) return point;
    const { parentSessionId, toParent } = await this.frameOwner(sessionId);
    return this.pagePoint(parentSessionId, toParent(point));
  }

  // What would receive a click at `point` (in the node's session) instead of the node, through all
  // frames up to the page, or null, together with `point` mapped into main-page coordinates.
  /** @param {number} backendNodeId @param {string | null} sessionId @param {number[]} point @param {{ expected?: number[], cdp?: BoundCdpSender }} [options] @returns {Promise<{ covering: string | null, pagePoint: number[] }>} */
  async coveringAt(backendNodeId, sessionId, point, { expected, cdp } = {}) {
    if (!sessionId && expected && (point[0] !== expected[0] || point[1] !== expected[1])) throw new Error("The frame moved under the pointer. Read the page again before clicking.");
    const frameCdp = this.cdpSender(sessionId);
    const covering = await coveringElement(cdp ?? frameCdp, backendNodeId, point, !sessionId, 0, frameCdp);
    if (covering || !sessionId) return { covering, pagePoint: point };
    const owner = await this.frameOwner(sessionId);
    return this.coveringAt(owner.backendNodeId, owner.parentSessionId, owner.toParent(point), { expected });
  }

  /** @param {{x: number, y: number}} [position] @param {BoundCdpSender} [cdp] */
  async nodePoint(backendNodeId, sessionId, position = undefined, cdp = this.cdpSender(sessionId)) {
    await prepareClick(cdp, backendNodeId);
    return this.pagePoint(sessionId, await elementCenter(cdp, backendNodeId, position));
  }

  // Wait for an enabled target and a clear point before moving. Hover menus can then cover it, so check the same
  // node at the same point again before each press. Never retry a press.
  /** @param {number} backendNodeId @param {string | null} sessionId @param {{ force?: boolean, key?: string, fast?: boolean, timeoutMs?: number, position?: { x: number, y: number }, verifyIdentity?: () => Promise<void>, cdp?: BoundCdpSender }} [options] */
  async pressTarget(backendNodeId, sessionId, { force = false, key, fast = false, timeoutMs = COVERED_WAIT_MS, position, verifyIdentity, cdp = this.cdpSender(sessionId) } = {}) {
    if (force) return { point: await this.nodePoint(backendNodeId, sessionId, position, cdp), verify: verifyIdentity };
    await prepareClick(cdp, backendNodeId);
    const deadline = Date.now() + timeoutMs;
    const probeDeadline = Date.now() + FRAME_POINTER_WAIT_MS;
    const pointer = sessionId ? await watchFramePointer(cdp, backendNodeId) : null;
    try {
      for (;;) {
        const point = await elementCenter(cdp, backendNodeId, position);
        const { covering, pagePoint } = await this.coveringAt(backendNodeId, sessionId, point, { cdp });
        if (!covering) {
          const verify = async () => {
            const { covering: obstruction } = await this.coveringAt(backendNodeId, sessionId, point, { expected: pagePoint, cdp });
            if (obstruction === DISABLED) throw new Error("The control became disabled under the pointer, so nothing was pressed. Check the page and try again.");
            if (obstruction) throw new Error(`The target changed under the pointer. A press would reach ${obstruction} instead. Check the page and try again.`);
            await verifyIdentity?.();
          };
          const target = { point: pagePoint, verify };
          if (!pointer) return target;
          await pointer.reset();
          await moveTo(this, pagePoint, { modifiers: modifierMask(key), direct: fast });
          // A page can stop mouse events from reaching the probe, so its silence does not prove the frame is unready.
          if (await pointer.received() || Date.now() > probeDeadline) return target;
          await sleep(100);
          continue;
        }
        if (Date.now() > deadline) {
          if (covering === DISABLED) throw new Error("The control is disabled. Do first what the page needs to enable it, or pass { force: true } to click it anyway");
          if (covering === OFF_PAGE) throw new Error("The element's visible part is outside the page area (scrolled away or transformed off screen); scroll it into view first, or pass { force: true } to click the point anyway");
          throw new Error(`A click on the element would reach ${covering} instead: something covers the element or it does not take pointer events. Close or click what covers it first, or pass { force: true } to click the point anyway`);
        }
        await sleep(100);
      }
    } finally {
      await pointer?.dispose().catch(ignore("the probe listeners go with their page when the page is gone"));
    }
  }

  async pointFor(target) {
    if (Array.isArray(target)) return target;
    const { backendNodeId, sessionId, cdp } = await this.nodeFor(target);
    return this.nodePoint(backendNodeId, sessionId, undefined, cdp);
  }

  // --- Observation ---

  // Read without touching the tracker. A timed-out read can finish after a later call.
  /** @param {() => number} [remaining] */
  async readState(remaining) {
    let [info, state] = await Promise.all([this.info(), this.pageState()]);
    if (!remaining) {
      const settled = await this.settle(info, state);
      if (settled.changed) {
        [info, state] = await Promise.all([
          settled.info ?? this.info(),
          settled.state ?? this.pageState(),
        ]);
      }
    }
    const fetchAt = Date.now();
    const header = `Browser tab: ${this.id}, Title: ${JSON.stringify(info.title ?? "")}, URL: ${JSON.stringify(info.url ?? "")}.`;
    let page = null;
    if (!state.dialog) {
      try {
        const sender = (sessionId) => this.cdpSender(sessionId, { timeoutMs: Math.min(PAGE_CODE_MS, remaining?.() ?? PAGE_CODE_MS) });
        page = await fetchPageTree(sender, state.frames);
      } catch (error) {
        // A dialog can open between page.state and the first tree command.
        if (!error.message.includes("getJsDialog()")) throw error;
        remaining?.();
        state = await this.pageState();
        if (!state.dialog) throw error;
      }
    }
    const loader = page?.trees.find((tree) => tree.main)?.loaderId;
    const ready = this.usable && this.usable === loader;
    const loading = info.status !== "loading" ? "" : ready ? "Its text and controls are ready; images or other files still load." : "The page is still loading; more content may come.";
    const readMs = Date.now() - fetchAt;
    if (state.dialog) {
      const { type, message } = state.dialog;
      return { header: `${header}\nA JavaScript ${type} dialog is open: ${JSON.stringify(message)}. Handle it with \`const dialog = await tab.getJsDialog()\` and \`dialog.accept()\` or \`dialog.dismiss()\`.`, page: null, loading, readMs, readAt: fetchAt };
    }
    const notice = pageNotice(page);
    return { header: notice ? `${header}\n${notice}` : header, page, loading, readMs, readAt: fetchAt };
  }

  renderState({ header, page, loading }, { interactiveOnly = false, disableDiffing = false } = {}, waiting = false) {
    const changesOnly = waiting && header === this.lastAX?.header;
    // The title and the address are told again only when they changed; a notice below them always is.
    const told = !disableDiffing && header === this.lastAX?.header ? header.replace(/^.*/, `Browser tab: ${this.id}, same page.`) : header;
    let text = loading ? `${told}\n${loading}` : told;
    if (page) {
      // A navigation during the read leaves the frame without a reliable loader.
      if (waiting && !page.trees.some((tree) => tree.main && tree.loaderId && tree.nodes.length)) return null;
      const tree = this.tracker.render(page, { disableDiffing, interactiveOnly, changesOnly });
      if (!tree) return null;
      text += `\n${tree.text}${tree.focusedLine ? `\nFocus: ${tree.focusedLine}` : ""}`;
      const notice = answerNotice(page);
      if (notice) text += `\n${notice}`;
    } else if (changesOnly) return null;
    this.lastAX = { header, interactiveOnly };
    return text;
  }

  // The state of a tab the agent just opened waits for the end of the call: most calls go on to read the page
  // themselves, and two views of it cost twice. Input comes after it, since the agent compares what follows with it.
  /** @param {object} options */
  owe(options) {
    this.owed = options;
  }
  async payOwed() {
    if (this.owed) await this.getAXState({ ...this.owed, emit: true });
  }

  // That state at the end of the call, or what `late` brings first. The agent has then not seen the state, which
  // a read that comes too late must not take for the one to compare with.
  /** @param {Promise<string>} late */
  async owedState(late) {
    const { interactiveOnly, disableDiffing } = this.owed;
    this.owed = null;
    const state = await Promise.race([this.readState(), late]);
    return typeof state === "string" ? state : this.renderState(state, { interactiveOnly, disableDiffing });
  }

  // `within` shows only the part under an element number.
  /** @param {{ emit?: boolean, disableDiffing?: boolean, interactiveOnly?: boolean, within?: number }} [options] */
  async getAXState({ emit = true, disableDiffing = false, interactiveOnly = false, within } = {}) {
    if (within !== undefined) await this.payOwed();
    this.owed = null;
    let text;
    if (within !== undefined) {
      text = await this.readParts(pickNumber(within), MAX_REGION_LINES, true);
    } else {
      const first = await this.readState();
      const waiting = !disableDiffing && this.awaitsChange(interactiveOnly);
      text = this.renderState(first, { disableDiffing, interactiveOnly }, waiting)
        ?? await this.lateChange(first, first.readMs, interactiveOnly);
    }
    this.changeExpected = false;
    if (emit) emitText(text);
    return text;
  }

  // Whether the last action is a recent press whose effect the agent has not read yet. A read that finds
  // the page unchanged then waits a little for it, since many pages answer a click after a moment. One that
  // opened a tab has been seen to answer.
  /** @param {boolean} interactiveOnly */
  awaitsChange(interactiveOnly) {
    return Boolean(this.changeExpected && !this.openedTab && this.lastAX && this.lastAX.interactiveOnly === interactiveOnly && Date.now() - this.lastActionAt < SETTLE_WINDOW_MS);
  }

  async lateChange(initialState, initialReadMs, interactiveOnly) {
    const isFresh = ({ readAt }) => Date.now() - readAt < FRESH_READ_MS;
    const baseline = this.lastAX;
    const left = Math.min(SETTLE_WINDOW_MS - (Date.now() - this.lastActionAt), this.waitTime(SETTLE_WINDOW_MS));
    if (left <= QUIET_MS) {
      return this.renderState(isReliable(initialState) && isFresh(initialState) ? initialState : await this.readState(), { interactiveOnly });
    }
    /** @type {{ state: Awaited<ReturnType<Tab["readState"]>> | null }} */
    const observed = { state: null };
    try {
      return await waitForChange(this, Math.round(left), { initialState, initialReadMs, observed });
    } catch (error) {
      if (observed.state && this.lastAX === baseline && error instanceof Error && error.message.startsWith("No change observed within ")) {
        // The page may have sent a request, begun to leave or opened a dialog since the first look.
        const { waited } = await this.settle();
        if (!waited && !(await this.pageState()).dialog && this.lastAX === baseline && isFresh(observed.state)) return this.renderState(observed.state, { interactiveOnly });
      }
      return this.renderState(await this.readState(), { interactiveOnly });
    }
  }

  // Numbered lines of the parts of the page that `pick` chooses (see find.mjs).
  async readParts(pick, maxLines, inFull = false) {
    const { header, page } = await this.readState();
    return page ? `${header}\n${this.tracker.renderParts(page, pick, maxLines, inFull)}` : header;
  }

  // The elements that contain a text, each with the item or form part around it, instead of the whole page.
  /** @param {string | RegExp} text @param {{ emit?: boolean, limit?: number }} [options] */
  async find(text, { emit = true, limit = MAX_FOUND_PARTS } = {}) {
    if (emit) this.owed = null;
    const found = await this.readParts(pickText(text, limit), MAX_FOUND_LINES);
    if (emit) emitText(found);
    return found;
  }

  // Waits for a text to appear or go away, or for the page to stop changing, and then reads the state.
  /**
   * @param {string | RegExp | import("./change-wait.mjs").WaitCondition & { timeoutMs?: number, emit?: boolean }} condition
   * @param {{ timeoutMs?: number, emit?: boolean }} [more] the options, also accepted apart, as Playwright takes them
   */
  async waitFor(condition, more = {}) {
    /** @type {import("./change-wait.mjs").WaitCondition & { timeout?: number, timeoutMs?: number, emit?: boolean }} */
    const options = { ...more, ...(typeof condition === "string" || isRegExp(condition) ? { text: condition } : condition) };
    // What ends by itself, such as an answer being written, may take as long as the call has.
    const { timeout = options.text === undefined ? MAX_TIMER_MS : DEFAULT_WAIT_MS, timeoutMs = timeout, emit = true, ...wanted } = options;
    const { note, state } = await waitForCondition(this, wanted, this.waitTime(timeoutMs));
    if (note && emit) emitText(note);
    this.changeExpected = false;
    if (this.owed && emit) return this.getAXState(this.owed);
    // The state that met the condition is shown as it is, unless the page is loading or may still answer the
    // last action: a text that was there before would hide what the action brings (see settle).
    const reuse = !state.page || (!state.loading && isReliable(state) && Date.now() - this.lastActionAt >= DATA_WINDOW_MS);
    // Without a state of this document to compare with, the text found says enough; the whole page would only
    // cost the agent.
    const compared = this.tracker.previous && (!state.page || state.page.loaderId === this.tracker.loaderId);
    if (!compared && wanted.text) {
      if (!reuse) return this.find(wanted.text, { emit });
      const found = state.page ? `${state.header}\n${this.tracker.renderParts(state.page, pickText(wanted.text, MAX_FOUND_PARTS), MAX_FOUND_LINES)}` : state.header;
      if (emit) emitText(found);
      return found;
    }
    if (!reuse) return this.getAXState({ emit });
    const text = this.renderState(state);
    if (emit) emitText(text);
    return text;
  }

  async waitForChange({ timeoutMs = 5_000, emit = true } = {}) {
    await this.payOwed();
    const text = await waitForChange(this, timeoutMs);
    if (emit) emitText(text);
    return text;
  }

  // Captures in CSS pixels, so a point in the image is the same point for click([x, y]). A page behind an
  // open JavaScript dialog answers neither the capture nor the reading of its size, so that fails at once.
  /** @param {{ fullPage?: boolean, clip?: { x: number, y: number, width: number, height: number, scale?: number } }} [options] */
  async captureScreenshot({ fullPage = false, clip } = {}) {
    return captureScreenshot(this, { fullPage, clip });
  }

  async getScreenshot({ emit = true } = {}) {
    await this.settle();
    const bytes = await this.captureScreenshot();
    if (emit) emitImage(bytes, "image/jpeg");
    return bytes;
  }

  async getAXStateAndScreenshot({ emit = true, ...options } = {}) {
    this.owed = null;
    const previous = this.lastAX;
    const snapshot = await this.readState();
    // An emitted state reaches the agent even if the image fails. A silent read only
    // reaches it with the return value, so defer committing that diff until then.
    const published = emit ? this.renderState(snapshot, options) : null;
    if (published) emitText(published);
    const screenshot = snapshot.page && !(await this.pageState()).dialog ? await this.captureScreenshot() : null;
    if (!emit && previous !== this.lastAX) throw new Error("The accessibility state changed during capture. Read it again.");
    const state = published ?? this.renderState(snapshot, options);
    if (!screenshot) return { state };
    if (emit) emitImage(screenshot, "image/jpeg");
    return { state, screenshot };
  }

  /** @param {import("./pdf.mjs").PdfOptions} [options] */
  async pdf(options = {}) {
    return printPdf(this, options);
  }

  async screenshotBaseline() {
    return screenshotBaseline(this);
  }

  async compareScreenshot(baseline, options = {}) {
    return compareScreenshot(this, baseline, options);
  }

  async screenshot(options = {}) {
    return this.captureScreenshot(options);
  }

  async url() {
    return (await this.info()).url;
  }

  async title() {
    return (await this.info()).title;
  }

  // --- Input ---

  async click(target, options = {}) {
    if (typeof target === "string") return this.locator(target).click(options);
    inputOptions(options, "mouseButton clickCount key durationMs force fast trial allowPopup timeoutMs timeout");
    if (options.timeout !== undefined) options = { ...options, timeoutMs: options.timeout };
    await this.ensureNoDialog();
    if (!Array.isArray(target)) {
      const ref = await this.nodeFor(target);
      return this.clickNode(ref.backendNodeId, ref.sessionId, { ...options, cdp: ref.cdp, verifyIdentity: this.verifyNumber(ref) });
    }
    await clickAt(this, { point: target }, options);
    if (!options.trial) await this.afterInput({ mayNavigate: true });
  }

  // The document is checked last: the role and name are read without it, and a next page may have a node of
  // the same ID, role and name.
  verifyNumber(ref) {
    return async () => {
      await verifyIdentity(ref.cdp, ref.backendNodeId, ref);
      await callOn(ref.cdp, ref.backendNodeId, "function () {}");
    };
  }

  async clickNode(backendNodeId, sessionId, options) {
    await clickAt(this, await this.pressTarget(backendNodeId, sessionId, options), options);
    if (!options.trial) await this.afterInput({ mayNavigate: !options.noWaitAfter });
  }

  // Moves the pointer over an element or point, e.g. to open hover menus.
  async hover(target) {
    if (typeof target === "string") return this.locator(target).hover();
    await this.ensureNoDialog();
    await moveTo(this, await this.pointFor(target));
    await this.afterInput({ changes: true });
  }

  // Drags between element numbers or viewport points.
  async drag(from, to) {
    await this.ensureNoDialog();
    const source = Array.isArray(from) ? null : await this.nodeFor(from);
    const target = source ? await this.pressTarget(source.backendNodeId, source.sessionId, { cdp: source.cdp, verifyIdentity: this.verifyNumber(source) }) : { point: from };
    await dragBetween(this, target, await this.pointFor(to));
    await this.afterInput();
  }

  async scroll(target, direction, pages) {
    pages ??= 1;
    const vector = DIRECTIONS[direction];
    if (!vector) throw new Error(`Unknown direction ${direction}`);
    await this.ensureNoDialog();
    const cdp = this.cdpSender();
    const { cssVisualViewport: viewport } = await cdp("Page.getLayoutMetrics");
    const point = target === undefined || target === null ? [viewport.clientWidth / 2, viewport.clientHeight / 2] : await this.pointFor(target);
    const distance = typeof pages === "object" ? pages.pixels : pages * SCROLL_PAGE_FRACTION * (vector[1] ? viewport.clientHeight : viewport.clientWidth);
    // The wheel turns where the pointer is.
    await moveTo(this, point);
    await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: point[0], y: point[1], deltaX: vector[0] * distance, deltaY: vector[1] * distance });
    await this.evaluateInPage(`(${WAIT_FOR_SCROLL_END})(${SCROLL_QUIET_MS}, ${SCROLL_MAX_MS})`).catch(() => sleep(SCROLL_QUIET_MS));
    // What the page loads on scrolling is waited for like the effect of an action.
    this.lastActionAt = Date.now();
  }

  /** @param {number} elementIndex @param {string} text @param {{ prefix?: string, suffix?: string, selectionType?: string }} [options] */
  async selectText(elementIndex, text, options = {}) {
    const { prefix, suffix, selectionType = "text" } = inputOptions(options, "prefix suffix selectionType");
    const { backendNodeId, cdp } = await this.nodeFor(elementIndex);
    await callOn(cdp, backendNodeId, SELECT_TEXT, [text, prefix ?? null, suffix ?? null, selectionType]);
  }

  async setValue(elementIndex, value, options = {}) {
    inputOptions(options, "");
    const { backendNodeId, cdp } = await this.nodeFor(elementIndex);
    await fillNode(cdp, this.cdpSender(), backendNodeId, value);
    await this.afterInput();
  }

  async performSecondaryAction(elementIndex, action) {
    const name = action.toLowerCase().replace(/[\s_-]/g, "");
    const { backendNodeId: node, cdp } = await this.nodeFor(elementIndex);
    if (["press", "click", "activate", "open", "expand", "collapse", "toggle", "select", "raise"].includes(name)) return this.click(elementIndex);
    if (["showmenu", "contextmenu", "menu"].includes(name)) return this.click(elementIndex, { mouseButton: "right" });
    const key = { increment: "Up", decrement: "Down", cancel: "Escape", dismiss: "Escape", close: "Escape" }[name];
    if (key) return this.pressKey(elementIndex, key);
    if (name === "focus") return focusNode(cdp, node);
    if (name === "scrolltovisible" || name === "scrollintoview") return cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: node });
    throw new Error(`Unsupported secondary action "${action}". Supported: Press, Expand, Collapse, ShowMenu, Increment, Decrement, Cancel, Focus, ScrollToVisible`);
  }

  async focusTarget(elementIndex) {
    if (elementIndex === null || elementIndex === undefined) return;
    const { backendNodeId, cdp } = await this.nodeFor(elementIndex);
    await takeFocus(cdp, backendNodeId);
    return () => focusNode(cdp, backendNodeId, true);
  }

  // Input events are dropped while a JavaScript dialog blocks the page, so input that would be lost
  // fails instead of reporting success.
  async ensureNoDialog() {
    const { dialog } = await this.pageState();
    if (dialog) throw new Error(`A JavaScript ${dialog.type} dialog is open on this tab (${JSON.stringify(dialog.message)}); handle it with getJsDialog() first`);
  }

  async typeText(elementIndex, text, options = {}) {
    inputOptions(options, "");
    text = inputText(text);
    await this.ensureNoDialog();
    await this.focusTarget(elementIndex);
    await this.cdpSender()("Input.insertText", { text });
    await this.afterInput();
  }

  async pressKey(elementIndex, key, options = {}) {
    inputOptions(options, "durationMs");
    key = inputText(key);
    await this.ensureNoDialog();
    const verifyFocus = await this.focusTarget(elementIndex);
    await pressChord(this.cdpSender(), key, { ...options, verifyFocus });
    // Other keys, such as Tab and the arrows, often only move the focus.
    await this.afterInput({ mayNavigate: true, changes: /^(return|enter|kp_enter|space)$/i.test(key) });
  }

  // Names agents know from Playwright, for an element number or a CSS selector; `type` and `press` with one
  // argument go to the element with the focus.
  /** @param {number | string} target @param {string} value @param {import("./locator.mjs").TimeoutOptions} [options] */
  async fill(target, value, options) {
    return typeof target === "string" ? this.locator(target).fill(value, options) : this.setValue(target, value, options);
  }
  /** @param {number | string | null} target @param {string | object} [text] @param {object} [options] */
  async type(target, text, options) {
    if (arguments.length === 1 || isOptions(text)) return this.typeText(null, target, text);
    return typeof target === "string" ? this.locator(target).pressSequentially(text, options) : this.typeText(target, text, options);
  }
  /** @param {number | string | null} target @param {string | object} [key] @param {object} [options] */
  async press(target, key, options) {
    if (arguments.length === 1 || isOptions(key)) return this.pressKey(null, target, key);
    return typeof target === "string" ? this.locator(target).press(key, options) : this.pressKey(target, key, options);
  }

  // Calls a function with `this` = the document that holds the keyboard focus and returns its value. A
  // document sees focus inside a frame of another origin only as the frame element being the active one.
  // Such a frame is entered through its own debugger session when it runs in another process (a
  // cross-site iframe), and through its document's own context when it shares the process.
  async callOnFocusedDocument(functionDeclaration, args = []) {
    let sessionId = null;
    let documentNodeId = null; // null: the document of the session itself
    for (let depth = 0; ; depth++) {
      const cdp = this.cdpSender(sessionId, { timeoutMs: PAGE_CODE_MS });
      const objectGroup = `focus-${Math.random().toString(36).slice(2)}`;
      try {
        const { objectId } =
          documentNodeId === null ? (await cdp("Runtime.evaluate", { expression: "document", objectGroup })).result : (await cdp("DOM.resolveNode", { backendNodeId: documentNodeId, objectGroup })).object;
        const { result: frameElement } = await cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: FOCUSED_FRAME, objectGroup });
        const node = frameElement.objectId && depth < MAX_FOCUS_FRAME_DEPTH ? (await cdp("DOM.describeNode", { objectId: frameElement.objectId })).node : null;
        const frame = node && (await this.pageState()).frames.find((f) => f.frameId === node.frameId);
        if (frame) [sessionId, documentNodeId] = [frame.sessionId, null];
        else if (node?.contentDocument?.backendNodeId) documentNodeId = node.contentDocument.backendNodeId;
        else {
          const { result, exceptionDetails } = await cdp("Runtime.callFunctionOn", { objectId, functionDeclaration, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
          if (exceptionDetails) throw pageException(exceptionDetails);
          return result.value;
        }
      } finally {
        cdp("Runtime.releaseObjectGroup", { objectGroup }).catch(ignore("the group goes with its page when the page is gone"));
      }
    }
  }

  // The paste goes to the element with focus in the document of the element named (a frame's field is
  // focused in the frame, not in the page that holds it), or, when none is named, in the document that
  // holds the focus.
  // "md" is pasted as the Markdown source, as plain text; only "html" pastes formatting.
  async paste(elementIndex, text, options = {}) {
    const { format = "text" } = inputOptions(options, "format");
    await this.ensureNoDialog();
    const mimeType = format === "html" ? "text/html" : "text/plain";
    let handled;
    if (elementIndex === null || elementIndex === undefined) {
      handled = await this.callOnFocusedDocument(PASTE_INTO_FOCUSED, [mimeType, text]);
    } else {
      const { backendNodeId, cdp } = await this.nodeFor(elementIndex);
      await focusNode(cdp, backendNodeId);
      handled = await callOn(cdp, backendNodeId, PASTE_INTO_FOCUSED, [mimeType, text]);
      if (!handled) await focusNode(cdp, backendNodeId, true);
    }
    if (!handled) await this.cdpSender()("Input.insertText", { text });
    await this.afterInput();
  }

  // Overrides the page viewport for responsive testing; resetViewport() restores the window's size.
  async setViewport({ width, height, deviceScaleFactor = 0, mobile = false }) {
    await this.cdpSender()("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile });
  }
  async resetViewport() {
    await this.cdpSender()("Emulation.clearDeviceMetricsOverride");
  }

  // --- Navigation and lifecycle ---

  async goto(url) {
    await this.context.call("tabs.navigate", { tabId: this.tabId, url: withScheme(url) });
    this.navigated();
  }
  /** @param {"back" | "forward" | "reload"} direction */
  async moveInHistory(direction) {
    await this.context.call("tabs.history", { tabId: this.tabId, direction });
    this.navigated();
  }
  back() {
    return this.moveInHistory("back");
  }
  forward() {
    return this.moveInHistory("forward");
  }
  reload() {
    return this.moveInHistory("reload");
  }
  // The next read waits for what the new page still fetches, as after an action.
  navigated() {
    this.lastActionAt = Date.now();
    this.changeExpected = false;
    this.usable = null;
  }
  async close() {
    await this.context.call("tabs.close", { tabId: this.tabId });
    this.context.forget(this.id);
    forgetScreenshots(this);
    // REPL variables can still hold this tab after the browser confirmed its removal.
    this.tracker.reset(null);
    this.lastAX = null;
  }
  async markDeliverable() {
    await this.context.call("tabs.mark", { tabId: this.tabId, mark: "deliverable" });
  }
  /** @param {string | null} name */
  async setName(name) {
    await this.context.call("tabs.name", { tabId: this.tabId, name });
  }
  async markHandoff() {
    await this.context.call("tabs.mark", { tabId: this.tabId, mark: "handoff" });
  }

  async getJsDialog() {
    const { dialog } = await this.pageState();
    if (!dialog) return undefined;
    const handle = (accept, promptText) => this.cdpSender()("Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined ? { promptText } : {}) });
    // Accepting an alert closes it, like dismissing it.
    const accept = dialog.type === "prompt" ? (text = dialog.defaultPrompt ?? "") => handle(true, text) : () => handle(true);
    return { type: dialog.type, message: dialog.message, accept, dismiss: () => handle(false) };
  }

  /** @param {{ filter?: string, levels?: string[], limit?: number }} [options] */
  async logs({ filter, levels, limit } = {}) {
    let entries = await this.context.call("page.console", { tabId: this.tabId });
    if (levels?.length) entries = entries.filter((entry) => levels.includes(entry.level) || (entry.level === "warn" && levels.includes("warning")));
    if (filter) entries = entries.filter((entry) => entry.message.includes(filter));
    return limit ? entries.slice(-limit) : entries;
  }

  // Recent network requests of the tab (fetch, XHR, documents, …), oldest first.
  /** @param {{ filter?: string, types?: string[], limit?: number }} [options] */
  async requests({ filter, types, limit } = {}) {
    let entries = await this.context.call("page.network", { tabId: this.tabId });
    if (types?.length) entries = entries.filter((entry) => entry.type !== undefined && types.includes(entry.type));
    if (filter) entries = entries.filter((entry) => entry.url.includes(filter));
    return limit ? entries.slice(-limit) : entries;
  }

  // --- Playwright-style API ---

  createPlaywright() {
    const root = new Locator(this, []);
    const tab = this;
    return {
      locator: (selector, options) => root.locator(selector, options),
      getByRole: (role, options) => root.getByRole(role, options),
      getByText: (text, options) => root.getByText(text, options),
      getByLabel: (text, options) => root.getByLabel(text, options),
      getByPlaceholder: (text, options) => root.getByPlaceholder(text, options),
      getByTestId: (id) => root.getByTestId(id),
      frameLocator: (selector) => root.frameLocator(selector),
      async evaluate(fn, arg) {
        await tab.answered();
        return tab.ranCode(tab.evaluateInPage(`(${functionSource(fn, "arg")})(${JSON.stringify(arg ?? null)})`, { userGesture: true }));
      },
      // ARIA snapshot of the page in Playwright's format; it does not change element numbers.
      async domSnapshot() {
        await tab.settle();
        const { frames } = await tab.pageState();
        return ariaSnapshot(await fetchPageTree((sessionId) => tab.cdpSender(sessionId, { timeoutMs: PAGE_CODE_MS }), frames));
      },
      waitForTimeout: (ms) => sleep(ms),
      // The state may also come first, as in Playwright. "networkidle" waits until the tab has had no request in flight for NETWORK_IDLE_MS.
      /**
       * @param {string | { state?: string, timeout?: number, timeoutMs?: number }} [wanted]
       * @param {{ timeout?: number, timeoutMs?: number }} [more]
       */
      async waitForLoadState(wanted = {}, more = {}) {
        let { state = "load", timeout = NAVIGATION_TIMEOUT_MS, timeoutMs = timeout } = typeof wanted === "string" ? { ...more, state: wanted } : wanted;
        if (!LOAD_STATES.has(state)) throw new Error(`Unknown load state ${JSON.stringify(state)}; use "load", "domcontentloaded" or "networkidle"`);
        timeoutMs = tab.waitTime(timeoutMs);
        const deadline = Date.now() + timeoutMs;
        if (state === "domcontentloaded") {
          while ((await tab.evaluateInPage("document.readyState").catch(() => "loading")) === "loading") {
            if (Date.now() > deadline) throw notReached("domcontentloaded", timeoutMs);
            await sleep(50);
          }
          return;
        }
        const end = await tab.context.call("tabs.waitForLoad", { tabId: tab.tabId, timeoutMs });
        if (!end.loaded) throw notLoaded(end, timeoutMs);
        if (state !== "networkidle") return;
        for (;;) {
          const { inflightRequests, networkQuietMs } = await tab.pageState();
          if (networkQuietMs >= NETWORK_IDLE_MS) return;
          if (Date.now() > deadline) throw new Error(`The network did not become idle within ${timeoutMs} ms (${inflightRequests} requests still loading)`);
          await sleep(Math.max(50, Math.min(NETWORK_IDLE_MS - networkQuietMs, 100)));
        }
      },
      async waitForURL(pattern, { timeout = NAVIGATION_TIMEOUT_MS, timeoutMs = timeout } = {}) {
        timeoutMs = tab.waitTime(timeoutMs);
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const current = await tab.url();
          if (urlMatches(current, pattern)) break;
          if (Date.now() > deadline) throw new Error(`URL did not match ${pattern} within ${timeoutMs} ms; the page is at ${current}`);
          await sleep(100);
        }
        const end = await tab.context.call("tabs.waitForLoad", { tabId: tab.tabId, timeoutMs: Math.max(1, deadline - Date.now()) });
        if (!end.loaded) throw notLoaded(end, timeoutMs);
      },
      // Waits for a new document, so a reload or a submission back to the same URL also counts.
      /** @param {() => unknown} action @param {{ timeout?: number, timeoutMs?: number, url?: string | RegExp }} [options] */
      async expectNavigation(action, { timeout = NAVIGATION_TIMEOUT_MS, timeoutMs = timeout, url } = {}) {
        const loaderId = async () => (await tab.cdpSender()("Page.getFrameTree")).frameTree.frame.loaderId;
        const before = await loaderId();
        const result = await action();
        timeoutMs = tab.waitTime(timeoutMs);
        const deadline = Date.now() + timeoutMs;
        while ((await loaderId().catch(() => before)) === before || (url && !urlMatches(await tab.url(), url))) {
          if (Date.now() > deadline) throw new Error(`No new page loaded${url ? ` at ${url}` : ""} within ${timeoutMs} ms; the page is at ${await tab.url()}. If the page only changes its address or content, use waitForURL() instead.`);
          await sleep(100);
        }
        const end = await tab.context.call("tabs.waitForLoad", { tabId: tab.tabId, timeoutMs: Math.max(1, deadline - Date.now()) });
        if (!end.loaded) throw notLoaded(end, timeoutMs);
        return result;
      },
      /** @param {string} event @param {{ timeout?: number, timeoutMs?: number }} [options] */
      async waitForEvent(event, { timeout, timeoutMs = timeout } = {}) {
        if (event === "download") {
          // Only a download this tab starts counts, not unrelated ones elsewhere in the browser.
          const download = tab.context.call("downloads.wait", { tabId: tab.tabId, timeoutMs: timeoutMs ?? DOWNLOAD_WAIT_MS });
          download.catch(ignore("the caller may never ask for the path; one who does gets the error"));
          // The wait goes on after this call, so only asking for the path ends with it.
          const pending = Symbol("pending");
          return {
            path: async () => {
              const result = await Promise.race([download, sleep(tab.waitTime(MAX_TIMER_MS)).then(() => pending)]);
              if (result === pending) throw new Error("The download has not finished within this call; ask for its path() again in the next one");
              return /** @type {Awaited<typeof download>} */ (result).path;
            },
          };
        }
        if (event === "filechooser") {
          const cdp = tab.cdpSender();
          // Listening starts before interception does, since a chooser may open before its reply arrives.
          const chooser = tab.context.waitForEvent((e) => e.tabId === tab.tabId && e.method === "Page.fileChooserOpened", tab.waitTime(timeoutMs ?? FILE_CHOOSER_WAIT_MS));
          chooser.catch(ignore("a failed start of interception is the error the caller gets"));
          let opened;
          try {
            // The chooser's deadline also bounds a start of interception that stalls.
            await Promise.race([cdp("Page.setInterceptFileChooserDialog", { enabled: true }), chooser]);
            opened = await chooser;
          } finally {
            // Leave the user's own file pickers working; setFiles needs no interception.
            await cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(ignore("the extension switches interception off on its own after a while"));
          }
          const { mode, backendNodeId } = opened.params;
          return {
            isMultiple: () => mode === "selectMultiple",
            setFiles: async (files) => {
              // The protocol names the input only for choosers that an <input type="file"> opened.
              if (typeof backendNodeId !== "number") throw new Error("This file chooser belongs to no file input, so files cannot be set on it");
              await tab.cdpSender()("DOM.setFileInputFiles", { backendNodeId, files: Array.isArray(files) ? files : [files] });
              await tab.afterInput();
            },
          };
        }
        throw new Error(`Unsupported event ${event}; use "download" or "filechooser"`);
      },
    };
  }
}
