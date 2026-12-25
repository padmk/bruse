// Keeps the browser's window where it is when an agent's click, key press or script leads somewhere.
//
// A page that opens a tab brings the browser to the front, whatever the tab. So the extension opens it in the
// background instead: the address of a link once the page's own listeners are done with the click
// (handOverNewTabs), and that of a window a script opens, for which the script gets a stand-in
// (standInForWindows). The page's own window comes only where the script needs its hold on it at once, for
// example to write into it, or where the agent asks for it (a sign-in window that answers the page).
//
// Where Brave takes tracking parameters out of an address or skips a redirecting site, it cancels the
// navigation and opens the cleaned address anew. When the first one carried a user gesture, as every click and
// Enter does, the browser brings its window to the front for the second, over the app the user is typing in.
// The gesture is noted when the page starts the navigation, so it cannot be taken from it later: the page spends
// the gesture, cancels the navigation and starts the same one again without it.

import { AGENT_INPUT_WINDOW_MS, FRONT_INPUT_WINDOW_MS, ignore, isPressInput } from "./shared.js";

// As long as Chromium lets a page act on a click or key press (its transient user activation).
const GESTURE_MS = AGENT_INPUT_WINDOW_MS;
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

/** @typedef {"mouse" | "key" | "script"} ClickSource What a click comes from: a button, a key or a script. */

/**
 * Runs in every frame of the page, in the extension's own world, before every press: hands the extension the
 * address of a link that the click would open in a new tab, and those standInForWindows() passes on. The user may
 * click in the same page, so only a click of the kind the agent is about to cause counts. Scripts of the page can
 * send the same events, so here is decided what they get: one tab of one press, while its gesture lasts.
 * @param {ClickSource} source
 * @param {number} clickMs How long after this the click may come.
 * @param {number} gestureMs How long the page may answer it with a click or window of its own.
 * @param {string} nobody
 */
export function handOverNewTabs(source, clickMs, gestureMs, nobody) {
  /** @typedef {{ url: string | null, window?: number, popup?: boolean }} Wanted */
  const own = /** @type {{ bruseLinks?: (event: Event) => void, bruseWindows?: { handed: Set<number>, ask: (wanted: Wanted, answer: (taken: boolean) => void) => boolean } }} */ (globalThis);
  const now = Date.now();
  const types = ["click", "auxclick"];
  if (own.bruseLinks) for (const type of types) removeEventListener(type, own.bruseLinks, true);
  const byScript = source === "script";
  let used = false;
  let pending = false; // until the extension answered and the gesture is spent, as the browser would do at once
  // Null when the frame may do everything, also where a page of another site around it does not tell.
  const sandbox = window.frameElement?.getAttribute("sandbox") ?? null;
  const opensTabs = sandbox === null || sandbox.toLowerCase().split(/\s+/).includes("allow-popups");
  const mayOpen = () => opensTabs && !used && Date.now() <= now + gestureMs && navigator.userActivation.isActive;
  const spendGesture = () => {
    try {
      window.postMessage(0, /** @type {WindowPostMessageOptions} */ ({ targetOrigin: nobody, delegate: "payment" }));
    } catch {
      // A page that may not hand on the permission keeps its gesture.
    }
  };
  /** @param {Wanted} wanted @param {(taken: boolean) => void} answer */
  const send = ({ url, window, popup }, answer) => {
    chrome.runtime.sendMessage({ openInBackground: url, window, popup, byScript }).then((taken) => answer(taken === true), () => answer(false));
  };

  // Whether the name is that of a frame, or of the page itself, which the link then leads.
  /** @param {string} name */
  const namesFrame = (name) => {
    if (/^_(self|parent|top|unfencedtop)$/i.test(name)) return true;
    /** @param {() => boolean} test */
    const holds = (test) => {
      try {
        return test();
      } catch {
        return false; // A page of another site tells only the names of its own frames.
      }
    };
    /** @param {Window} from @returns {boolean} */
    const inside = (from) => holds(() => from.name === name) || holds(() => {
      const named = /** @type {Record<string, any>} */ (/** @type {unknown} */ (from))[name];
      return Boolean(named) && named.window === named;
    }) || Array.from({ length: from.length }, (_, index) => from[index]).filter(Boolean).some(inside);
    return inside(top ?? window);
  };

  own.bruseLinks = (event) => {
    if (!(event instanceof MouseEvent) || event.shiftKey || event.altKey || event.button === 2) return;
    // The browser counts the presses of a mouse button in `detail` and makes a key's click with none.
    // A click made by a script comes from the agent's input too, when the page answers it with one.
    if (event.isTrusted ? Date.now() > now + clickMs || !opensTabs || source !== (event.detail > 0 ? "mouse" : "key") : !(mayOpen() || pending)) return;
    const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement);
    if (!link) return;
    const opensTab = () => {
      const target = link.target || document.querySelector("base[target]")?.getAttribute("target") || "";
      if (event.button === 1 || event.ctrlKey || event.metaKey) return true;
      return target !== "" && !link.relList.contains("opener") && (target.toLowerCase() === "_blank" || !(namesFrame(target) || besideLink(target)));
    };
    // A window does not list the frames in a shadow tree.
    const besideLink = (/** @type {string} */ name) => {
      const root = link.getRootNode();
      return root instanceof ShadowRoot && [...root.querySelectorAll("iframe")].some((frame) => frame.name === name);
    };
    // The page may stop the click on any element it passes, so the last one it reaches decides.
    /** @param {Event} reached */
    const last = (reached) => {
      if (reached !== event || !(event.cancelBubble || event.currentTarget === window)) return;
      if (event.defaultPrevented || !/^https?:/.test(link.href) || link.hasAttribute("download") || !opensTab()) return;
      event.preventDefault();
      if (pending && !event.isTrusted) return;
      used = pending = true;
      const url = link.href;
      send({ url }, (taken) => {
        pending = false;
        if (taken) spendGesture();
        else window.open(url, "_blank", "noopener");
      });
    };
    for (const node of event.composedPath()) node.addEventListener(event.type, last, { once: true });
  };
  for (const type of types) addEventListener(type, own.bruseLinks, true);

  // The windows handed over in this document outlast the press: a script may give one an address later.
  /** @param {number} id @param {object} news */
  const tell = (id, news) => dispatchEvent(new CustomEvent("bruse:window-news", { detail: JSON.stringify({ id, ...news }) }));
  const handed = own.bruseWindows?.handed ?? new Set();
  const first = !own.bruseWindows;
  own.bruseWindows = {
    handed,
    ask(wanted, answer) {
      const { window: id = -1, url } = wanted;
      if (!handed.has(id)) {
        if (!mayOpen()) return false;
        used = true;
      }
      send(wanted, (taken) => {
        if (taken) handed.add(id);
        // A blank window may turn out to need the real one, which takes the gesture.
        if (taken && url !== null) spendGesture();
        answer(taken);
      });
      return true;
    },
  };
  if (!first) return;
  addEventListener("bruse:window", (event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail !== "string") return;
    const { id, url, popup } = JSON.parse(event.detail);
    if (typeof id === "number" && own.bruseWindows?.ask({ window: id, url, popup }, (taken) => tell(id, { taken }))) event.preventDefault();
  }, true);
  chrome.runtime.onMessage.addListener((message) => {
    if (typeof message?.windowClosed === "number") tell(message.windowClosed, { closed: true });
  });
}

/**
 * Runs in every frame of the page, in the page's own world, before every press: for a while window.open() gives
 * the page's scripts a stand-in for the window, and the address goes to the extension, which opens it in the
 * background. The stand-in takes later addresses too, and tells when its tab closed. A script that wants more of
 * the window before its task ends, or of a blank one while the gesture lasts, gets the real one.
 * @param {ClickSource} source
 * @param {number} gestureMs How long to do so; 0 ends it.
 */
export function standInForWindows(source, gestureMs) {
  /** @typedef {{ taken?: boolean, closed?: boolean }} News */
  /** @typedef {{ renew: ((source: ClickSource, ms: number) => void) | null, lastId: number, windows: Map<number, (news: News) => void> }} State */
  const key = Symbol.for("bruse.windows");
  const page = /** @type {Window & Record<symbol, State | undefined>} */ (/** @type {unknown} */ (window));
  if (page[key]?.renew) return page[key].renew(source, gestureMs);
  if (!gestureMs) return;
  // What outlasts this while: a script may hold a window for long.
  /** @type {State} */
  const state = page[key] ?? { renew: null, lastId: 0, windows: new Map() };
  if (!page[key]) {
    Object.defineProperty(page, key, { value: state });
    addEventListener("bruse:window-news", (event) => {
      if (!(event instanceof CustomEvent) || typeof event.detail !== "string") return;
      const { id, ...news } = JSON.parse(event.detail);
      state.windows.get(id)?.(news);
    });
  }

  const naturalOpen = window.open;
  const naturalClick = HTMLElement.prototype.click;
  const naturalRevoke = URL.revokeObjectURL;
  let from = source;
  let until = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  // The window of this press, until it is known whose it is: there is one of each, as in the browser.
  /** @type {object | null} */
  let current = null;

  /** @param {ClickSource} source @param {number} ms */
  const renew = (source, ms) => {
    from = source;
    until = Date.now() + ms;
    current = null;
    clearTimeout(timer);
    if (ms) timer = setTimeout(restore, ms);
    else restore();
  };
  const restore = () => {
    until = 0;
    if (window.open === open) window.open = naturalOpen;
    if (Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "click")?.value === click) Reflect.deleteProperty(HTMLAnchorElement.prototype, "click");
    state.renew = null;
  };
  // A script may take a blob's address back right after opening it, when the browser would have read it already.
  const keepBlobs = () => {
    if (URL.revokeObjectURL !== naturalRevoke) return;
    URL.revokeObjectURL = (url) => void setTimeout(() => Reflect.apply(naturalRevoke, URL, [url]), gestureMs);
    setTimeout(() => (URL.revokeObjectURL = naturalRevoke), gestureMs);
  };
  /** @param {unknown} url */
  const addressOf = (url) => {
    try {
      const { href } = new URL(String(url), document.baseURI);
      if (href.startsWith("blob:")) keepBlobs();
      return /^(https?|blob):/.test(href) ? href : null;
    } catch {
      return null;
    }
  };
  // Whether the name is that of a frame, or of the page itself, which the address would then go to. (Also in
  // handOverNewTabs: a function that runs in the page takes none along.)
  /** @param {string} name */
  const namesFrame = (name) => {
    if (/^_(self|parent|top|unfencedtop)$/i.test(name)) return true;
    /** @param {() => boolean} test */
    const holds = (test) => {
      try {
        return test();
      } catch {
        return false; // A page of another site tells only the names of its own frames.
      }
    };
    /** @param {Window} from @returns {boolean} */
    const inside = (from) => holds(() => from.name === name) || holds(() => {
      const named = /** @type {Record<string, any>} */ (/** @type {unknown} */ (from))[name];
      return Boolean(named) && named.window === named;
    }) || Array.from({ length: from.length }, (_, index) => from[index]).filter(Boolean).some(inside);
    return inside(top ?? window);
  };
  // Whether the script answers input the agent did not make.
  const isTheUsers = () => {
    const { event } = window;
    if (!event?.isTrusted || !(event instanceof MouseEvent || event instanceof KeyboardEvent)) return false;
    const byMouse = event instanceof MouseEvent && (!/click$/.test(event.type) || event.detail > 0);
    return from !== (byMouse ? "mouse" : "key");
  };

  /** @param {any[]} args What the page called window.open() with. */
  function open(...args) {
    const natural = () => Reflect.apply(naturalOpen, window, args);
    if (Date.now() > until || !navigator.userActivation.isActive || isTheUsers()) return natural();
    if (current) return null;
    const [url = "", target = "", wanted = ""] = args;
    const name = String(target);
    const features = String(wanted ?? "").toLowerCase();
    const blank = url === "" || url === "about:blank";
    const alone = /\bno(opener|referrer)\b(?!\s*=\s*(0|no|false)\b)/.test(features);
    /** @type {string | null} What the window is to show. */
    let address = blank ? null : addressOf(url);
    if ((name && name.toLowerCase() !== "_blank" && namesFrame(name)) || (blank ? alone : !address)) return natural();

    const popup = !alone && /\b(popup|width|height|innerwidth|innerheight)\b/.test(features);
    const id = ++state.lastId;
    const itself = {};
    current = itself;
    // "new": the task that opened it still runs; "asked": the extension has yet to answer; "handed": it has the
    // window; "real": the page has one of its own; "lost": there is none.
    /** @type {"new" | "asked" | "handed" | "real" | "lost"} */
    let stage = "new";
    /** @type {Window | null} */
    let real = null;
    let closed = false;
    const settle = (/** @type {typeof stage} */ next) => {
      stage = next;
      if (current === itself && (next !== "handed" || address)) current = null;
    };
    const makeReal = () => {
      if (stage !== "real") {
        real = Reflect.apply(naturalOpen, window, [address ?? url, ...args.slice(1)]);
        settle(real || alone ? "real" : "lost");
      }
      return real;
    };
    const ask = () => {
      const sent = address;
      const later = stage === "handed";
      stage = "asked";
      state.windows.set(id, (news) => {
        if (news.closed) closed = true;
        if (news.taken === undefined || closed || stage !== "asked") return;
        if (!news.taken) return void (later ? settle("lost") : makeReal());
        settle("handed");
        if (address !== sent) ask();
      });
      const heard = !dispatchEvent(new CustomEvent("bruse:window", { cancelable: true, detail: JSON.stringify({ id, url: address, popup }) }));
      if (!heard) later ? settle("lost") : makeReal();
    };
    if (alone) {
      ask();
      return null;
    }
    // The page's task is over with the next message, so it wants no more of the window for now.
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      if (stage === "new" && !closed) ask();
    };
    port2.postMessage(0);

    /** @param {unknown} url */
    const goTo = (url) => {
      const href = addressOf(url);
      if (stage === "real" || !href) {
        const window = makeReal();
        if (window) window.location.href = String(url);
        return;
      }
      address = href;
      if (stage === "handed") ask();
    };
    const place = {
      get href() { return address ?? "about:blank"; },
      set href(url) { goTo(url); },
      assign: goTo,
      replace: goTo,
      toString: () => address ?? "about:blank",
    };
    /** @type {Record<PropertyKey, unknown>} */
    const own = { opener: window, name, focus() {}, blur() {}, close() { closed = true; if (stage === "new") settle("lost"); } };
    // The real window, where the script may still need it: before the extension opened the address.
    const needed = () => (stage === "real" || (!closed && (stage === "new" || !address)) ? makeReal() : null);
    /** @param {Window} window @param {PropertyKey} property */
    const read = (window, property) => {
      const value = Reflect.get(window, property);
      return typeof value === "function" && !value.prototype ? value.bind(window) : value;
    };
    return new Proxy(own, {
      get(_, property) {
        if (real) return read(real, property);
        if (property === "location") return place;
        if (property === "closed") return closed || stage === "lost";
        if (property in own || property === "then" || typeof property === "symbol") return Reflect.get(own, property);
        const window = needed();
        return window ? read(window, property) : undefined;
      },
      set(_, property, value) {
        if (property === "location" && !real) goTo(value);
        else {
          const window = real ?? (property in own ? null : needed());
          Reflect.set(window ?? own, property, value);
        }
        return true;
      },
    });
  }
  // Scripts also open a tab with a click on a link they never put in the page, where no listener hears of it.
  /** @this {HTMLAnchorElement} */
  function click() {
    const opens = !this.isConnected && this.target && (this.target.toLowerCase() === "_blank" || !namesFrame(this.target)) && !this.hasAttribute("download") && /^https?:/.test(this.href);
    if (opens && Date.now() <= until && navigator.userActivation.isActive && !this.relList.contains("opener")) open(this.href, "_blank", "noopener");
    else Reflect.apply(naturalClick, this, []);
  }
  window.open = /** @type {typeof window.open} */ (open);
  Object.defineProperty(HTMLAnchorElement.prototype, "click", { configurable: true, writable: true, value: click });
  state.renew = renew;
  renew(source, gestureMs);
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
 * @param {boolean | undefined} ownWindows Whether the page is to open its windows itself; undefined from a server
 *   that does not know of it and could not tell the agent how to get a window the page needs.
 */
export async function keepWindowBack(tabId, method, params, ownWindows) {
  /** @type {ClickSource} */
  const source = method === "Input.dispatchMouseEvent" ? "mouse" : method === "Input.dispatchKeyEvent" ? "key" : "script";
  const [clickMs, gestureMs] = ownWindows ? [0, 0] : [FRONT_INPUT_WINDOW_MS, GESTURE_MS];
  const everywhere = { target: { tabId, allFrames: true }, injectImmediately: true };
  const installed = [
    chrome.scripting.executeScript({ ...everywhere, func: handOverNewTabs, args: [source, clickMs, gestureMs, NOBODY] }),
    chrome.scripting.executeScript({ ...everywhere, world: "MAIN", func: standInForWindows, args: [source, ownWindows === false ? GESTURE_MS : 0] }),
  ];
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
