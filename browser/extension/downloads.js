// Downloads by tab. A page that starts a download reports its URL over the debugger
// (Page.downloadWillBegin); the downloads API then reports the item without saying which tab started
// it. Each report is paired with the first unpaired item at that URL, in either order, so two tabs
// downloading the same URL get one file each. A tab waiting for a download takes its own next one.
// A download that starts in a tab the waiting tab opened from the agent's input counts for the waiting
// tab. A download the session's own input started moments before it began to wait counts too, once it is
// clear that the wait is not for another one. Downloads that no tab reported are never handed out.

import { EXTENSION_WORK, agentActedSince, cdp, onCdpEvent, sinceAgentInput } from "./cdp.js";
import { ALL_TABS, accessMode, parseSharedTabs, sharedTabs, wasSharedWhenClosed } from "./access.js";
import { tabOwner } from "./agent-state.js";
import { agentActedRightBefore, agentOpenerChain, onTabOpened, openingSession, rememberedOwner, tabInFront } from "./sessions.js";
import { PAUSED_ERROR, isPaused, onPausedChange } from "./pause.js";
import { CANCELLED_ERROR } from "./requests.js";
import { AGENT_INPUT_WINDOW_MS, ignore, logFailure } from "./shared.js";

/** @typedef {import("./shared.js").DownloadInfo} DownloadInfo */
/** @typedef {"complete" | "interrupted"} FinishedState */
/**
 * Why a waiting session may have a file a tab downloaded (see proofOfAccess).
 * @typedef {"all-tabs" | "share" | "owner"} AccessProof
 */
/**
 * What entitles a waiting call to the download it claimed.
 * @typedef {object} Grant
 * @property {number} source the tab the download came from
 * @property {AccessProof} proof
 */
/**
 * A call waiting for a tab's next download. `claimed` and `grant` are set together, when a download is
 * matched to the call; until then both are null.
 * @typedef {object} Waiter
 * @property {number} tabId
 * @property {string | null} sessionId
 * @property {number | null} claimed
 * @property {Grant | null} grant
 * @property {(downloadId: number, state: FinishedState) => Promise<void>} settle
 * @property {(error: Error) => void} fail
 */
/**
 * A tab a waiting tab's page opened from the agent's input, judged as a download source by the fallback.
 * @typedef {{ url: string, at: number, endedAt: number | null, referrer: string | null }} Popup
 */
/**
 * A tab's report that it downloads a URL; `sessionId` is the session whose input led to it, if one did.
 * @typedef {{ tabId: number, url: string, source: "held" | "debugger", at: number, sessionId: string | null }} DownloadReport
 */
/**
 * A download no call waited for: the tab it came from and that tab's openers, and the session whose input
 * started it.
 * @typedef {{ source: number, tabs: number[], sessionId: string, at: number }} EarlyDownload
 */
/** @typedef {{ id: number, urls: string[], at: number, referrer: string }} UnpairedItem */

const MAX_REMEMBERED = 200;

// The tab waiting for a download from `tabId`: the tab itself or a tab whose agent actions opened it
// (directly or not; a tab the user opened ends the chain), or null when none of them waits.
/**
 * @param {number} tabId
 * @returns {number | null}
 */
function waitingTab(tabId) {
  for (const tab of [tabId, ...agentOpenerChain(tabId)]) {
    for (const waiter of waiters) if (waiter.claimed === null && waiter.tabId === tab) return tab;
  }
  return null;
}

// Tabs that waiting tabs opened from the agent's input may turn into a download (a link to an
// attachment with target=_blank) before the debugger could report it. Their first document response is
// held for a moment instead: when it is a file rather than a page, the tab reports that download itself,
// like Page.downloadWillBegin does, and the response goes on. Nothing is matched by URL alone.
const INTERCEPT_MS = 15_000;
/** @type {Map<number, ReturnType<typeof setTimeout>>} */
const intercepting = new Map(); // tab id -> timer that ends the interception
// New tabs whose interception the debugger refused: in "agent tabs" mode it attaches only to a tab some
// session owns, and a page's new tab gets its owner only once its opening is judged (sessions.js), so
// interception starts again then. The attached debugger also reports the tab's download itself
// (Page.downloadWillBegin) when the response came before interception began.
/** @type {Set<number>} */
const refusedInterception = new Set();
const RENDERED_TYPES = /^(text\/|image\/|audio\/|video\/|application\/(xhtml\+xml|xml|json|pdf|javascript))/i;

/** @param {number} tabId */
function stopIntercepting(tabId) {
  refusedInterception.delete(tabId);
  if (!intercepting.has(tabId)) return;
  clearTimeout(intercepting.get(tabId));
  intercepting.delete(tabId);
  cdp(tabId, "Fetch.disable", {}, undefined, undefined, EXTENSION_WORK).catch(ignore("a tab that closed or detached intercepts nothing anymore"));
}

// Interception starts as early as possible, before it is known whether the agent opened the tab,
// because the response may come within milliseconds: when the tab is created, if a waiting tab's page
// just reported an opening after the agent's input, or at the latest when the browser reports the tab
// with its opener. A tab that turns out to be the user's is let go and its report ignored.
/** @type {Map<number, number>} */
const pageOpenedAt = new Map(); // waiting tab id -> when its page last reported an opening

onCdpEvent((...[tabId, method]) => {
  if (method === "Page.windowOpen" && waitingTab(tabId) !== null) pageOpenedAt.set(tabId, Date.now());
});

// A new tab's downloads wait for the judgment of its opening (see onTabOpened below).
/** @param {number} tabId */
function intercept(tabId) {
  if (agentOpened.has(tabId)) return;
  undecided.set(tabId, undecided.get(tabId) ?? []);
  enableInterception(tabId);
}

// `retry` marks the one further attempt made once the agent owns the tab, whichever of the refusal and
// the judgment of the opening comes first.
/** @param {number} tabId @param {boolean} [retry] */
function enableInterception(tabId, retry = false) {
  if (intercepting.has(tabId)) return;
  refusedInterception.delete(tabId);
  // Each attempt ends only itself, so a late failure or timer leaves a later attempt running.
  const timer = setTimeout(() => intercepting.get(tabId) === timer && stopIntercepting(tabId), INTERCEPT_MS);
  intercepting.set(tabId, timer);
  cdp(tabId, "Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] }, undefined, undefined, EXTENSION_WORK).catch(() => {
    // The debugger refused the tab or it closed; interception may start again once the agent owns it.
    if (intercepting.get(tabId) !== timer) return;
    clearTimeout(timer);
    intercepting.delete(tabId);
    if (retry) return;
    if (!agentOpened.has(tabId)) refusedInterception.add(tabId);
    else if (agentOpened.get(tabId) && waitingTab(tabId) !== null) enableInterception(tabId, true);
  });
}

// Tabs the agent or the user creates have no opener; only a page's opening can be a download.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId === undefined) return;
  const opening = [...pageOpenedAt].some(([source, at]) => Date.now() - at < AGENT_INPUT_WINDOW_MS && sinceAgentInput(source) < AGENT_INPUT_WINDOW_MS);
  if (opening && tab.id !== undefined) intercept(tab.id);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) => {
  // The page's reported opening has its tab now.
  pageOpenedAt.delete(sourceTabId);
  const popup = expectFile(sourceTabId, tabId, url);
  if (!popup) return;
  chrome.tabs.get(sourceTabId).then(
    (source) => (popup.referrer = source.url ?? null),
    ignore("without the opener's address the fallback matches no download to the popup"),
  );
});

/**
 * A new tab the agent's input led to may turn into the file a call waits for from the opener.
 * @param {number} sourceTabId
 * @param {number} tabId
 * @param {string} url
 * @param {string | null} [referrer] The address its download will name; "" for a tab the extension opened, which names none.
 */
export function expectFile(sourceTabId, tabId, url, referrer = null) {
  if (waitingTab(sourceTabId) === null || sinceAgentInput(sourceTabId) > AGENT_INPUT_WINDOW_MS) return null;
  /** @type {Popup} */
  const popup = { url, at: Date.now(), endedAt: null, referrer };
  popups.set(tabId, popup);
  intercept(tabId);
  return popup;
}

const CLOSED_TAB_MEMORY_MS = 10_000;
/** @type {Map<number, boolean>} */
const agentOpened = new Map(); // tab id -> whether the agent opened it, once known
/** @type {Map<number, number[]>} */
const undecided = new Map(); // new tab id -> download ids that wait for that decision
/** @type {Map<number, { popup: Popup, endedAt: number }>} */
const pendingPopups = new Map(); // popup tab id -> fallback match waiting for onTabOpened
/** @type {Set<number>} */
const closedTabs = new Set(); // tabs that closed while their opening decision or fallback may still run
/** @type {Map<number, ReturnType<typeof setTimeout>>} */
const forgetTimers = new Map();

/** @param {number} tabId */
function forgetClosedTabLater(tabId) {
  clearTimeout(forgetTimers.get(tabId));
  forgetTimers.set(tabId, setTimeout(() => {
    forgetTimers.delete(tabId);
    closedTabs.delete(tabId);
    agentOpened.delete(tabId);
    undecided.delete(tabId);
    pendingPopups.delete(tabId);
  }, CLOSED_TAB_MEMORY_MS));
}

onTabOpened((openerTabId, tabId, url, byAgent) => {
  agentOpened.set(tabId, byAgent);
  if (closedTabs.has(tabId)) forgetClosedTabLater(tabId);
  const held = undecided.get(tabId) ?? [];
  undecided.delete(tabId);
  const deferredPopup = pendingPopups.get(tabId);
  pendingPopups.delete(tabId);
  // The tab has its owner now; a tab still open and waited for may still turn into a file.
  if (byAgent && !closedTabs.has(tabId) && refusedInterception.has(tabId) && waitingTab(tabId) !== null) enableInterception(tabId, true);
  refusedInterception.delete(tabId);
  if (byAgent) {
    for (const downloadId of held) assign(downloadId, tabId).catch(logFailure("Assigning a download to the tab that opened it"));
    if (deferredPopup) tryMatchPopup(tabId, deferredPopup.popup, deferredPopup.endedAt);
  }
  if (!byAgent) {
    stopIntercepting(tabId);
    popups.delete(tabId);
    for (let i = reports.length - 1; i >= 0; i--) if (reports[i].tabId === tabId) reports.splice(i, 1);
  }
});

onCdpEvent((...[tabId, method, params]) => {
  if (method !== "Fetch.requestPaused" || !intercepting.has(tabId)) return;
  /** @param {string} name */
  const header = (name) => params.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  // Paused at the response stage, a request has a status code.
  const status = params.responseStatusCode;
  const isFile = /attachment/i.test(header("content-disposition")) || (status !== undefined && status < 300 && !RENDERED_TYPES.test(header("content-type")));
  const redirect = status !== undefined && status >= 300 && status < 400;
  if (isFile && agentOpened.get(tabId) !== false) reportDownload(tabId, params.request.url, "held");
  cdp(tabId, "Fetch.continueResponse", { requestId: params.requestId }, undefined, undefined, EXTENSION_WORK).catch(ignore("a tab that closed or detached releases its held response"));
  // A redirect is followed by the response that decides.
  if (!redirect) stopIntercepting(tabId);
});

// When the held response was missed (the server answered before interception started), a popup the
// agent opened counts as the source of a download only if all of this holds: the download's URL is the
// URL the popup was opened for, its referrer is the page that opened the popup, it was created after
// the popup, the popup's navigation ended without showing a page within moments of the download, and
// exactly one download and one popup fit.
// Anything ambiguous stays unassigned.
const FALLBACK_MATCH_MS = 1_000;
/** @type {Map<number, Popup>} */
const popups = new Map(); // popup tab id -> popup
/** @type {{ popup: Popup, endedAt: number }[]} */
const endedPopups = []; // popups whose navigation ended, kept for a while to judge ambiguity

/** @param {number} tabId */
function popupEnded(tabId) {
  const popup = popups.get(tabId);
  if (!popup || popup.endedAt !== null) return;
  const endedAt = (popup.endedAt = Date.now());
  endedPopups.push({ popup, endedAt });
  // Wait a moment for a download item that comes right after the navigation ended.
  setTimeout(() => matchPopup(tabId, endedAt), FALLBACK_MATCH_MS);
}

/**
 * A referrer may be cut to the origin by the page's referrer policy.
 * @param {string | null} referrer
 * @param {string | null} page
 */
function referredBy(referrer, page) {
  if (page === "") return !referrer;
  if (!referrer || !page) return false;
  return referrer === page || referrer === `${new URL(page).origin}/`;
}

/**
 * @param {number} tabId
 * @param {number} endedAt when the popup's navigation ended
 */
function matchPopup(tabId, endedAt) {
  const popup = popups.get(tabId);
  popups.delete(tabId);
  if (!popup) return;
  if (!agentOpened.has(tabId)) {
    pendingPopups.set(tabId, { popup, endedAt });
    return;
  }
  if (agentOpened.get(tabId) !== true) return;
  tryMatchPopup(tabId, popup, endedAt);
}

/**
 * @param {number} tabId
 * @param {Popup} popup
 * @param {number} endedAt when the popup's navigation ended
 */
function tryMatchPopup(tabId, popup, endedAt) {
  expire(unpairedItems);
  for (let i = endedPopups.length - 1; i >= 0; i--) if (Date.now() - endedPopups[i].endedAt > CLOSED_TAB_MEMORY_MS) endedPopups.splice(i, 1);
  // The download was asked for by the page that opened the popup.
  const items = unpairedItems.filter(
    (item) => item.urls.includes(popup.url) && item.at >= popup.at && Math.abs(item.at - endedAt) < FALLBACK_MATCH_MS && referredBy(item.referrer, popup.referrer),
  );
  const rivals = endedPopups.filter((other) => other.popup !== popup && other.popup.url === popup.url && Math.abs(other.endedAt - endedAt) < FALLBACK_MATCH_MS);
  if (items.length !== 1 || rivals.length) return;
  unpairedItems.splice(unpairedItems.indexOf(items[0]), 1);
  assign(items[0].id, tabId).catch(logFailure("Assigning a download to its popup"));
}

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => frameId === 0 && popups.delete(tabId));
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId }) => frameId === 0 && popupEnded(tabId));

chrome.tabs.onRemoved.addListener((tabId) => {
  popupEnded(tabId);
  pageOpenedAt.delete(tabId);
  clearTimeout(intercepting.get(tabId));
  intercepting.delete(tabId);
  refusedInterception.delete(tabId);
  // Keep `agentOpened` and `undecided` briefly after close: a popup that turns into a download can close
  // before onTabOpened finishes judging it or before matchPopup runs.
  closedTabs.add(tabId);
  forgetClosedTabLater(tabId);
});

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 */
function remember(map, key, value) {
  map.set(key, value);
  const oldest = map.keys().next();
  if (map.size > MAX_REMEMBERED && !oldest.done) map.delete(oldest.value);
}

const PAIRING_WINDOW_MS = 30_000;
const REPORT_MATCH_MS = 2_000;
/** @type {DownloadReport[]} */
const reports = []; // reports not yet paired with an item
/** @type {UnpairedItem[]} */
const unpairedItems = [];
/** @type {Map<number, FinishedState>} */
const finished = new Map(); // download id -> how it finished
/** @type {Set<Waiter>} */
const waiters = new Set();

/** @param {{ at: number }[]} list */
function expire(list) {
  const now = Date.now();
  for (let i = list.length - 1; i >= 0; i--) if (now - list[i].at > PAIRING_WINDOW_MS) list.splice(i, 1);
}

// The user's revocations (a share stopped, "all tabs" switched off), counted as their change events arrive
// (see below). A proof read while one came may rest on the setting before it, and the event found no grant
// to end yet, so that proof does not count.
let revocations = 0;

// Whether the grant still holds as its file goes out: agents not paused, and the setting it rests on still
// in storage, read now (the change event that ends a grant comes a moment after the user's click). A shared
// tab that is gone took its share along, which is no revocation; one that is still open and no longer
// shared was stopped.
/**
 * @param {Grant} grant
 * @returns {Promise<boolean>}
 */
async function grantHolds(grant) {
  const [paused, mode, shared, sourceOpen] = await Promise.all([isPaused(), accessMode(), sharedTabs(), chrome.tabs.get(grant.source).then(() => true, () => false)]);
  if (paused) throw new Error(PAUSED_ERROR);
  return grant.proof === "all-tabs" ? mode === ALL_TABS : grant.proof === "share" ? shared.has(grant.source) || !sourceOpen : true;
}

// Why the waiting session may have a file that `tabId` downloaded, or null: "all-tabs" (the mode lets
// it use every tab), "share" (the user shares the tab, also one that closed as it turned into the
// download) or "owner" (the session owns the tab, also a popup that closed and was opened for it). A wait
// in one tab never receives a file from a tab of another session that its tab opened.
/**
 * @param {string | null} sessionId
 * @param {number} tabId
 * @returns {Promise<AccessProof | null>}
 */
async function proofOfAccess(sessionId, tabId) {
  if ((await accessMode()) === ALL_TABS) return "all-tabs";
  // The tab may close during this check; tab IDs are not reused, so a share it closed with still counts.
  if ((await sharedTabs()).has(tabId) || wasSharedWhenClosed(tabId)) return "share";
  const open = await chrome.tabs.get(tabId).then(() => true, () => false);
  const owner = open ? await tabOwner(tabId) : rememberedOwner(tabId);
  return sessionId && owner === sessionId ? "owner" : null;
}

// Downloads that started before a call waited for them. A wait in a tab takes the latest one its session's
// input started there within EARLY_DOWNLOAD_MS before the wait, unless the agent acts in the tab within
// EARLY_GRACE_MS of the wait's start: then the wait is for what that action starts.
const EARLY_DOWNLOAD_MS = 10_000;
const EARLY_GRACE_MS = 1_500;
/** @type {Map<number, EarlyDownload>} */
const early = new Map(); // download id -> where it came from

/** @param {Waiter} waiter @param {number} startedAt when the wait began */
async function takeEarly(waiter, startedAt) {
  if (waiter.claimed !== null || !waiters.has(waiter) || agentActedSince(waiter.tabId, startedAt)) return;
  const found = [...early].filter(([, { tabs, sessionId, at }]) => tabs.includes(waiter.tabId) && sessionId === waiter.sessionId && startedAt - at < EARLY_DOWNLOAD_MS).at(-1);
  if (!found) return;
  const [downloadId, { source }] = found;
  if (await claim(waiter, downloadId, source)) update(downloadId);
}

// Whether a download may be the user's own: from the tab they are looking at, unless the agent acted right
// before. A new tab without a page yet offers nothing to click.
/** @param {number} tabId */
async function userMayHaveStarted(tabId) {
  if (agentActedRightBefore(tabId)) return false;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return Boolean(tab?.url) && tabInFront(tabId);
}

/**
 * @param {number} downloadId
 * @param {number} sourceTabId
 * @param {string | null} [sessionId] the session whose input started it, if known
 * @returns {Promise<void>}
 */
async function assign(downloadId, sourceTabId, sessionId = rememberedOwner(sourceTabId)) {
  // A new tab whose opening is still being judged gets its downloads once that is decided.
  const held = undecided.get(sourceTabId);
  if (held) {
    held.push(downloadId);
    return;
  }
  const tabId = waitingTab(sourceTabId) ?? sourceTabId;
  for (const waiter of [...waiters]) {
    if (waiter.claimed !== null || waiter.tabId !== tabId) continue;
    if (await claim(waiter, downloadId, sourceTabId)) return update(downloadId);
  }
  // One from the tab the user is looking at may be the user's own.
  if (sessionId && !(await userMayHaveStarted(sourceTabId))) remember(early, downloadId, { source: sourceTabId, tabs: [sourceTabId, ...agentOpenerChain(sourceTabId)], sessionId, at: Date.now() });
  update(downloadId);
}

/**
 * Gives the download to the waiting call if its session may have it.
 * @param {Waiter} waiter
 * @param {number} downloadId
 * @param {number} sourceTabId
 * @returns {Promise<boolean>}
 */
async function claim(waiter, downloadId, sourceTabId) {
  const generation = revocations;
  const proof = await proofOfAccess(waiter.sessionId, sourceTabId);
  // The user may have withdrawn access, or the waiter claimed or ended, while access was checked.
  if (!proof || generation !== revocations || waiter.claimed !== null || !waiters.has(waiter)) return false;
  // From here the grant, not the tab, decides: the tab may close (a popup that turned into the
  // download) without taking the file away; the user stopping the share or switching modes does.
  waiter.claimed = downloadId;
  waiter.grant = { source: sourceTabId, proof };
  // Earlier downloads of the tab are not what a later wait is for.
  for (const [id, { tabs }] of early) if (tabs.includes(waiter.tabId)) early.delete(id);
  return true;
}

// The user's explicit changes end grants that rested on them: stopping the share of a tab that is still
// open (a closed tab's share ends with it, which is no revocation), or switching to agent tabs.
// Decided at once, so a download that completes meanwhile cannot slip past the revocation.
chrome.storage.onChanged.addListener((changes, area) => {
  /** @param {(grant: Grant) => boolean} matches */
  const revoke = (matches) => {
    revocations++;
    for (const waiter of waiters) {
      if (waiter.grant && matches(waiter.grant)) waiter.fail(new Error("The user stopped sharing the tab the download came from, or changed which tabs agents may use"));
    }
  };
  if (area === "local" && changes.accessMode?.newValue !== undefined && changes.accessMode.newValue !== ALL_TABS) revoke((grant) => grant.proof === "all-tabs");
  if (area === "session" && "sharedTabs" in changes) {
    // Only shares this change removed; a tab that closed is marked before its share is removed (access.js).
    const now = new Set(parseSharedTabs(changes.sharedTabs.newValue));
    const stopped = new Set(parseSharedTabs(changes.sharedTabs.oldValue).filter((tabId) => !now.has(tabId) && !wasSharedWhenClosed(tabId)));
    if (stopped.size) revoke((grant) => grant.proof === "share" && stopped.has(grant.source));
  }
});

// Pausing ends every wait, so no file reaches an agent after the user paused.
onPausedChange((/** @type {boolean} */ paused) => {
  if (paused) for (const waiter of [...waiters]) waiter.fail(new Error(PAUSED_ERROR));
});

/** @param {number} downloadId */
function update(downloadId) {
  for (const waiter of waiters) {
    // Settling forgets the download's state at once, so it settles one waiter.
    const state = finished.get(downloadId);
    if (waiter.claimed === downloadId && state !== undefined) waiter.settle(downloadId, state).catch(logFailure("Handing out a download"));
  }
}

// A tab's own report that it downloads a URL. The browser reports a download (Page.downloadWillBegin,
// or a response the extension holds) before it creates the item, so a report only pairs with an item
// created after it; an item that already exists is someone else's, however close in time.
/**
 * @param {number} tabId
 * @param {string} url
 * @param {DownloadReport["source"]} source
 */
function reportDownload(tabId, url, source) {
  reports.push({ tabId, url, source, at: Date.now(), sessionId: openingSession(tabId) });
}

onCdpEvent((...[tabId, method, params]) => {
  if (method === "Page.downloadWillBegin") reportDownload(tabId, params.url, "debugger");
});

// A report pairs with the first item at its URL created after it; the tab's own item follows its report
// within moments. An item of the user's at the very same URL in those moments would be taken for it.
chrome.downloads.onCreated.addListener((item) => {
  expire(reports);
  // The popup fallback looks only at items from the last moments, so older ones can go.
  expire(unpairedItems);
  const now = Date.now();
  const urls = [item.url, item.finalUrl].filter(Boolean);
  const index = reports.findIndex((report) => urls.includes(report.url) && now - report.at < REPORT_MATCH_MS);
  if (index >= 0) {
    const [report] = reports.splice(index, 1);
    // A held response and Page.downloadWillBegin may both report this download; the other report must
    // not pair with another tab's item. Two reports from one source are two downloads.
    const twin = reports.findIndex((other) => other.tabId === report.tabId && other.url === report.url && other.source !== report.source);
    if (twin >= 0) reports.splice(twin, 1);
    assign(item.id, report.tabId, report.sessionId ?? undefined).catch(logFailure("Assigning a download to the tab that reported it"));
    return;
  }
  unpairedItems.push({ id: item.id, urls, at: now, referrer: item.referrer });
});

chrome.downloads.onChanged.addListener((delta) => {
  const current = delta.state?.current;
  if (current !== "complete" && current !== "interrupted") return;
  remember(finished, delta.id, current);
  update(delta.id);
});

// Resolves with the next download the tab starts once it completes. A newer wait for the same tab
// replaces an older one that got nothing (for example one left by an earlier call), so the newer one
// gets the next download. A cancelled call (see requests.js) ends its wait at once, also while its file
// is being looked up, so the file goes to no one.
// `caller` is the agent's request (see requests.js); the file goes to its session only from a tab it may use.
/**
 * @param {number} tabId
 * @param {number} timeoutMs
 * @param {import("./requests.js").AgentRequest} caller
 * @returns {Promise<DownloadInfo>}
 */
export function waitForDownload(tabId, timeoutMs, caller) {
  if (caller.signal.aborted) return Promise.reject(new Error(CANCELLED_ERROR));
  // Attaching makes sure the tab reports downloads; the waiter is registered first so nothing is missed.
  cdp(tabId, "Page.enable", {}, undefined, undefined, caller).catch(ignore("a tab that cannot report downloads leaves the wait to end on its timeout"));
  return new Promise((resolve, reject) => {
    const cancelled = () => waiter.fail(new Error(CANCELLED_ERROR));
    // Ends the wait's registration, deadline and cancellation listener; called once it settles.
    const end = () => {
      clearTimeout(timer);
      caller.signal.removeEventListener("abort", cancelled);
      waiters.delete(waiter);
    };
    /** @type {Waiter} */
    const waiter = {
      tabId,
      sessionId: caller.session,
      claimed: null,
      grant: null,
      settle: async (downloadId, state) => {
        clearTimeout(timer);
        finished.delete(downloadId);
        // The grant made when the download was matched decides, not the state of a tab that may have
        // closed. The waiter stays registered until the result goes out, so that stopping the share or
        // switching modes while the item is looked up still fails it, and what follows changes nothing.
        try {
          if (state === "interrupted") throw new Error("Download was interrupted");
          const [item] = await chrome.downloads.search({ id: downloadId });
          if (!item) throw new Error("The download is no longer in the browser's list of downloads");
          if (!waiter.grant || !(await grantHolds(waiter.grant))) throw new Error("The access to the tab the download came from was withdrawn");
          resolve({ path: item.filename });
        } catch (error) {
          reject(error);
        } finally {
          end();
        }
      },
      fail: (error) => {
        end();
        reject(error);
      },
    };
    const startedAt = Date.now();
    setTimeout(() => {
      takeEarly(waiter, startedAt).catch(logFailure("Handing out a download that started before the wait"));
    }, Math.min(EARLY_GRACE_MS, timeoutMs / 2));
    const timer = setTimeout(() => waiter.fail(new Error("The tab started no download that completed in time. One that began while the user had the page in front may count as theirs: ask them before starting it again")), timeoutMs);
    for (const older of waiters) if (older.tabId === tabId && older.claimed === null) older.fail(new Error("A newer wait for a download on this tab replaced this one"));
    waiters.add(waiter);
    caller.signal.addEventListener("abort", cancelled, { once: true });
    // The user may have paused while the request was checked; pausing later ends the wait (above).
    isPaused()
      .then((paused) => paused && waiter.fail(new Error(PAUSED_ERROR)))
      .catch(logFailure("Checking whether agents are paused for a download wait"));
  });
}
