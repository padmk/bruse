// Executes requests from the local MCP hub, which it holds a connection to (hub-connection.js): tab
// lifecycle, agent tab groups, raw CDP commands, browser management, history and downloads. Page
// logic lives in the MCP server.

import { ALL_TABS, accessMode, anyoneMayAccess, audienceOf, bothAudiences, endShareOfClosedTab, existingTab, mayAccess, mayRearrange, requireAccess, requireAgentEffect, requireOwnTab, seesWindow, visibleTabs } from "./access.js";
import { attachedTabIds, cdp, closeTab, consoleLogs, detach, hasNoPage, networkRequests, onCdpEvent, openDialog, pinnedError, restingTabIds, setDebugGate, tabState } from "./cdp.js";
import { waitForDownload } from "./downloads.js";
import { PAUSED_ERROR, isPaused } from "./pause.js";
import { agentTabs, createAgentTab, createAgentTabs, endSession, noteRearranged, onTabOpened, openingSession, setLiveSessions, tabsNotMoved } from "./sessions.js";
import { finishHandoff, markTab, nameTab, requestHandoff } from "./tab-metadata.js";
import { tabsOpenedByWindowCreate } from "./created-tabs.js";
import { checkPageUrl, checkRequest, checkTab } from "./guard.js";
import { CANCELLED_ERROR, beginRequest, cancelSessionRequests } from "./requests.js";
import { markHubAuthenticated, reconnectHub, sendToHub, startHubConnection } from "./hub-connection.js";
import { isRecord } from "./record.js";
import { LOAD_PAGE_HINT, PAIRING_HOST, MANAGEMENT_METHODS, actsOn, extensionBuild, ignore, isPressInput, isSessionId, logFailure, methodRules } from "./shared.js";

/** @typedef {import("./shared.js").LoadEnd} LoadEnd */
/** @typedef {import("./shared.js").Method} Method */
/** @template {Method} M @typedef {import("./shared.js").Params<M>} Params */
/** @template {Method} M @typedef {import("./shared.js").Result<M>} Result */
/** @typedef {import("./shared.js").TabInfo} TabInfo */
// One agent request: the session the hub says it comes from (null for a request without one) and its
// cancellation (see requests.js).
/** @typedef {import("./requests.js").AgentRequest} AgentRequest */

// The message of an error or rejection reason of any kind.
/** @param {unknown} error */
function errorText(error) {
  const message = isRecord(error) ? error.message : undefined;
  return typeof message === "string" ? message : String(error);
}

// Content scripts that this extension runs in pages (see cdp.js) get no access to its storage, which
// holds the access setting, the shares and the hub secret. Session storage starts out this way. Agent
// requests wait for the restriction, and fail while it has not taken effect (see handle).
const storageRestriction = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
]).then(
  () => null,
  (error) =>
    `${chrome.runtime.getManifest().name} could not keep web pages' content scripts out of its storage (${errorText(error)}), so it runs no agent requests. Ask the user to update the browser and reload the extension.`,
);

const LOAD_TIMEOUT_MS = 20_000;
// How long a page must have been ready to use, while the rest of it loads, for a wait to end.
const USABLE_AFTER_MS = 1_000;
const USABLE_CHECK_MS = 250;

// Only the extension's own popup can acknowledge a request. This does not
// change permissions, resume paused agents or signal approval of an action.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return false;
  if (!isRecord(message) || message.type !== "handoff.done" || typeof message.tabId !== "number" || typeof message.id !== "string" || typeof message.origin !== "string") return false;
  finishHandoff(message.tabId, message.id, message.origin).then(reply, () => reply(false));
  return true;
});
// CDP events the MCP server reacts to; the rest stay inside the extension.
const FORWARDED_EVENTS = new Set(["Page.javascriptDialogOpening", "Page.javascriptDialogClosed", "Page.fileChooserOpened", "Page.windowOpen"]);

/** @param {chrome.tabs.Tab} tab @returns {TabInfo} */
function tabInfo(tab) {
  return {
    id: idOf(tab),
    windowId: tab.windowId,
    active: tab.active,
    title: tab.title,
    url: tab.url,
    groupId: tab.groupId,
    lastAccessed: tab.lastAccessed,
    pendingUrl: tab.pendingUrl,
    status: tab.status,
  };
}

// The ID of a tab the tabs or windows API returned. The browser leaves it out only for tabs that are not
// in a window (such as those of the sessions API), which these calls do not return.
/** @param {chrome.tabs.Tab} tab */
function idOf(tab) {
  if (tab.id === undefined) throw new Error("The browser returned a tab without an ID");
  return tab.id;
}

// History and bookmarks are optional permissions that the user turns on in the popup.
/** @param {"history" | "bookmarks"} permission @param {string} what */
async function requirePermission(permission, what) {
  if (await chrome.permissions.contains({ permissions: [permission] })) return;
  const name = chrome.runtime.getManifest().name;
  throw new Error(`The user has not given ${name} access to ${what}. Tell the user; they can turn it on in the ${name} popup in the browser toolbar.`);
}

// Resolves with whether the tab finished loading; slow pages are returned as they are after the timeout.
// A page that opens a JavaScript dialog loads nothing until the dialog is answered (a page asking whether
// to leave holds the navigation back), so the wait ends there. It also ends when the tab closes (as one
// whose address turns out to be a download does), its page crashes, or `request` is cancelled.
// With `usable` the wait also ends once the page can be used though it is still loading (see isUsable).
/** @param {number} tabId @param {number} [timeoutMs] @param {AgentRequest} [request] @param {{ usable?: boolean }} [options] @returns {Promise<LoadEnd>} */
function waitForLoad(tabId, timeoutMs = LOAD_TIMEOUT_MS, request, { usable = false } = {}) {
  if (request?.signal.aborted) return Promise.reject(new Error(CANCELLED_ERROR));
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let usableTimer;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(usableTimer);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      request?.signal.removeEventListener("abort", onAbort);
      stopCdpWatch();
    };
    /** @param {LoadEnd} end */
    const done = (end) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(end);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(CANCELLED_ERROR));
    };
    const stopCdpWatch = onCdpEvent((id, method, _params, source) => {
      if (id !== tabId) return;
      if (method === "Page.javascriptDialogOpening") done({ loaded: false, reason: "dialog" });
      else if (method === "Inspector.targetCrashed" && !source) done({ loaded: false, reason: "crashed" });
    });
    /** @param {number} id @param {chrome.tabs.OnUpdatedInfo} change */
    const listener = (id, change) => {
      if (id === tabId && change.status === "complete") done({ loaded: true });
    };
    /** @param {number} id */
    const onRemoved = (id) => id === tabId && done({ loaded: false, reason: "closed" });
    const timer = setTimeout(() => done({ loaded: false, reason: "timeout" }), timeoutMs);
    const checkUsable = () => {
      if (!usable || !request || settled) return;
      isUsable(tabId, request).then((ready) => (ready ? done({ loaded: true }) : scheduleUsable()), () => scheduleUsable());
    };
    const scheduleUsable = () => {
      if (!usable || !request || settled) return;
      usableTimer = setTimeout(checkUsable, USABLE_CHECK_MS);
    };
    request?.signal.addEventListener("abort", onAbort, { once: true });
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (openDialog(tabId)) return done({ loaded: false, reason: "dialog" });
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === "complete") done({ loaded: true });
        else checkUsable();
      },
      () => done({ loaded: false, reason: "closed" }),
    );
  });
}

// Whether the page has had its document and scripts for a while and only waits for the rest, such as a slow
// image or an advertisement. The document being left is complete, so it never counts.
/** @param {number} tabId @param {AgentRequest} request */
async function isUsable(tabId, request) {
  const { result } = await cdp(tabId, "Runtime.evaluate", { expression: READY_FOR_MS, returnByValue: true }, undefined, USABLE_CHECK_MS * 4, request);
  return Number(result.value) >= USABLE_AFTER_MS;
}
const READY_FOR_MS = `(() => {
  const ready = performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd;
  return document.readyState === "interactive" && ready ? performance.now() - ready : -1;
})()`;

// Attaches the debugger before a navigation the browser itself performs. A page may ask whether to leave
// (beforeunload, after input); only an attached debugger learns of that dialog and can answer it, and
// without one the tab stays on a page that answers nothing. A tab the debugger cannot attach to
// navigates as it is.
/** @param {number} tabId @param {AgentRequest} request */
function attachBeforeLeaving(tabId, request) {
  return cdp(tabId, "Page.enable", {}, undefined, undefined, request).catch(ignore("a tab the debugger cannot attach to navigates as it is"));
}

// What a call reports about a tab, read first and checked last: a pause, a cancel or a share the user
// stopped while the call waited (a page loading, the tab being looked up) keeps the tab's title and
// address from the agent.
/** @param {chrome.tabs.Tab} tab @param {import("./requests.js").AgentRequest} request */
async function reportTab(tab, request) {
  await requireAgentEffect(request, { reach: [idOf(tab)] });
  return tabInfo(tab);
}

// A tab's history can hold pages agents may not open, such as the browser's internal pages the user
// visited before sharing the tab: an entry is gone to only when its address is one agents may open.
// Returns the entry's ID.
/**
 * @param {number} tabId
 * @param {unknown} entryId
 * @param {string | null | undefined} sessionId
 * @param {import("./requests.js").AgentRequest} request
 * @returns {Promise<number>}
 */
async function historyEntry(tabId, entryId, sessionId, request) {
  const { entries } = await cdp(tabId, "Page.getNavigationHistory", {}, sessionId, undefined, request);
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry) throw new Error(`The tab's history has no entry ${JSON.stringify(entryId)}`);
  checkPageUrl(entry.url);
  return entry.id;
}

// The browser answers Page.navigateToHistoryEntry before the step begins, when the tab may still report
// its old page as loaded; the step has begun once the entry is the current one. A step the browser does
// not take fails at its deadline. The readings go to the debugger directly, without the recovery and
// gates of cdp(): they only read, so one that answers after the deadline changes nothing.
const HISTORY_STEP_MS = 5_000;
/** @param {number} tabId @param {number} entryId */
async function historyStepBegun(tabId, entryId) {
  const deadline = Date.now() + HISTORY_STEP_MS;
  while (Date.now() < deadline) {
    // The debugger may be moving to the page's new process; the next reading is taken then.
    const reading = chrome.debugger.sendCommand({ tabId }, "Page.getNavigationHistory").then(currentEntryId, () => undefined);
    const current = await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, Math.max(deadline - Date.now(), 0), undefined))]);
    if (current === entryId) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The tab did not move to its history entry ${entryId} within ${HISTORY_STEP_MS / 1000} s`);
}

// The ID of the current entry in a Page.getNavigationHistory result, or undefined.
/** @param {unknown} history */
function currentEntryId(history) {
  if (!isRecord(history) || typeof history.currentIndex !== "number" || !Array.isArray(history.entries)) return undefined;
  /** @type {unknown} */
  const entry = history.entries[history.currentIndex];
  return isRecord(entry) && typeof entry.id === "number" ? entry.id : undefined;
}

const DOWNLOAD_HINT = 'The file is in the browser\'s downloads folder. To learn the path of such a download, call tab.playwright.waitForEvent("download") in a tab with a page before the tab.goto(url) that starts it (the goto fails with this message), then read the download\'s path().';

// Opens a tab without taking the user's focus: in the window the user used last or, when the browser has
// no normal window (none at all, or only popup and app windows), in a new window that opens unfocused.
// `gate` is the session's check right before the tab opens (see requireAgentEffect).
/** @param {string} url @param {() => Promise<void>} gate @returns {Promise<chrome.tabs.Tab>} */
async function openBackgroundTab(url, gate) {
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  await gate();
  if (window) return chrome.tabs.create({ url, windowId: window.id, active: false });
  const created = await chrome.windows.create({ url, focused: false });
  const tab = created?.tabs?.[0];
  if (!tab) throw new Error("The browser opened a window for the tab without a tab in it");
  return tab;
}

/** @param {string} url */
const withoutFragment = (url) => url.split("#")[0];

// Chromium ends the whole browser (a failed check, seen in version 156) when the debugger navigates a tab
// that never left the blank page it started with to another fragment of that page, such as
// about:blank#top. Whether a blank page is that first one cannot be read, so every navigation between
// fragments of a blank page goes through the page itself, which is the same navigation and safe.
// It runs as the user's own navigation would (with user activation), so that it gets a history entry
// that tab.back() returns to. Resolves with what Page.navigate replies for a navigation within a
// document, or with null when `params` name another kind of navigation, which the debugger performs.
/**
 * @param {number} tabId
 * @param {{ url?: unknown, frameId?: unknown } | undefined} params Of Page.navigate, as the agent sent them.
 * @param {AgentRequest} request
 * @returns {Promise<{ frameId: string } | null>}
 */
async function navigateWithinBlankPage(tabId, params, request) {
  // As the browser reads the address: with the scheme in lower case and without surrounding spaces.
  const given = String(params?.url ?? "");
  const url = URL.canParse(given) ? new URL(given).href : "";
  if (!url.startsWith("about:blank") || !url.includes("#")) return null;
  const tab = await chrome.tabs.get(tabId);
  if (withoutFragment(tab.url || "about:blank") !== withoutFragment(url)) return null;
  const { frameTree } = await cdp(tabId, "Page.getFrameTree", {}, undefined, undefined, request);
  if (params?.frameId !== undefined && params.frameId !== frameTree.frame.id) return null;
  const { exceptionDetails } = await cdp(tabId, "Runtime.evaluate", { expression: `location.href = ${JSON.stringify(url)}`, returnByValue: true, userGesture: true }, undefined, undefined, request);
  if (exceptionDetails) throw new Error(`Navigation to ${url} failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return { frameId: frameTree.frame.id };
}

// From User-Agent Client Hints, which Chromium browsers have and the DOM types leave out.
function browserName() {
  const data = "userAgentData" in navigator && isRecord(navigator.userAgentData) ? navigator.userAgentData : {};
  /** @type {unknown[]} */
  const entries = Array.isArray(data.brands) ? data.brands : [];
  const brands = entries.map((entry) => (isRecord(entry) ? entry.brand : undefined)).filter((brand) => typeof brand === "string");
  return brands.find((brand) => !/Chromium|Not.?A.?Brand/i.test(brand)) ?? "Chromium";
}

// The fingerprint of the code this extension runs (see shared.js), computed once per worker start.
const build = extensionBuild((file) => fetch(chrome.runtime.getURL(file)).then((response) => response.text())).catch(() => ({ hash: null }));

// Raw DevTools commands that end a tab's page, which only a tab's owner may do (see requireOwnTab).
const TAB_ENDING_CDP = new Set(["Page.close", "Page.crash"]);

// Each handler gets the request's parameters and the request itself (`request.session` is the agent
// session the hub says it comes from). Tab methods check access first (see access.js). A handler that
// prepares its action with awaits checks again with requireAgentEffect right before the action takes effect, since the user may
// have paused agents or stopped a share meanwhile; debugger commands are checked as they are sent
// (cdp.js) and closes in closeTab. There is one handler for each method of the protocol (shared.js), and
// each takes and returns what the protocol gives for its method.
/** @type {{ [M in Method]: (params: Params<M>, request: AgentRequest) => Result<M> | Promise<Result<M>> }} */
const handlers = {
  "browser.info": async (_, { session }) => {
    const mode = await accessMode();
    const { hidden } = await visibleTabs(session, await chrome.tabs.query({}));
    const problem = await storageRestriction;
    return {
      name: browserName(),
      userAgent: navigator.userAgent,
      version: chrome.runtime.getManifest().version,
      build: (await build).hash,
      id: chrome.runtime.id,
      paused: await isPaused(),
      access: { mode, hiddenTabs: hidden },
      ...(problem ? { problem } : {}),
    };
  },

  "tabs.list": async (_, { session }) => {
    const { shown, nameFor } = await visibleTabs(session, await chrome.tabs.query({}));
    return shown.map((tab) => {
      const info = tabInfo(tab);
      const name = nameFor(info.id);
      if (name) info.name = name;
      return info;
    });
  },

  "tabs.get": async ({ tabId }, request) => reportTab(await chrome.tabs.get(tabId), request),

  // The active tab of the window the user used last, when the session may use it.
  "tabs.selected": async (_, { session }) => {
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    const [tab] = window ? await chrome.tabs.query({ windowId: window.id, active: true }) : [];
    return tab?.id !== undefined && (await mayAccess(session, tab.id)) ? tabInfo(tab) : null;
  },

  "tabs.create": async ({ url }, request) => {
    const tabId = idOf(await createAgentTab(request.session, () => openBackgroundTab(url ?? "about:blank", () => requireAgentEffect(request))));
    // Attached first, so that a dialog the page opens while loading ends the wait and can be answered, and the
    // page's requests are known from the start.
    if (url) await cdp(tabId, "Network.enable", {}, undefined, undefined, request).catch(ignore("a page the debugger cannot attach to loads as it is"));
    if (url) await waitForLoad(tabId, undefined, request, { usable: true });
    const opened = await chrome.tabs.get(tabId).catch(() => null);
    // The browser closes a new tab whose address turns out to be a file to download.
    if (!opened) throw new Error(`The tab opened for ${url} closed right away, as the browser does when an address is a file, which it downloads instead of showing. ${DOWNLOAD_HINT}`);
    return reportTab(opened, request);
  },

  // CDP navigation reports blocked or failed loads instead of silently keeping the old page. The
  // browser lets an extension open a data: address only in a new tab: it aborts the navigation of an
  // existing one, also through the tabs API.
  // A tab without a page (its renderer crashed) takes no debugger command; the browser loads the address.
  "tabs.navigate": async ({ tabId, url }, request) => {
    if (await hasNoPage(tabId)) {
      await requireAgentEffect(request, { reach: [tabId] });
      await chrome.tabs.update(tabId, { url });
    }
    else if (!(await navigateWithinBlankPage(tabId, { url }, request))) {
      const { errorText, isDownload } = await cdp(tabId, "Page.navigate", { url }, undefined, undefined, request);
      if (isDownload) throw new Error(`${url} is a file, which the browser downloaded instead of showing, so the tab keeps its page. ${DOWNLOAD_HINT}`);
      if (errorText && /^data:/i.test(url)) throw new Error(`Navigation to a data: address failed (${errorText}): the browser opens such an address only in a new tab. Use cua.createBrowserTab("1", url) instead.`);
      if (errorText) throw new Error(`Navigation to ${url} failed: ${errorText}`);
    }
    await waitForLoad(tabId, undefined, request, { usable: true });
    return reportTab(await chrome.tabs.get(tabId), request);
  },

  // Back and forward reach only history entries agents may open (see historyEntry).
  "tabs.history": async ({ tabId, direction }, request) => {
    if (direction !== "back" && direction !== "forward" && direction !== "reload") throw new Error(`tabs.history takes the direction back, forward or reload, not ${JSON.stringify(direction)}`);
    await attachBeforeLeaving(tabId, request);
    if (direction === "reload") {
      const gate = () => requireAgentEffect(request, { reach: [tabId] });
      await checkTabWithAccess(tabId, gate);
      await gate();
      await chrome.tabs.reload(tabId);
    } else {
      const { entries, currentIndex } = await cdp(tabId, "Page.getNavigationHistory", {}, undefined, undefined, request);
      const ahead = direction === "back" ? entries.slice(0, currentIndex).reverse() : entries.slice(currentIndex + 1);
      if (!ahead.length) throw new Error(`The tab has no page to go ${direction} to in its history`);
      // The step goes to the adjacent entry by its ID, which must be one agents may open, so the user moving
      // the tab meanwhile cannot make it reach another. The browser's own step may pass over entries a
      // page added without the user's action; which entries those are is not reported, so this one stops
      // at each.
      const entryId = await historyEntry(tabId, ahead[0].id, undefined, request);
      await cdp(tabId, "Page.navigateToHistoryEntry", { entryId }, undefined, undefined, request);
      await historyStepBegun(tabId, entryId);
    }
    await waitForLoad(tabId, undefined, request, { usable: true });
    return reportTab(await chrome.tabs.get(tabId), request);
  },

  "tabs.waitForLoad": ({ tabId, timeoutMs, usable }, request) => waitForLoad(tabId, timeoutMs, request, { usable: Boolean(usable) }),

  "tabs.close": async ({ tabId }, request) => {
    await closeTab(tabId, { check: closeCheck(request, tabId) });
    return null;
  },

  "tabs.mark": ({ tabId, mark }, request) => markTab(tabId, mark, request),
  "tabs.handoff": ({ tabId, reason }, request) => requestHandoff(tabId, reason, request),
  "tabs.name": ({ tabId, name }, request) => nameTab(tabId, name, request),
  // The session's own tabs and their marks.
  "tabs.agent": async (_, { session }) => Object.fromEntries(Object.entries(await agentTabs()).filter(([, entry]) => entry.sessionId === session)),
  "session.end": (_, { session }) => endSession(session),
  "session.cancel": ({ before }, { session }) => ({ cancelled: cancelSessionRequests(session, before) }),

  cdp: async ({ tabId, method, params, sessionId, timeoutMs }, request) => {
    if (params !== undefined && !isRecord(params)) throw new Error(`${method} takes its parameters as an object`);
    // The debugger gate asks again as the command is sent (see setDebugGate below).
    const ends = TAB_ENDING_CDP.has(method);
    if (ends) await requireOwnTab(request, tabId);
    // Page.close closes the tab, so it closes it as every close does (see closeTab), which a pinned tab refuses.
    if (method === "Page.close") {
      await closeTab(tabId, { check: closeCheck(request, tabId) });
      return {};
    }
    if (method === "Page.navigateToHistoryEntry") await historyEntry(tabId, params?.entryId, sessionId, request);
    if (method === "Page.navigate" && !sessionId) {
      const withinBlankPage = await navigateWithinBlankPage(tabId, params, request);
      if (withinBlankPage) return withinBlankPage;
    }
    return cdp(tabId, method, params, sessionId, timeoutMs, ends ? { ...request, rearranges: true } : request);
  },
  "page.state": ({ tabId }, request) => tabState(tabId, request),
  // The page reports what it logged before only once the debugger is attached.
  "page.console": async ({ tabId }, request) => {
    await tabState(tabId, request).catch(ignore("a tab the debugger cannot attach to has the messages recorded so far"));
    await requireAgentEffect(request, { reach: [tabId] });
    return consoleLogs(tabId);
  },
  "page.network": ({ tabId }) => networkRequests(tabId),

  "history.search": async ({ text = "", startTime, endTime, maxResults = 100 }) => {
    await requirePermission("history", "the browsing history");
    return chrome.history.search({ text, startTime, endTime, maxResults });
  },

  "downloads.wait": ({ tabId, timeoutMs = 120_000 }, request) => waitForDownload(tabId, timeoutMs, request),

  // Browser organization through the WebExtensions APIs; only listed methods can be called.
  "browser.manage": async ({ namespace, method, args = [] }, request) => {
    if (!(isManagementNamespace(namespace) && MANAGEMENT_METHODS[namespace].includes(method))) throw new Error(`${namespace}.${method} is not available`);
    if (namespace === "bookmarks") await requirePermission("bookmarks", "the bookmarks");
    checkManagementArguments(namespace, method, args);
    const call = await withDefaults(namespace, method, args);
    const needs = await managementNeeds(namespace, method, call);
    // A pinned tab is the user's to keep (see closeTab), so pinning stays the user's: agents can neither
    // pin a tab, which would make it one they cannot close, nor unpin one. Moving a pinned tab to another
    // window or grouping it unpins it, so every rearrangement of a pinned tab is refused.
    if (namespace === "tabs" && method === "update" && isRecord(call[1]) && call[1].pinned !== undefined) {
      throw new Error("Refused: pinning and unpinning tabs is the user's; agents cannot change it");
    }
    // Access first, so that a refusal tells nothing of a tab the session may not see.
    const gate = async () => {
      await requireAgentEffect(request, needs);
      await refusePinned(needs.rearrange);
    };
    // Refused before any of its own preparation, and checked again right before it takes effect.
    await gate();
    const own = OPENING_METHODS[`${namespace}.${method}`] ?? CLOSING_METHODS[`${namespace}.${method}`] ?? LEAVING_METHODS[`${namespace}.${method}`];
    /** @param {number} groupId */
    const members = async (groupId) => (await chrome.tabs.query({ groupId })).map(idOf);
    const movesGroup = namespace === "tabGroups" && method === "move";
    const toCheck = movesGroup ? [...needs.rearrange, ...(await members(needs.groups[0]))] : needs.rearrange;
    const unmoved = toCheck.length ? await tabsNotMoved(toCheck) : new Set();
    const result = await (own ? own(request, call, gate) : gate().then(() => managementCall(namespace, method)(...call)));
    // A group moved to another window may get a new ID there.
    const moved = movesGroup && isRecord(result) && typeof result.id === "number" ? await members(result.id) : [];
    // A tab the user had moved stays theirs.
    const placed = [...new Set([...needs.rearrange, ...moved])].filter((tabId) => unmoved.has(tabId));
    if (placed.length) await noteRearranged(placed);
    return withoutHiddenTabs(request.session, namespace, result);
  },

  // Picks up edited extension files without visiting the extensions page.
  "extension.reload": () => {
    setTimeout(() => chrome.runtime.reload(), 100);
    return null;
  },
};

// For a method that needs the tab's loaded page (see PROTOCOL in shared.js). Checked after access, so
// that only a tab the session may use is reported as discarded.
const DISCARDED = `The browser discarded this tab to free memory, so its page and anything typed into it are gone. ${LOAD_PAGE_HINT}`;

// Management tab methods and how their first argument names tabs. Chrome lets several of them leave the
// tab out and act on the selected tab instead; agents must name it, so every target is checked.
/** @type {Partial<Record<string, "id" | "ids" | "options">>} */
const TAB_ARGUMENTS = {
  get: "id",
  update: "id",
  reload: "id",
  duplicate: "id",
  discard: "id",
  move: "ids",
  ungroup: "ids",
  remove: "ids",
  group: "options",
};

/** @typedef {keyof typeof MANAGEMENT_METHODS} ManagementNamespace */

/** @param {string} namespace @returns {namespace is ManagementNamespace} */
function isManagementNamespace(namespace) {
  return Object.hasOwn(MANAGEMENT_METHODS, namespace);
}

// A method of MANAGEMENT_METHODS, bound to its namespace. It takes the arguments the agent passed, which
// the browser checks against the method's signature, and resolves with what the method resolves with.
/** @param {ManagementNamespace} namespace @param {string} method @returns {(...args: unknown[]) => Promise<unknown>} */
function managementCall(namespace, method) {
  const api = chrome[namespace];
  /** @type {unknown} */
  const call = Reflect.get(api, method);
  if (!MANAGEMENT_METHODS[namespace].includes(method) || typeof call !== "function") throw new Error(`${namespace}.${method} is not available`);
  return async (...args) => Reflect.apply(call, api, args);
}

/** @param {unknown} value @returns {value is number} */
function isTabId(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

// A tab group ID that management arguments name, which the access checks read before the browser
// checks the call.
/** @param {unknown} value */
function groupIdOf(value) {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`Name the tab group by its ID, not ${JSON.stringify(value)}`);
  return value;
}

// The tabs a management call acts on, from arguments that name them explicitly.
/** @param {string} method @param {unknown[]} args @returns {number[]} */
function tabIdsOf(method, args) {
  const [first] = args;
  /** @type {unknown[]} */
  const ids = TAB_ARGUMENTS[method] === "id" ? [first] : TAB_ARGUMENTS[method] === "ids" ? [first].flat() : [isRecord(first) ? first.tabIds : undefined].flat();
  if (!ids.length || !ids.every(isTabId)) throw new Error(`management.tabs.${method} needs the ID${TAB_ARGUMENTS[method] === "id" ? "" : "s"} of the tab${TAB_ARGUMENTS[method] === "id" ? "" : "s"} it acts on`);
  return ids;
}

// Checks that hold in every access mode: tab methods name their tabs, and organizing tabs never
// navigates them (pages are opened and driven through tab objects).
/** @param {ManagementNamespace} namespace @param {string} method @param {unknown[]} args */
function checkManagementArguments(namespace, method, args) {
  if (namespace === "tabs" && TAB_ARGUMENTS[method]) tabIdsOf(method, args);
  if (namespace === "windows" && method === "create" && args[0] !== undefined && (typeof args[0] !== "object" || args[0] === null)) throw new Error("management.windows.create takes an object of properties");
  if (namespace === "tabs" && method === "update" && (args[1] === undefined || (typeof args[1] === "object" && args[1] !== null && "url" in args[1]))) {
    throw new Error("management.tabs.update takes a tab ID and properties without url; bind the tab with cua.getTab and use tab.goto to navigate");
  }
}

// Arguments that keep management in the background and predictable: a new window opens unfocused
// unless the caller says otherwise (a maximized or fullscreen window cannot open unfocused) and on
// about:blank unless it gets an address or a tab, and a new
// group opens in the window of its first tab instead of the browser's current window.
// checkManagementArguments has checked that windows.create takes an object or nothing and that
// tabs.group takes an object (whose tabIds tabIdsOf reads).
/** @param {ManagementNamespace} namespace @param {string} method @param {unknown[]} args @returns {Promise<unknown[]>} */
async function withDefaults(namespace, method, args) {
  const [first, ...rest] = args;
  const options = isRecord(first) ? first : undefined;
  if (namespace === "windows" && method === "create") {
    const focus = options?.state !== "maximized" && options?.state !== "fullscreen" ? { focused: false } : {};
    // Without an address the window's tab would show the browser's New Tab page, which agents may not use.
    const noAddress = options?.url === undefined || (Array.isArray(options.url) && !options.url.length);
    const page = noAddress && options?.tabId === undefined ? { url: "about:blank" } : {};
    return [{ ...focus, ...options, ...page }, ...rest];
  }
  // Spread as the browser would read them: no createProperties (undefined or null) adds nothing.
  const createProperties = options?.createProperties ?? {};
  if (namespace === "tabs" && method === "group" && options && options.groupId === undefined && isRecord(createProperties) && createProperties.windowId === undefined) {
    const { windowId } = await chrome.tabs.get(tabIdsOf(method, args)[0]);
    return [{ ...options, createProperties: { ...createProperties, windowId } }, ...rest];
  }
  return args;
}

// What a management call needs (see requireAgentEffect): the tabs it acts on must be reachable; those it
// pins, moves, groups, closes or discards, and those of a group it changes, the session's own; and the
// windows it changes, switches tabs in or moves tabs into, the session's own (see access.js). This only
// looks up which tabs and windows are involved; requireAgentEffect decides, in every access mode.
/**
 * @typedef {object} ManagementNeeds
 * @property {number[]} reach
 * @property {number[]} rearrange
 * @property {number[]} groups tab groups whose every tab, as requireAgentEffect lists them, the session must own
 * @property {unknown[]} windows window IDs as the agent named them, which requireAgentEffect checks
 * @property {(() => Promise<unknown[]>)[]} entering reads, at requireAgentEffect's check, the windows the call moves something into or changes the active tab of
 */
/** @param {ManagementNamespace} namespace @param {string} method @param {unknown[]} args @returns {Promise<ManagementNeeds>} */
async function managementNeeds(namespace, method, args) {
  /** @type {ManagementNeeds} */
  const needs = { reach: [], rearrange: [], groups: [], windows: [], entering: [] };
  // Tabs that leave their window for the target window move into it, which must be the session's. Where
  // the tabs and the target are is read at the check, as the user may move them meanwhile.
  /** @param {number[]} tabIds @param {() => Promise<unknown>} target */
  const moveInto = (tabIds, target) => {
    needs.entering.push(async () => {
      const [windowId, tabs] = await Promise.all([target(), Promise.all(tabIds.map(existingTab))]);
      return tabs.some((tab) => tab.windowId !== windowId) ? [windowId] : [];
    });
  };
  /** @param {number} groupId */
  const groupWindow = async (groupId) => (await chrome.tabGroups.get(groupId)).windowId;
  const [first, second] = args;
  const options = isRecord(first) ? first : undefined;
  const changes = isRecord(second) ? second : undefined;
  if (namespace === "tabs" && TAB_ARGUMENTS[method]) needs.reach.push(...tabIdsOf(method, args));
  if (namespace === "tabs" && (["move", "group", "ungroup", "remove", "discard"].includes(method) || (method === "update" && changes?.pinned !== undefined))) needs.rearrange.push(...tabIdsOf(method, args));
  // Activating or highlighting a tab switches what the user sees in its window, and so can unhighlighting
  // the active tab, which activates another highlighted one.
  if (namespace === "tabs" && method === "update" && ["active", "highlighted", "selected"].some((key) => changes?.[key] !== undefined)) {
    const [tabId] = tabIdsOf(method, args);
    needs.entering.push(async () => [(await existingTab(tabId)).windowId]);
  }
  if (namespace === "tabs" && method === "move" && changes?.windowId !== undefined) moveInto(tabIdsOf(method, args), async () => changes.windowId);
  if (namespace === "tabs" && method === "group") {
    if (options?.groupId !== undefined) {
      // Joining a group changes it, so the session must own every tab in it.
      needs.groups.push(groupIdOf(options.groupId));
      const groupId = groupIdOf(options.groupId);
      moveInto(tabIdsOf(method, args), () => groupWindow(groupId));
    } else {
      const windowId = isRecord(options?.createProperties) ? options.createProperties.windowId : undefined;
      moveInto(tabIdsOf(method, args), async () => windowId);
    }
  }
  // A new window may take an existing tab, which moves it.
  if (namespace === "windows" && method === "create" && options?.tabId !== undefined) {
    if (!isTabId(options.tabId)) throw new Error(`management.windows.create takes the ID of the tab it moves, not ${JSON.stringify(options.tabId)}`);
    needs.rearrange.push(options.tabId);
  }
  if (namespace === "windows" && (method === "update" || method === "remove")) needs.windows.push(first);
  if (namespace === "tabGroups" && (method === "update" || method === "move")) needs.groups.push(groupIdOf(first));
  if (namespace === "tabGroups" && method === "move" && changes?.windowId !== undefined) {
    const groupId = groupIdOf(first);
    needs.entering.push(async () => ((await groupWindow(groupId)) !== changes.windowId ? [changes.windowId] : []));
  }
  return needs;
}

// Refuses a management call that would rearrange a tab the user pinned (see the browser.manage handler).
/** @param {number[]} tabIds */
async function refusePinned(tabIds) {
  for (const tabId of tabIds) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.pinned) throw new Error(pinnedError(tabId));
  }
}

// The check an agent's close of one tab passes right before the tab goes (see closeTab).
/** @param {AgentRequest} request @param {number} tabId @returns {() => Promise<void>} */
const closeCheck = (request, tabId) => () => requireAgentEffect(request, { rearrange: [tabId] });

// A management call that this module carries out itself instead of the browser method of its name. The
// arguments are those checkManagementArguments, withDefaults and managementNeeds have passed; `gate` is
// the call's check, which it passes right before its action takes effect.
/** @typedef {(request: AgentRequest, args: unknown[], gate: () => Promise<void>) => Promise<unknown>} OwnManagementCall */

// Management calls that close tabs close each one with closeTab, so that a page asking whether to leave
// does not keep its tab open. Each tab is checked on its own as it goes, so the tabs of the same call that
// close first do not count against it. These, and the methods below, get the request, the call's
// arguments and `gate`, the call's check, which they pass right before their action takes effect.
/** @type {Partial<Record<string, OwnManagementCall>>} */
const CLOSING_METHODS = {
  "tabs.remove": async (request, args) => {
    await Promise.all(tabIdsOf("remove", args).map((tabId) => closeTab(tabId, { check: closeCheck(request, tabId) })));
  },
  // A window goes with its last tab. A window that holds a tab the user pinned is refused whole, before
  // any of its tabs close; closeTab still refuses a tab pinned while the others close.
  "windows.remove": async (_request, [windowId], gate) => {
    if (typeof windowId !== "number") throw new Error(`Name the window by its ID, not ${JSON.stringify(windowId)}`);
    const tabs = await chrome.tabs.query({ windowId });
    const pinned = tabs.filter((tab) => tab.pinned).map(idOf);
    if (pinned.length) throw new Error(`Refused: window ${windowId} holds ${pinned.length === 1 ? "tab" : "tabs"} ${pinned.join(", ")} pinned by the user, so agents cannot close it. Close its other tabs one by one instead.`);
    if (!tabs.length) {
      await gate();
      return chrome.windows.remove(windowId);
    }
    await Promise.all(tabs.map((tab) => closeTab(idOf(tab), { check: gate })));
  },
};

// Checks the page of a tab a call is about to reload or copy, right before the call's last gate, which
// is then the only wait before the effect. A refusal names the page's kind, so it is given only while
// the session still reaches the tab: access the user withdrew while the tab was read is reported instead.
/** @param {number} tabId @param {() => Promise<void>} gate */
async function checkTabWithAccess(tabId, gate) {
  try {
    await checkTab(tabId);
  } catch (error) {
    await gate();
    throw error;
  }
}

// Management calls that make a tab leave its page.
/** @type {Partial<Record<string, OwnManagementCall>>} */
const LEAVING_METHODS = {
  // Reloading loads the tab's page again, so it must be a page agents may use (checked after access).
  "tabs.reload": async (request, args, gate) => {
    const [tabId] = tabIdsOf("reload", args);
    await attachBeforeLeaving(tabId, request);
    await checkTabWithAccess(tabId, gate);
    await gate();
    return managementCall("tabs", "reload")(...args);
  },
};

// Management calls that open tabs. Like tabs.create, in every access mode, they open the tabs for the
// session: its own, in the agent group, closed when it ends.
/** @type {Partial<Record<string, OwnManagementCall>>} */
const OPENING_METHODS = {
  // The duplicate is the session's; the original keeps its owner or share. The browser activates a
  // duplicate, so the tab that was active in its window becomes active again, unless the user has
  // switched tabs since.
  // The duplicate copies the original's page, so the session must still reach it as the copy is made,
  // and the page must be one agents may use (checked after access).
  "tabs.duplicate": async ({ session }, args, gate) => {
    const [tabId] = tabIdsOf("duplicate", args);
    await checkTabWithAccess(tabId, gate);
    const { windowId } = await chrome.tabs.get(tabId);
    const [active] = await chrome.tabs.query({ windowId, active: true });
    const [duplicate] = await createAgentTabs(session, async () => {
      await checkTabWithAccess(tabId, gate);
      await gate();
      const tab = await chrome.tabs.duplicate(tabId);
      if (!tab) throw new Error(`The browser did not duplicate tab ${tabId}`);
      return [tab];
    });
    const duplicateId = idOf(duplicate);
    const stillActive = (await chrome.tabs.get(duplicateId).catch(() => null))?.active;
    if (active?.id !== undefined && active.id !== duplicateId && stillActive) await chrome.tabs.update(active.id, { active: true }).catch(ignore("the tab that was active may have closed meanwhile"));
    return chrome.tabs.get(duplicateId);
  },
  // A tab moved into the new window with `tabId` keeps its owner or share; the others are new.
  "windows.create": async ({ session }, [options], gate) => {
    /** @type {{ windowId?: number }} */
    const created = {};
    await createAgentTabs(session, async () => {
      await gate();
      // windows.create resolves with the window it opened.
      const window = /** @type {chrome.windows.Window | undefined} */ (await managementCall("windows", "create")(options));
      if (window?.id === undefined) throw new Error("The browser opened no window");
      created.windowId = window.id;
      // Only the tabs the call opened: a tab moved or opened into the window meanwhile is not the session's.
      return tabsOpenedByWindowCreate(options, window.tabs);
    });
    if (created.windowId === undefined) throw new Error("The browser opened no window");
    return chrome.windows.get(created.windowId, { populate: true });
  },
};

// Tabs the session may not reach are left out of management results, and so are windows and groups
// without any tab it may reach. `result` is what a method of `namespace` resolved with.
/** @param {string | null} session @param {ManagementNamespace} namespace @param {unknown} result */
async function withoutHiddenTabs(session, namespace, result) {
  if ((await accessMode()) === ALL_TABS) return result;
  /** @param {chrome.tabs.Tab[]} tabs */
  const filterTabs = async (tabs) => (await visibleTabs(session, tabs)).shown;
  if (namespace === "tabs") {
    // The tabs methods resolve with a tab, a list of tabs, a group ID (group) or nothing.
    const tabs = /** @type {chrome.tabs.Tab | chrome.tabs.Tab[] | number | undefined} */ (result);
    if (Array.isArray(tabs)) return filterTabs(tabs);
    if (tabs && typeof tabs === "object" && isTabId(tabs.id) && !(await filterTabs([tabs])).length) {
      throw new Error("This tab is not one of this session's tabs, and the user has not shared it");
    }
  }
  if (namespace === "windows" && result && typeof result === "object") {
    // The windows methods resolve with a window or a list of windows (remove with nothing).
    const windows = /** @type {chrome.windows.Window | chrome.windows.Window[]} */ (result);
    /** @param {chrome.windows.Window} window */
    const filterWindow = async (window) => (Array.isArray(window.tabs) ? { ...window, tabs: await filterTabs(window.tabs) } : window);
    // A window without an ID (the browser gives every window one) counts as one the session does not see.
    /** @param {chrome.windows.Window} window */
    const sees = async (window) => window.id !== undefined && (await seesWindow(session, window.id));
    if (Array.isArray(windows)) {
      const shown = [];
      for (const window of windows) if (await sees(window)) shown.push(await filterWindow(window));
      return shown;
    }
    if (!(await sees(windows))) throw new Error("This window holds no tab of this session or shared by the user");
    return filterWindow(windows);
  }
  if (namespace === "tabGroups") {
    // The tabGroups methods resolve with a group, a list of groups or nothing (move without a window).
    const groups = /** @type {chrome.tabGroups.TabGroup | chrome.tabGroups.TabGroup[] | undefined} */ (result);
    /** @param {chrome.tabGroups.TabGroup} group */
    const visible = async (group) => (await filterTabs(await chrome.tabs.query({ groupId: group.id }))).length > 0;
    if (Array.isArray(groups)) {
      const shown = [];
      for (const group of groups) if (await visible(group)) shown.push(group);
      return shown;
    }
    if (groups && !(await visible(groups))) throw new Error("This tab group holds no tab of this session or shared by the user");
  }
  return result;
}

// The debugger acts for an agent's request only while that request's session may use the tab, and for the
// extension's own work (downloads) only while some session may.
// A command that ends the tab's page comes with `rearranges` (see the cdp handler) and needs what closing
// the tab needs.
setDebugGate((tabId, caller) => {
  // cdp.js admits only EXTENSION_WORK and callers that name their session.
  if (!("session" in caller)) return anyoneMayAccess(tabId);
  return caller.rearranges ? mayRearrange(caller.session, tabId) : mayAccess(caller.session, tabId);
});

// A tab no session may reach keeps no debugger attached: after the user stops sharing it, switches to
// "agent tabs" or a session ends, it is detached at once.
async function detachUnreachable() {
  for (const tabId of [...attachedTabIds(), ...restingTabIds()]) if (!(await anyoneMayAccess(tabId))) await detach(tabId);
}
chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "session" && "sharedTabs" in changes) || (area === "local" && "accessMode" in changes)) detachUnreachable().catch(logFailure("Detaching the debugger from tabs no session may use"));
});
// A share ends with its tab.
chrome.tabs.onRemoved.addListener((tabId) => {
  endShareOfClosedTab(tabId).catch(logFailure("Ending the share of a closed tab"));
});

// A hub of a version before tab ownership sends requests without the session they come from.
// A hub client that did not name its session (no hello) acts for no session. Tabs that no session owns,
// such as the ones the user shares, would count as its own, so it may use none.
const NO_SESSION = "This request names no agent session: the MCP server that relays it did not say which session it comes from, so it may use no tab.";
const OUTDATED_HUB = `The ${chrome.runtime.getManifest().name} MCP server that relays this request is older than the browser extension and does not say which agent session it comes from. Ask the user to run \`bruse setup\` and start new agent sessions.`;

// Native messaging supplies the secret locally. Only HMAC proofs cross the hub port.
/**
 * The hub behind one connection (its generation `gen`, see hub-connection.js) and how far its
 * authentication got: whether it was challenged, the proof it must send back and whether it did.
 * @typedef {object} HubConnection
 * @property {number} gen
 * @property {boolean} verified
 * @property {boolean} busy
 * @property {boolean} challenged
 * @property {string | null} expectedBusyMac
 * @property {string | null} expectedHubMac
 */
/** @param {number} gen @returns {HubConnection} */
const unverifiedHub = (gen) => ({ gen, verified: false, busy: false, challenged: false, expectedBusyMac: null, expectedHubMac: null });
let hub = unverifiedHub(0);

// Only the popup needs live connection state. Send the verified state or the last pairing result on
// change, without storing a status that could outlive the worker or the hub.
/** @type {Set<chrome.runtime.Port>} */
const popups = new Set();
let pairingStatus = "idle";
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "popup" || port.sender?.id !== chrome.runtime.id || port.sender.url !== chrome.runtime.getURL("popup.html")) return;
  popups.add(port);
  port.onDisconnect.addListener(() => popups.delete(port));
  port.postMessage(hub.verified || pairingStatus);
});

/** @param {boolean} verified */
function updateConnection(verified, status = "idle") {
  if (hub.verified === verified && pairingStatus === status) return;
  pairingStatus = status;
  hub.verified = verified;
  for (const port of popups) {
    try {
      port.postMessage(verified || pairingStatus);
    } catch {
      // The popup closed before its disconnect event reached the worker.
      popups.delete(port);
    }
  }
}

// A new connection, or none: its hub has yet to authenticate and to report the live sessions.
/** @param {number} gen */
function resetHub(gen) {
  updateConnection(false, pairingStatus);
  hub = unverifiedHub(gen);
  setLiveSessions(null);
}

/** @param {ArrayBuffer | Uint8Array} bytes */
function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(length = 32) {
  return hex(crypto.getRandomValues(new Uint8Array(length)));
}

/** @param {string} secret @param {string} message */
async function hmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

// The code in PAIRING_FAILURES for an error of the native host call. Chrome for Testing 156 words them
// "Specified native messaging host not found.", "Access to the specified native messaging host is
// forbidden." (allowed_origins without this extension), "Native host has exited." and "Error when
// communicating with the native messaging host." (output that is not a native message).
/** @param {unknown} error @returns {keyof typeof import("./shared.js").PAIRING_FAILURES} */
function pairingFailure(error) {
  const message = errorText(error);
  if (/not found/i.test(message)) return "host-missing";
  if (/forbidden/i.test(message)) return "host-forbidden";
  return "host-failed";
}

// The answer to a hub's challenge: proof of the pairing secret, or why the extension has none.
/** @param {string} nonce @param {HubConnection} connection */
async function answerChallenge(nonce, connection) {
  // A restored profile can retain a stale secret. Only reuse it after a verified busy reply.
  // An existing pairing can still connect before setup installs the host during an upgrade.
  const stored = (await chrome.storage.local.get("hubSecret")).hubSecret;
  let hubSecret = typeof stored === "string" ? stored : undefined;
  if (!hubSecret || pairingStatus !== "busy") {
    try {
      /** @type {unknown} */
      const response = await chrome.runtime.sendNativeMessage(PAIRING_HOST, { type: "secret" });
      const secret = isRecord(response) ? response.secret : undefined;
      if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) throw new Error("Invalid native pairing response");
      hubSecret = secret;
      await chrome.storage.local.set({ hubSecret });
      await chrome.storage.local.remove("pendingHubSecret");
    } catch (error) {
      if (!hubSecret) {
        console.warn(`Native pairing unavailable: ${errorText(error)}`);
        return { type: "pairing-failed", reason: pairingFailure(error) };
      }
    }
  }
  const ownNonce = randomHex();
  connection.expectedBusyMac = await hmac(hubSecret, `busy:${ownNonce}`);
  connection.expectedHubMac = await hmac(hubSecret, `hub:${ownNonce}`);
  return { type: "auth", acceptsBusy: true, mac: await hmac(hubSecret, `extension:${nonce}`), nonce: ownNonce };
}

// Sends a message to the authenticated hub.
/** @param {Record<string, unknown>} message */
function send(message) {
  if (hub.verified) sendToHub(hub.gen, JSON.stringify(message));
}

/** @param {unknown} value @returns {value is Method} */
const isMethod = (value) => methodRules(value) !== undefined;

// Runs the handler of `method`; the types tie the parameters and the result to the method.
/**
 * @template {Method} M
 * @param {M} method
 * @param {Params<M>} params
 * @param {AgentRequest} request
 * @returns {Promise<Result<M>>}
 */
async function run(method, params, request) {
  return handlers[method](params, request);
}

// Handles one message of the hub connection of generation `gen`, resolving with the reply to send, if any.
/** @param {number} gen @param {unknown} text @returns {Promise<string | null>} */
async function handle(gen, text) {
  if (typeof text !== "string") return null;
  /** @type {unknown} */
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(message)) return null;
  if (gen !== hub.gen) resetHub(gen);
  if (message.type === "challenge") {
    // Each answer starts the native host, so whatever holds the port gets one per connection.
    if (hub.challenged) return null;
    hub.challenged = true;
    // A hub's nonce is 32 random bytes; whatever sends another holds the port without being a hub.
    const nonce = message.nonce;
    if (typeof nonce !== "string" || !/^[0-9a-f]{64}$/.test(nonce)) return null;
    const connection = hub;
    const reply = await answerChallenge(nonce, connection);
    if (hub !== connection) return null;
    if (reply.type === "pairing-failed") updateConnection(false, reply.reason);
    return JSON.stringify(reply);
  }
  if (!hub.verified && message.type === "busy" && hub.expectedBusyMac && message.mac === hub.expectedBusyMac) {
    hub.busy = true;
    updateConnection(false, "busy");
    return null;
  }
  if (!hub.verified && message.type === "auth-ok") {
    const valid = Boolean(hub.expectedHubMac) && message.mac === hub.expectedHubMac;
    hub.expectedHubMac = null;
    hub.expectedBusyMac = null;
    updateConnection(valid, valid ? "idle" : "failed");
    if (valid) markHubAuthenticated(gen);
    else reconnectHub(gen);
    return null;
  }
  const { id, method } = message;
  // A hub that has not proved the pairing secret gets a new connection, which challenges it again.
  if (!hub.verified) reconnectHub(gen);
  if (message.type === "live-sessions") {
    if (hub.verified && Array.isArray(message.sessionIds)) setLiveSessions(message.sessionIds.filter(isSessionId));
    return null;
  }
  if (id === undefined) return null; // keepalive
  if (!hub.verified) return JSON.stringify({ id, error: "The browser connection is being authenticated again; retry the call" });
  // The hub sends a session ID or null (browser-link.mjs); a hub too old to send any sends no session,
  // and anything but a session ID names none.
  // The request registers before its first await, with the REPL generation the hub says it comes from, so
  // a session.cancel that arrives after it reaches it (see requests.js).
  const { request, end } = beginRequest(isSessionId(message.session) ? message.session : null, message.generation);
  try {
    return await runRequest(id, method, message, request);
  } finally {
    end();
  }
}

// Checks and runs one agent request of the authenticated hub, resolving with the reply.
/** @param {unknown} id @param {unknown} method @param {Record<string, unknown>} message @param {AgentRequest} request @returns {Promise<string>} */
async function runRequest(id, method, message, request) {
  const { session } = request;
  const rules = methodRules(method);
  const storageProblem = await storageRestriction;
  if (storageProblem && !rules?.sessionless) return JSON.stringify({ id, error: storageProblem });
  try {
    if (!rules || !isMethod(method)) throw new Error(`Unknown method ${String(method)}`);
    const params = message.params ?? {};
    if (!isRecord(params)) throw new Error(`The parameters of ${method} are not an object`);
    if (!rules.pauseExempt && (await isPaused())) throw new Error(PAUSED_ERROR);
    if (!rules.sessionless && !("session" in message)) throw new Error(OUTDATED_HUB);
    if (!rules.sessionless && session === null) throw new Error(NO_SESSION);
    // Access comes first, so a request for a hidden tab learns nothing about the tab's page.
    /** @type {number | undefined} */
    let tabId;
    if (actsOn(method, "tab")) {
      if (typeof params.tabId !== "number") throw new Error(`${method} needs the ID of a tab, not ${String(JSON.stringify(params.tabId))}`);
      tabId = params.tabId;
      await requireAccess(session, tabId);
    }
    await checkRequest(method, params);
    if (tabId !== undefined && actsOn(method, "loaded-page") && (await chrome.tabs.get(tabId).catch(() => null))?.discarded) throw new Error(DISCARDED);
    // The authenticated hub sends each method the parameters PROTOCOL gives it (browser-link.mjs);
    // guard.js and the checks above read the fields they depend on as unknown.
    return JSON.stringify({ id, result: (await run(method, /** @type {Params<Method>} */ (params), request)) ?? null });
  } catch (error) {
    return JSON.stringify({ id, error: errorText(error) });
  }
}

// Events go only to the sessions that may use their tab now (`audience`, null for all); the hub routes
// them. An event no session may see is not sent. Working out the audience takes storage reads, so events
// pass through one queue and keep their order.
/** @type {Promise<void>} */
let eventQueue = Promise.resolve();
/** @param {Record<string, unknown>} event @param {() => Promise<string[] | null>} audience */
function sendEvent(event, audience) {
  eventQueue = eventQueue
    .then(async () => {
      const recipients = await audience();
      if (recipients === null || recipients.length) send({ ...event, type: "event", audience: recipients });
    })
    .catch(ignore("an event whose audience cannot be read goes to nobody, and the queue goes on"));
}

// A page's request to open a window names the address of the tab it opens, which belongs to whoever
// caused the opening: from a shared tab it goes only to the session whose input caused it (fixed now,
// as sessions.js does for ownership), and to nobody when that is not one session.
/** @param {number} tabId @param {string | null} initiator @returns {Promise<string[] | null>} */
async function openingAudience(tabId, initiator) {
  const audience = await audienceOf(tabId);
  if (audience !== null || (await accessMode()) === ALL_TABS) return audience;
  return initiator ? [initiator] : [];
}

onCdpEvent((tabId, method, params, sessionId) => {
  if (!FORWARDED_EVENTS.has(method)) return;
  if (method === "Page.windowOpen") {
    // The initiator is read at once, before any input that arrives while the audience is worked out.
    const audience = openingAudience(tabId, openingSession(tabId));
    sendEvent({ tabId, method, params, sessionId }, () => audience);
  } else {
    sendEvent({ tabId, method, params, sessionId }, () => audienceOf(tabId));
  }
});

// Tells sessions which tab a page opened, so that notifications name the exact tab.
// An opening is reported to the sessions that may use both the opening tab and the new one; openings in
// the user's own tabs are not reported.
onTabOpened((openerTabId, tabId, url, byAgent) => {
  sendEvent({ tabId: openerTabId, method: "tabs.opened", params: { tabId, url, byAgent } }, async () => bothAudiences(await audienceOf(openerTabId), await audienceOf(tabId)));
});

// Debugger sessions this extension still holds from before a service worker restart have lost their
// tracked state (and would never be detached when idle); start them over.
chrome.debugger
  .getTargets()
  .then((targets) => {
    for (const target of targets) if (target.attached && target.tabId !== undefined) chrome.debugger.detach({ tabId: target.tabId }).catch(ignore("the tab may have closed or been detached meanwhile"));
  })
  .catch(logFailure("Detaching debugger sessions from before the restart"));

startHubConnection({
  // A new connection, or none: its hub has yet to authenticate.
  opened: resetHub,
  closed: (gen) => {
    if (gen < hub.gen) return;
    // A refused socket means no hub. A rejected proof must refresh the secret next time.
    if (gen > hub.gen || hub.verified) updateConnection(false);
    else if (hub.challenged && !hub.busy && !pairingStatus.startsWith("host-")) updateConnection(false, "failed");
    resetHub(gen);
  },
  message: (gen, text) =>
    handle(gen, text).catch((error) => {
      // The hub gets no answer and drops the connection after its authentication deadline.
      console.error("Hub message failed:", error);
      return null;
    }),
});
