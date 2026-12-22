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
 * A download's pairing with its source tab (see pairings).
 * @typedef {{ valid: boolean }} Pairing
 */
/**
 * What entitles a waiting call to the download it claimed.
 * @typedef {object} Grant
 * @property {number} source the tab the download came from
 * @property {AccessProof} proof
 * @property {Pairing} pairing
 * @property {boolean} revoked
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
 * @property {() => void} supersede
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
  if (waitingTab(sourceTabId) === null || sinceAgentInput(sourceTabId) > AGENT_INPUT_WINDOW_MS) return;
  /** @type {Popup} */
  const popup = { url, at: Date.now(), endedAt: null, referrer: null };
  popups.set(tabId, popup);
  chrome.tabs.get(sourceTabId).then(
    (source) => (popup.referrer = source.url ?? null),
    ignore("without the opener's address the fallback matches no download to the popup"),
  );
  intercept(tabId);
});

/** @type {Map<number, boolean>} */
const agentOpened = new Map(); // tab id -> whether the agent opened it, once known
/** @type {Map<number, number[]>} */
const undecided = new Map(); // new tab id -> download ids that wait for that decision
onTabOpened((openerTabId, tabId, url, byAgent) => {
  agentOpened.set(tabId, byAgent);
  const held = undecided.get(tabId) ?? [];
  undecided.delete(tabId);
  // The tab has its owner now; a tab still waited for may still turn into a file.
  if (byAgent && refusedInterception.has(tabId) && waitingTab(tabId) !== null) enableInterception(tabId, true);
  refusedInterception.delete(tabId);
  if (byAgent) for (const downloadId of held) assign(downloadId, tabId).catch(logFailure("Assigning a download to the tab that opened it"));
  if (!byAgent) {
    stopIntercepting(tabId);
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
  if (!referrer || !page) return false;
  try {
    return referrer === page || referrer === `${new URL(page).origin}/`;
  } catch {
    return false;
  }
}

/**
 * @param {number} tabId
 * @param {number} endedAt when the popup's navigation ended
 */
function matchPopup(tabId, endedAt) {
  const popup = popups.get(tabId);
  popups.delete(tabId);
  for (let i = endedPopups.length - 1; i >= 0; i--) if (Date.now() - endedPopups[i].endedAt > 3 * FALLBACK_MATCH_MS) endedPopups.splice(i, 1);
  if (!popup || agentOpened.get(tabId) === false) return;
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
  agentOpened.delete(tabId);
  undecided.delete(tabId);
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
/** @type {Map<number, number>} */
const owners = new Map(); // download id -> tab id
/** @type {Map<number, FinishedState>} */
const finished = new Map(); // download id -> how it finished
/** @type {Set<Waiter>} */
const waiters = new Set();

/** @param {{ at: number }[]} list */
function expire(list) {
  const now = Date.now();
  for (let i = list.length - 1; i >= 0; i--) if (now - list[i].at > PAIRING_WINDOW_MS) list.splice(i, 1);
}

// The user's revocations (a share stopped, "all tabs" switched off) are counted as their change events
// arrive (see below). A proof read while one came may rest on the setting before it, and the change event
// found no grant to end yet; such a proof is read again, a few times at most.
let revocations = 0;
const PROOF_READS = 3;

/**
 * @param {string | null} sessionId
 * @param {number} tabId
 * @returns {Promise<AccessProof | null>}
 */
async function currentProof(sessionId, tabId) {
  for (let read = 0; read < PROOF_READS; read++) {
    const generation = revocations;
    const proof = await proofOfAccess(sessionId, tabId);
    if (generation === revocations) return proof;
  }
  return null;
}

// Whether the grant still holds as its file goes out: not revoked, agents not paused, and the setting it
// rests on still in storage, read now (the change event that ends a grant comes a moment after the
// user's click). A shared tab that is gone took its share along, which is no revocation; one that is
// still open and no longer shared was stopped. A reading during which a revocation's event came is
// taken again, as in currentProof.
/**
 * @param {Grant} grant
 * @returns {Promise<boolean>}
 */
async function grantHolds(grant) {
  for (let read = 0; read < PROOF_READS; read++) {
    const generation = revocations;
    const [paused, mode, shared, sourceOpen] = await Promise.all([isPaused(), accessMode(), sharedTabs(), chrome.tabs.get(grant.source).then(() => true, () => false)]);
    if (paused) throw new Error(PAUSED_ERROR);
    if (generation !== revocations) continue;
    const rests = grant.proof === "all-tabs" ? mode === ALL_TABS : grant.proof === "share" ? shared.has(grant.source) || !sourceOpen : true;
    return rests && !grant.revoked;
  }
  return false;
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

// A download's pairing with its source tab, made when the download is matched and withdrawn when that
// match proves ambiguous (also before a deferred match is made); a grant that a waiting call holds
// refers to it.
/** @type {Map<number, Pairing>} */
const pairings = new Map(); // download id -> pairing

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
  const pairing = pairings.get(downloadId);
  if (pairing && (await claim(waiter, downloadId, source, pairing))) update(downloadId);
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
  const pairing = pairings.get(downloadId) ?? { valid: true };
  if (!pairing.valid) return;
  remember(pairings, downloadId, pairing);
  const tabId = waitingTab(sourceTabId) ?? sourceTabId;
  remember(owners, downloadId, tabId);
  for (const waiter of [...waiters]) {
    if (waiter.claimed !== null || waiter.tabId !== tabId) continue;
    if (await claim(waiter, downloadId, sourceTabId, pairing)) return update(downloadId);
    if (!pairing.valid) return;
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
 * @param {Pairing} pairing
 * @returns {Promise<boolean>}
 */
async function claim(waiter, downloadId, sourceTabId, pairing) {
  const proof = await currentProof(waiter.sessionId, sourceTabId);
  // The pairing may have been withdrawn, or the waiter claimed or ended, while access was checked.
  if (!proof || !pairing.valid || waiter.claimed !== null || !waiters.has(waiter)) return false;
  // From here the grant, not the tab, decides: the tab may close (a popup that turned into the
  // download) without taking the file away; the user stopping the share or switching modes does.
  waiter.claimed = downloadId;
  waiter.grant = { source: sourceTabId, proof, pairing, revoked: false };
  // Earlier downloads of the tab are not what a later wait is for.
  for (const [id, { tabs }] of early) if (tabs.includes(waiter.tabId)) early.delete(id);
  return true;
}

// The user's explicit changes end grants that rested on them: stopping the share of a tab that is still
// open (a closed tab's share ends with it, which is no revocation), or switching to agent tabs.
// Decided at once, so a download that completes meanwhile cannot slip past the revocation; a proof being
// read meanwhile is read again (see currentProof).
chrome.storage.onChanged.addListener((changes, area) => {
  /** @param {(grant: Grant) => boolean} matches */
  const revoke = (matches) => {
    revocations++;
    for (const waiter of waiters) {
      if (!waiter.grant || waiter.grant.revoked || !matches(waiter.grant)) continue;
      waiter.grant.revoked = true;
      waiter.fail(new Error("The user stopped sharing the tab the download came from, or changed which tabs agents may use"));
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

/** @type {Map<number, number>} */
const pairedAt = new Map(); // download id -> when a report paired it

/** @param {number} downloadId */
function update(downloadId) {
  const wait = (pairedAt.get(downloadId) ?? 0) + AMBIGUITY_MS - Date.now();
  if (wait > 0) return void setTimeout(() => update(downloadId), wait);
  pairedAt.delete(downloadId);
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
// within moments. If a second item at that URL comes within AMBIGUITY_MS of the report without a report
// of its own, either could be the tab's: the pairing is withdrawn and the waiting call fails instead of
// returning someone else's file. Paired downloads are handed out only after that window.
const AMBIGUITY_MS = 150;
/** @type {{ urls: string[], at: number, itemId: number }[]} */
const recentPairs = []; // report pairings still open to doubt

chrome.downloads.onCreated.addListener((item) => {
  pairNewItem(item);
});

/** @param {chrome.downloads.DownloadItem} item */
function pairNewItem(item) {
  expire(reports);
  // The popup fallback looks only at items from the last moments, so older ones can go.
  expire(unpairedItems);
  const now = Date.now();
  const urls = [item.url, item.finalUrl].filter(Boolean);
  for (let i = recentPairs.length - 1; i >= 0; i--) if (now - recentPairs[i].at > AMBIGUITY_MS) recentPairs.splice(i, 1);
  const index = reports.findIndex((report) => urls.includes(report.url) && now - report.at < REPORT_MATCH_MS);
  if (index >= 0) {
    const [report] = reports.splice(index, 1);
    // A held response and Page.downloadWillBegin may both report this download; the other report must
    // not pair with another tab's item. Two reports from one source are two downloads.
    const twin = reports.findIndex((other) => other.tabId === report.tabId && other.url === report.url && other.source !== report.source);
    if (twin >= 0) reports.splice(twin, 1);
    recentPairs.push({ urls, at: report.at, itemId: item.id });
    pairedAt.set(item.id, report.at);
    assign(item.id, report.tabId, report.sessionId ?? undefined).catch(logFailure("Assigning a download to the tab that reported it"));
    return;
  }
  const doubted = recentPairs.find((pair) => pair.urls.some((url) => urls.includes(url)));
  if (doubted) withdraw(doubted.itemId);
  unpairedItems.push({ id: item.id, urls, at: now, referrer: item.referrer });
}

/** @param {number} downloadId */
function withdraw(downloadId) {
  owners.delete(downloadId);
  const pairing = pairings.get(downloadId);
  if (pairing) pairing.valid = false;
  else remember(pairings, downloadId, { valid: false });
  for (const waiter of waiters) {
    if (waiter.claimed === downloadId) waiter.fail(new Error("Another download of the same URL started at the same moment, so it is unclear which file came from this tab; check the downloads folder"));
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  const current = delta.state?.current;
  if (current !== "complete" && current !== "interrupted") return;
  remember(finished, delta.id, current);
  if (owners.has(delta.id)) update(delta.id);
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
        owners.delete(downloadId);
        finished.delete(downloadId);
        // The grant made when the download was matched decides, not the state of a tab that may have
        // closed. The waiter and its pairing stay registered until the result goes out, so that stopping
        // the share, switching modes or a doubted match while the item is looked up still ends the grant.
        const granted = () => waiters.has(waiter) && waiter.grant && !waiter.grant.revoked && waiter.grant.pairing.valid;
        const withdrawn = () => new Error("The download's match with this tab was withdrawn or its access revoked");
        try {
          if (!granted()) throw withdrawn();
          if (state === "interrupted") throw new Error("Download was interrupted");
          const [item] = await chrome.downloads.search({ id: downloadId });
          if (!granted()) throw withdrawn();
          if (!item) throw new Error("The download is no longer in the browser's list of downloads");
          // Set, as granted() just checked.
          const { grant } = waiter;
          if (!grant) throw withdrawn();
          const holds = await grantHolds(grant);
          // Nothing awaits between this check and the result going out.
          if (!holds || !granted()) throw withdrawn();
          resolve({ path: item.filename, url: item.finalUrl ?? item.url, mime: item.mime });
        } catch (error) {
          reject(error);
        } finally {
          end();
          pairings.delete(downloadId);
        }
      },
      fail: (error) => {
        end();
        reject(error);
      },
      supersede: () => waiter.fail(new Error("A newer wait for a download on this tab replaced this one")),
    };
    const startedAt = Date.now();
    setTimeout(() => {
      takeEarly(waiter, startedAt).catch(logFailure("Handing out a download that started before the wait"));
    }, Math.min(EARLY_GRACE_MS, timeoutMs / 2));
    const timer = setTimeout(() => waiter.fail(new Error("The tab started no download that completed in time. One that began while the user had the page in front may count as theirs: ask them before starting it again")), timeoutMs);
    for (const older of waiters) if (older.tabId === tabId && older.claimed === null) older.supersede();
    waiters.add(waiter);
    caller.signal.addEventListener("abort", cancelled, { once: true });
    // The user may have paused while the request was checked; pausing later ends the wait (above).
    isPaused()
      .then((paused) => paused && waiter.fail(new Error(PAUSED_ERROR)))
      .catch(logFailure("Checking whether agents are paused for a download wait"));
  });
}
