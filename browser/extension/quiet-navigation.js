// Keeps the browser's window where it is when an agent's click, key press or script leads somewhere.
//
// A page that opens a tab brings the browser to the front, whatever the tab. So a link that would open one is
// taken from the page once the page's own listeners are done with the click, and the extension opens its address
// in the background. A window a script opens (window.open) stays the page's, which may need its hold on it.
//
// Where Brave takes tracking parameters out of an address or skips a redirecting site, it cancels the
// navigation and opens the cleaned address anew. When the first one carried a user gesture, as every click and
// Enter does, the browser brings its window to the front for the second, over the app the user is typing in.
// The gesture is noted when the page starts the navigation, so it cannot be taken from it later: the page spends
// the gesture, cancels the navigation and starts the same one again without it.

import { FRONT_INPUT_WINDOW_MS, ignore, isPressInput } from "./shared.js";

// As long as Chromium lets a page act on a click or key press (its transient user activation).
const GESTURE_MS = 5_000;
// A page that is stuck takes no script; the input then goes out without the guard.
const INSTALL_WAIT_MS = 250;
// An origin nothing has: a message to it is delivered to nobody. The browser logs that, see isOwnMessage.
const NOBODY = "https://bruse.invalid";

const data = "userAgentData" in navigator ? /** @type {{ brands?: { brand: string }[] }} */ (navigator.userAgentData) : {};
export const reopensAddresses = (data.brands ?? []).some(({ brand }) => brand === "Brave");

/** @param {string} text Whether a console entry only tells that the gesture was spent. */
export const isOwnMessage = (text) => text.includes(NOBODY);

/**
 * Runs in the page's main frame, in the extension's own world. Installed again before every input, so that it
 * comes after the page's own listeners and leaves alone what they handled.
 * @param {number} gestureMs
 * @param {string} nobody
 */
export function restartWithoutGesture(gestureMs, nobody) {
  const own = /** @type {{ bruseQuiet?: (event: NavigateEvent) => void }} */ (globalThis);
  const until = Date.now() + gestureMs;
  if (own.bruseQuiet) navigation.removeEventListener("navigate", own.bruseQuiet);
  own.bruseQuiet = (event) => {
    const { url, sameDocument } = event.destination;
    // A form that posts and a download cannot be started again from their address.
    if (Date.now() > until || event.defaultPrevented || !event.cancelable || sameDocument || event.formData || event.downloadRequest !== null) return;
    if (!/^https?:/.test(url) || !navigator.userActivation.isActive) return;
    // A reload goes to an address the browser has cleaned already. Where the page may handle the navigation itself,
    // as the routers of web apps do, only an address with parameters is worth starting it twice, and none that
    // carries the page's own state. (Chromium ends the page when `event.info` is read outside the page's world.)
    if (event.navigationType === "reload" || event.navigationType === "traverse") return;
    if (event.canIntercept && (!new URL(url).search || event.destination.getState() !== undefined)) return;
    try {
      // Handing on a permission spends the gesture and does nothing else, as nobody gets the message.
      window.postMessage(0, /** @type {WindowPostMessageOptions} */ ({ targetOrigin: nobody, delegate: "payment" }));
    } catch {
      // The gesture stays, and with it the navigation as the page made it.
    }
    if (navigator.userActivation.isActive) return;
    event.preventDefault();
    if (event.navigationType === "replace") {
      location.replace(url);
      return;
    }
    // A link outside the page starts the navigation with what the page's link said of the referrer.
    const from = /** @type {{ sourceElement?: Element | null }} */ (event).sourceElement;
    const link = document.createElement("a");
    link.href = url;
    if (from instanceof HTMLAnchorElement || from instanceof HTMLAreaElement) {
      link.rel = from.rel;
      link.referrerPolicy = from.referrerPolicy;
    }
    link.click();
  };
  navigation.addEventListener("navigate", own.bruseQuiet);
}

/** @typedef {"mouse" | "key" | "script"} ClickSource What a click comes from: a button, Enter or a script. */

/**
 * Runs in every frame of the page, in the extension's own world, before every click: hands the extension the
 * address of a link that the click would open in a new tab. The user may click in the same page, so only a click
 * of the kind the agent is about to cause counts.
 * @param {ClickSource} source
 * @param {number} clickMs How long after this the click may come.
 */
export function handOverNewTabs(source, clickMs) {
  const own = /** @type {{ bruseLinks?: (event: Event) => void }} */ (globalThis);
  const until = Date.now() + clickMs;
  const types = ["click", "auxclick"];
  const before = own.bruseLinks;
  if (before) for (const type of types) removeEventListener(type, before, true);
  own.bruseLinks = (event) => {
    if (Date.now() > until || !(event instanceof MouseEvent) || event.shiftKey || event.altKey || event.button === 2) return;
    // The browser counts the presses of a mouse button in `detail` and makes a key's click with none.
    // A click made by a script comes from the agent's input too, when the page answers it with one.
    if (event.isTrusted && source !== (event.detail > 0 ? "mouse" : "key")) return;
    const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement);
    if (!link) return;
    const opensTab = () => {
      const target = (link.target || document.querySelector("base[target]")?.getAttribute("target") || "").toLowerCase();
      return event.button === 1 || event.ctrlKey || event.metaKey || (target === "_blank" && !link.relList.contains("opener"));
    };
    // The page may stop the click on any element it passes, so the last one it reaches decides.
    /** @param {Event} reached */
    const last = (reached) => {
      if (reached !== event || !(event.cancelBubble || event.currentTarget === window)) return;
      if (event.defaultPrevented || !/^https?:/.test(link.href) || link.hasAttribute("download") || !opensTab()) return;
      event.preventDefault();
      const url = link.href;
      const asThePage = () => window.open(url, "_blank", "noopener");
      chrome.runtime.sendMessage({ openInBackground: url, byScript: source === "script" }).then((taken) => taken || asThePage(), asThePage);
    };
    for (const node of event.composedPath()) node.addEventListener(event.type, last, { once: true });
  };
  for (const type of types) addEventListener(type, own.bruseLinks, true);
}

/**
 * Whether a command can make the page navigate or open a tab as if the user had asked for it.
 * @param {string} method
 * @param {GestureParams} params
 * @typedef {{ type?: unknown, key?: unknown, userGesture?: unknown } | null | undefined} GestureParams
 */
export const carriesGesture = (method, params) => isPressInput(method, params) || params?.userGesture === true;

/**
 * Prepares the page for a command that carries a gesture.
 * @param {number} tabId
 * @param {string} method
 * @param {GestureParams} params
 */
export async function keepWindowBack(tabId, method, params) {
  const source = !isPressInput(method, params) ? "script" : method === "Input.dispatchMouseEvent" ? "mouse" : params?.key === "Enter" ? "key" : null;
  /** @type {Promise<unknown>[]} */
  const installed = [];
  if (source) installed.push(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: handOverNewTabs, args: [source, FRONT_INPUT_WINDOW_MS] }));
  if (reopensAddresses) installed.push(chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: restartWithoutGesture, args: [GESTURE_MS, NOBODY] }));
  const settled = Promise.all(installed).catch(ignore("a page that takes no script, such as the browser's own, navigates as it does"));
  await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, INSTALL_WAIT_MS))]);
}

// How long after it cancelled a navigation the browser has to open the cleaned address.
const REOPEN_WAIT_MS = 500;
const REOPEN_COMMIT_MS = 30_000;

/**
 * Watches for the browser opening an address anew: the debugger's own navigation then ends as aborted, though
 * the page comes. Start it before the navigation; `reopened` tells after the abort whether another one brought a page.
 * @param {number} tabId
 */
export function watchReopening(tabId) {
  let begun = 0;
  /** @type {(value: boolean) => void} */
  let settle = () => {};
  /** @type {Promise<boolean>} */
  const page = new Promise((resolve) => (settle = resolve));
  let noteBegun = () => {};
  /** @type {Promise<void>} */
  const again = new Promise((resolve) => (noteBegun = resolve));
  /** @param {{ tabId: number, frameId: number }} details */
  const isPage = (details) => details.tabId === tabId && details.frameId === 0;
  /** @param {{ tabId: number, frameId: number }} details */
  const onBegun = (details) => {
    if (isPage(details) && ++begun > 1) noteBegun();
  };
  /** @param {{ tabId: number, frameId: number }} details */
  const onCommitted = (details) => {
    if (isPage(details) && begun > 1) settle(true);
  };
  chrome.webNavigation.onBeforeNavigate.addListener(onBegun);
  chrome.webNavigation.onCommitted.addListener(onCommitted);
  /** @param {number} ms */
  const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  return {
    /** @returns {Promise<boolean>} */
    async reopened() {
      await Promise.race([again, after(REOPEN_WAIT_MS)]);
      if (begun < 2) return false;
      return Promise.race([page, after(REOPEN_COMMIT_MS).then(() => false)]);
    },
    stop() {
      chrome.webNavigation.onBeforeNavigate.removeListener(onBegun);
      chrome.webNavigation.onCommitted.removeListener(onCommitted);
    },
  };
}
