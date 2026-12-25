// The `cua` object exposed in the REPL: browser inventory, browser selection and tab binding.

import { MANAGEMENT_METHODS, isTabName } from "../../extension/shared.js";
import { callBrowser, currentCell, onBrowserEvent, onStop, refusal } from "../browser-port.mjs";
import { PRODUCT_NAME, VERSION } from "../config.mjs";
import { clip } from "./ax-tree.mjs";
import { GUIDE, help } from "./docs.mjs";
import { emitText } from "./output.mjs";
import { Tab, withScheme } from "./tab.mjs";

const BROWSER_ID = "1";
// How long a call waits for the tab of an opening its page reported. The extension may wait 300 ms for
// the page's report and then saves the tab's owner first, which takes longer on a busy machine; the wait
// ends as soon as the tab is known, so only a blocked popup waits it out.
const OPENED_TAB_WAIT_MS = 2_000;
// How long before the end of a call the states it owes are given up.
const OWED_MARGIN_MS = 500;
const TABS_HINT_MS = 1_000;
const MAX_HINTED_TABS = 8;

function waitForEvent(predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      stopEvents();
      stopWatch();
    };
    const timer = setTimeout(() => {
      end();
      reject(new Error("The expected browser event did not happen in time"));
    }, timeoutMs);
    const stopEvents = onBrowserEvent((event) => {
      if (!predicate(event)) return;
      end();
      resolve(event);
    });
    const stopWatch = onStop((reason, heard) => {
      end();
      if (heard) reject(reason);
    });
  });
}

const MANAGEMENT_DOCUMENTATION = `management: Chrome-compatible windows, tabs, tabGroups and bookmarks methods for organizing the
browser when the user asks for it. Arguments and results follow the chrome.* APIs.
${Object.entries(MANAGEMENT_METHODS)
  .map(([namespace, methods]) => `- ${namespace}: ${methods.join(", ")}`)
  .join("\n")}
In the default access mode, management sees only the tabs of this session and the tabs the user shared, and only
windows and groups that hold one. It changes, focuses, activates tabs in or moves tabs into only windows whose every
tab this session opened; a shared tab does not make its window this session's. Tabs that windows.create and tabs.duplicate open are this session's, like those of
cua.createBrowserTab, and close when it ends; windows.create opens an unfocused window unless focused is set.
Change only what the user asked for, confirm before deleting bookmarks or closing user tabs, and report what changed.`;

// Browser organization through the allow-listed WebExtensions methods, e.g. management.tabs.query({}).
const createCapabilities = (call) => ({
  management: {
    description: "Organize windows, tabs, tab groups and bookmarks.",
    documentation: async () => MANAGEMENT_DOCUMENTATION,
    ...Object.fromEntries(
      Object.entries(MANAGEMENT_METHODS).map(([namespace, methods]) => [
        namespace,
        Object.fromEntries(methods.map((method) => [method, (...args) => call("browser.manage", { namespace, method, args })])),
      ]),
    ),
  },
});

function sameUrl(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

// A tab that has not committed its first page yet (a tab a page just opened) has no url; the address it
// is opening is its pendingUrl.
const tabUrl = (tab) => (!tab.url && tab.pendingUrl ? tab.pendingUrl : tab.url);

function tabSummary(tab) {
  return {
    id: String(tab.id),
    ...(tab.name ? { name: tab.name } : {}),
    browserId: BROWSER_ID,
    title: tab.title,
    url: tabUrl(tab),
    ...(tab.lastAccessed ? { lastOpened: new Date(tab.lastAccessed).toISOString() } : {}),
  };
}

// What a list of tabs shows: a line for each, the one the user or an agent looked at last first. The address of a
// signed-in service can be a thousand characters long; the returned value has it whole.
/** @param {ReturnType<typeof tabSummary>[]} tabs */
function tabLines(tabs) {
  if (!tabs.length) return "No tabs.";
  const lines = tabs
    .toSorted((a, b) => (b.lastOpened ?? "").localeCompare(a.lastOpened ?? ""))
    .map(({ id, name, title, url }) => `${id} ${name ? `(${name}) ` : ""}${JSON.stringify(clip(title ?? "", 100))} ${clip(url ?? "", 150)}`);
  return `Tabs, last viewed first:\n${lines.join("\n")}`;
}

// Tabs that the user has not shared stay out of the lists; the agent learns how many there are and
// how to get at their pages.
function hiddenTabsNote(count) {
  if (!count) return null;
  return `${count} other tab${count === 1 ? " is" : "s are"} open in the browser but not shared with agents. To work on such a page, open its address in a tab of your own. Only if you need what that very tab holds, ask the user to switch to it and click "Share this tab" in the ${PRODUCT_NAME} toolbar popup.`;
}

function checkBrowser(id) {
  if (id !== undefined && String(id) !== BROWSER_ID && !/^(chrome|brave|browser|extension)$/i.test(String(id))) {
    throw new Error(`Unknown browser "${id}"; the connected browser is "${BROWSER_ID}"`);
  }
}

/** @param {import("../../extension/shared.js").BrowserCall} call @param {{ name?: string, url?: string }} reference */
async function namedTab(call, reference) {
  const { name } = reference;
  if ("url" in reference || !isTabName(name)) throw new Error("Pass { name } with a valid tab name and no URL");
  const matches = (await call("tabs.list")).filter((tab) => tab.name === name);
  if (matches.length !== 1) throw new Error(`Expected one tab named "${name}" in this session, found ${matches.length}. Check cua.listTabs().`);
  return matches[0];
}

/**
 * @param {import("../../extension/shared.js").BrowserCall} call
 * @param {{ queries?: string[], from?: string | number | Date, to?: string | number | Date, limit?: number }} [options]
 */
async function searchHistory(call, { queries, from, to, limit = 100 } = {}) {
  const search = async (text) =>
    call("history.search", {
      text,
      startTime: from ? new Date(from).getTime() : 0,
      endTime: to ? new Date(to).getTime() : undefined,
      maxResults: limit,
    });
  const results = queries?.length ? (await Promise.all(queries.map(search))).flat() : await search("");
  const unique = [...new Map(results.map((entry) => [entry.url, entry])).values()];
  return unique
    .sort((a, b) => (b.lastVisitTime ?? 0) - (a.lastVisitTime ?? 0))
    .slice(0, limit)
    .map((entry) => ({ url: entry.url, title: entry.title, dateVisited: entry.lastVisitTime === undefined ? null : new Date(entry.lastVisitTime).toISOString() }));
}

/** @param {Promise<{ id: string, title?: string, url?: string }[]>} listed */
async function bindingHint(listed) {
  const open = await Promise.race([listed, new Promise((resolve) => setTimeout(() => resolve([]), TABS_HINT_MS))]).catch(() => []);
  const list = open.slice(0, MAX_HINTED_TABS).map(({ id, title, url }) => `\n  cua.getTab("${id}")  ${JSON.stringify(title ?? "")} ${url ?? ""}`).join("");
  return `Variables last until the REPL restarts. ${list ? `Bind an open tab again:${list}` : "Open a page with cua.createBrowserTab(\"1\", url)."}`;
}

// One instance per REPL session: tracks bound tabs (so element numbers persist), shown documentation
// and notifications to report after each call. After dispose() every browser call of the instance
// fails, so code left over from a reset REPL (timers, un-awaited promises) sends no more requests; the
// server has the extension cancel those it sent before (ReplHost.reset in server.mjs).
export function createCua() {
  const tabs = new Map(); // tab id -> Tab
  const notifications = [];
  let documentationShown = false;
  let disposed = false;
  let deadline = Infinity;

  /** @type {import("../../extension/shared.js").BrowserCall} */
  const call = (method, ...params) => {
    // First, since only a refusal ends a loop that tries again on every error.
    const refused = refusal(currentCell.getStore());
    if (refused) return refused;
    if (disposed) return Promise.reject(new Error("This REPL session was reset; its browser objects no longer work"));
    return callBrowser(method, ...params);
  };
  const context = { call, waitForEvent, forget: (id) => tabs.delete(id), timeLeft: () => deadline - Date.now() };
  const capabilities = createCapabilities(call);

  // Page.windowOpen says a page opened a window; the browser's report of the new tab (tabs.opened, with
  // the opening tab and URL) resolves it. Notifications keep their order; an opening is reported once
  // its tab is known, and one that no tab answers was blocked.
  const stopEvents = onBrowserEvent((event) => {
    const opener = tabs.get(String(event.tabId));
    if (!opener) return;
    if (event.method === "Page.windowOpen") opener.openedTab = true;
    if (event.method === "Page.windowOpen") notifications.push({ opener: event.tabId, url: event.params.url, tabId: null, popup: event.params.popup });
    else if (event.method === "tabs.opened") {
      const unresolved = notifications.filter((n) => typeof n === "object" && n.opener === event.tabId && n.tabId === null);
      const opening = unresolved.find((n) => sameUrl(n.url, event.params.url));
      // A tab the user opened from this page (its context menu) is none of the agent's business.
      if (opening) Object.assign(opening, { tabId: event.params.tabId, byAgent: event.params.byAgent });
      else if (event.params.byAgent) notifications.push({ opener: event.tabId, url: event.params.url, tabId: event.params.tabId, byAgent: true });
    } else if (event.method === "Page.javascriptDialogOpening") {
      notifications.push(`Tab ${event.tabId} opened a JavaScript ${event.params.type} dialog: ${JSON.stringify(event.params.message)}. Handle it with getJsDialog().`);
    }
  });

  async function takeNotifications() {
    // The new tab of an opening is usually known within moments. The call's deadline may end the wait sooner.
    const waitUntil = Math.min(Date.now() + OPENED_TAB_WAIT_MS, deadline);
    while (Date.now() < waitUntil && notifications.some((n) => typeof n === "object" && n.tabId === null)) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, waitUntil - Date.now())));
    }
    return notifications.splice(0).map((n) => {
      if (typeof n === "string") return n;
      return n.tabId !== null
        ? n.byAgent === false
          ? `Tab ${n.opener} opened a new tab ${n.tabId} (${n.url}) on its own, not from the agent's input; it is the user's tab, not part of this session.`
          : `Tab ${n.opener} opened a new tab ${n.tabId} (${n.url}); bind it with \`await cua.getTab("${n.tabId}")\`.${n.popup ? " It is a popup window the page may wait for (a sign-in, a payment), but the two are not connected: if the page needs its answer, close the tab and click again with { allowPopup: true }, which brings the browser to the front." : ""}`
        : `Tab ${n.opener} tried to open ${n.url}, but this session got no new tab: the browser blocked it, or it counts as the user's because they have this page in front. Do not repeat the click; look at cua.listTabs(), open the address yourself or ask the user.`;
    });
  }

  function bind(info) {
    const id = String(info.id);
    if (!tabs.has(id)) tabs.set(id, new Tab(context, info));
    return tabs.get(id);
  }

  async function browserInfo() {
    const { name, version, access } = await call("browser.info");
    // After an update, a browser that still runs the previous extension, or an agent session started
    // before it, pairs two versions; the agent can tell the user how to bring them together.
    if (version !== VERSION && !versionWarned) {
      versionWarned = true;
      emitText(`Note: the ${PRODUCT_NAME} extension in the browser is version ${version}, but this MCP server is ${VERSION}. Ask the user to run \`bruse setup\` (or the installer again) and start a new agent session; until then some calls may fail.`);
    }
    return { id: BROWSER_ID, name, family: name.toLowerCase(), type: "extension", hiddenTabs: access?.hiddenTabs ?? 0 };
  }

  let versionWarned = false;

  function showDocumentation() {
    if (documentationShown) return;
    documentationShown = true;
    emitText(GUIDE);
  }

  async function listTabs() {
    return (await call("tabs.list")).map(tabSummary);
  }

  /** @param {number | string | { url?: string, name?: string, id?: unknown, mention?: unknown } | null} reference @param {{ browser?: string }} [options] */
  async function resolveTab(reference, { browser } = {}) {
    checkBrowser(browser);
    let info;
    if (typeof reference === "object" && reference && "name" in reference && !("id" in reference || "mention" in reference)) {
      info = await namedTab(call, reference);
    } else if (typeof reference === "object" && reference?.url && !("id" in reference || "mention" in reference)) {
      const matches = (await call("tabs.list")).filter((tab) => sameUrl(tabUrl(tab), reference.url));
      if (matches.length !== 1) {
        const note = matches.length ? null : hiddenTabsNote((await browserInfo()).hiddenTabs);
        throw new Error(`Expected exactly one tab with URL ${reference.url}, found ${matches.length}.${note ? ` ${note}` : ""}`);
      }
      [info] = matches;
    } else {
      const id = typeof reference === "object" ? Number(reference?.id ?? reference?.mention) : Number(reference);
      if (reference === null || reference === "" || !Number.isInteger(id)) throw new Error(`Invalid tab reference ${JSON.stringify(reference)}; pass a tab ID from cua.listTabs() or { url }`);
      info = await call("tabs.get", { tabId: id });
    }
    return { tab: bind(info), info };
  }

  /** @param {number | string | { url?: string, name?: string, id?: unknown, mention?: unknown } | null} reference @param {{ browser?: string }} [options] */
  async function getTab(reference, options = {}) {
    return (await resolveTab(reference, options)).tab;
  }

  async function createBrowserTab(browserId, address) {
    checkBrowser(browserId);
    const url = withScheme(address);
    const info = await call("tabs.create", { url });
    const tab = bind(info);
    tab.navigated();
    return tab;
  }

  function makeBrowser() {
    return {
      browserId: BROWSER_ID,
      documentation: async () => help("all"),
      history: (options) => searchHistory(call, options),
      tabs: {
        list: listTabs,
        get: (id) => getTab(id),
        new: () => createBrowserTab(BROWSER_ID),
        // Every window has an active tab; the selected one is in the window the user used last.
        selected: async () => {
          const active = await call("tabs.selected");
          return active ? bind(active) : undefined;
        },
      },
      user: {
        openTabs: async () => (await listTabs()).sort((a, b) => (b.lastOpened ?? "").localeCompare(a.lastOpened ?? "")),
        claimTab: (tab) => getTab(typeof tab === "object" ? tab.id : tab),
      },
      capabilities: {
        list: async () => Object.entries(capabilities).map(([id, capability]) => ({ id, description: capability.description })),
        get: async (id) => {
          if (!capabilities[id]) throw new Error(`Browser capability "${id}" is not available`);
          return capabilities[id];
        },
      },
    };
  }

  const cua = {
    async getState({ emit = true } = {}) {
      const browser = await browserInfo();
      const state = { apps: [], browsers: [{ ...browser, tabs: await listTabs() }] };
      if (emit) {
        showDocumentation();
        emitText(`Browser ${browser.id}: ${browser.name}. ${tabLines(state.browsers[0].tabs)}`);
        const note = hiddenTabsNote(browser.hiddenTabs);
        if (note) emitText(note);
      }
      return state;
    },
    async listBrowsers({ emit = true } = {}) {
      const browsers = [await browserInfo()];
      if (emit) emitText(JSON.stringify(browsers));
      return browsers;
    },
    /** @param {{ browser?: string, emit?: boolean }} [options] */
    async listTabs({ browser, emit = true } = {}) {
      checkBrowser(browser);
      const result = await listTabs();
      if (emit) {
        emitText(tabLines(result));
        const note = hiddenTabsNote((await browserInfo()).hiddenTabs);
        if (note) emitText(note);
      }
      return result;
    },
    /** @param {{ id?: string }} [options] */
    async getBrowser({ id } = {}) {
      checkBrowser(id);
      showDocumentation();
      return makeBrowser();
    },
    async createBrowserTab(browserId, url, options = {}) {
      const tab = await createBrowserTab(browserId, url);
      showDocumentation();
      if (options.emit !== false) tab.owe(options);
      return tab;
    },
    async getTab(reference, options = {}) {
      const { tab, info } = await resolveTab(reference, options);
      showDocumentation();
      if (options.emit === false) return tab;
      const url = tabUrl(info);
      // New-tab pages carry no content worth reading.
      if (/^(chrome|brave):\/\/newtab\/?$/.test(url ?? "")) emitText(`Browser tab: ${tab.id}, Title: "New Tab", URL: ${JSON.stringify(url)}. Use tab.goto(url) to load a page.`);
      // What the agent just did there may take a moment to show, which the end of the call does not wait for.
      else if (tab.changeExpected) emitText(await tab.getAXState({ ...options, emit: false }).catch((error) => `Browser tab: ${tab.id}. ${error.message}`));
      else tab.owe(options);
      return tab;
    },
    /** @param {string} [topic] */
    async help(topic) {
      const text = help(topic);
      emitText(text);
      return text;
    },
  };

  return {
    cua,
    takeNotifications,
    // Shows the tabs that the call opened or bound and did not read, in that order (see owe in tab.mjs).
    async showOwed() {
      const owing = [...tabs.values()].filter((tab) => tab.owed);
      const left = Math.max(0, deadline - Date.now() - OWED_MARGIN_MS);
      const texts = owing.map((tab) => {
        const about = `Browser tab: ${tab.id}`;
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const late = new Promise((resolve) => (timer = setTimeout(resolve, left, `${about}. It is open, but the call has no time left to show it; read it with getAXState().`)));
        // A tab whose page is gone (crashed or discarded) is bound all the same, so that the agent can load it again.
        // Nor is a failed look the failure of the call, whose own steps are done.
        const state = tab.owedState(late).catch((error) => `${about}. ${error.message}`);
        return state.finally(() => clearTimeout(timer));
      });
      for (const text of texts) emitText(await text);
    },
    // How to go on when a variable for a tab is gone: the open tabs and how to bind one.
    tabsHint: () => bindingHint(listTabs()),
    // When the running call's reply is due (a Date.now() time); waits end a moment before it.
    setDeadline(at) {
      deadline = at;
    },
    dispose() {
      disposed = true;
      stopEvents();
    },
  };
}
