// Agent sessions: tabs an agent session opened, the one agent tab group per window that holds the tabs
// of all live sessions, and cleanup when a session ends or its server is gone. State lives in
// chrome.storage.local so it survives service worker restarts and extension reloads, while MCP servers
// keep their sessions; tab and group IDs change when the browser starts, so it starts empty then.
// While the user has paused agents no session's tabs close: a session that ends then keeps its tabs
// until the user resumes, so the user can look at what was done.

import { isKeptMark as isKept, loadAgentState as load, saveAgentState as save, userTookTab } from "./agent-state.js";
import { anyoneMayAccess } from "./access.js";
import { EXTENSION_WORK, cdp, closeTab, detach, forgetEmulation, onAgentPress, onCdpEvent, sinceAgentInput } from "./cdp.js";
import { PAUSED_ERROR, isPaused, onPausedChange } from "./pause.js";
import { AGENT_INPUT_WINDOW_MS, FRONT_INPUT_WINDOW_MS, errorMessage, ignore, logFailure } from "./shared.js";

/** @typedef {import("./agent-state.js").AgentState} AgentState */
/** @typedef {import("./shared.js").AgentTabEntry} AgentTabEntry */
/**
 * Hears of each tab a page opened: whether the agent's input in the opener led to it (`byAgent`), and whether
 * the extension opened it for the page, which leaves the browser's window where it was (`quiet`).
 * @typedef {(openerTabId: number, tabId: number, url: string, byAgent: boolean, quiet: boolean) => void} TabOpenedListener
 */

const GROUP_TITLE = chrome.runtime.getManifest().name;
const GROUP_COLOR = "grey";

// Read-modify-write operations on the state run one at a time so concurrent requests do not
// overwrite each other's changes.
/** @type {Promise<unknown>} */
let queue = Promise.resolve();
/**
 * @template T
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>}
 */
export function serialized(task) {
  const result = queue.then(task, task);
  queue = result.catch(ignore("the task's caller handles its failure; the queue only keeps the order"));
  return result;
}

chrome.runtime.onStartup.addListener(() => {
  serialized(() => chrome.storage.local.remove("agentState")).catch(logFailure("Clearing the agent state at startup"));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serialized(async () => {
    const state = await load();
    if (!state.tabs[tabId]) return;
    delete state.tabs[tabId];
    await save(state);
  }).catch(logFailure("Forgetting a closed agent tab"));
});

chrome.windows.onRemoved.addListener((windowId) => {
  lastActive.delete(windowId);
  currentActive.delete(windowId);
  serialized(async () => {
    const state = await load();
    if (!(windowId in state.windowGroups)) return;
    delete state.windowGroups[windowId];
    await save(state);
  }).catch(logFailure("Forgetting the agent tab group of a closed window"));
});

chrome.tabGroups.onRemoved.addListener((group) => {
  serialized(async () => {
    const state = await load();
    let changed = false;
    for (const [windowId, groupId] of Object.entries(state.windowGroups)) {
      if (groupId !== group.id) continue;
      delete state.windowGroups[windowId];
      changed = true;
    }
    if (changed) await save(state);
  }).catch(logFailure("Forgetting a removed agent tab group"));
});

// Tabs that pages open (target=_blank links, window.open, also with noopener) are reported by the
// browser together with the tab that opened them. A tab that a session's page opened in response to
// the agent's input belongs to that session. Other new tabs, including ones the user opens from such a
// page or moves into the agent group, belong to none.
/** @type {Set<TabOpenedListener>} */
const openedListeners = new Set();
/** @type {Map<number, number[]>} */
const agentAncestorsOf = new Map(); // tab id -> tabs whose agent actions led to it, nearest first

// A page opened a tab from an agent action when all of this holds: the page itself reported the opening
// (Page.windowOpen: a link click or window.open, unlike the browser's own context menu commands) or the
// agent's press was a click that opens a link in a new tab (with Command or Ctrl or the middle button,
// which the page does not report), and the agent pressed a button or key in that tab just before: right
// before (FRONT_INPUT_WINDOW_MS) in the tab the user is looking at (the active tab of the focused window),
// where a later click may be the user's. Other tabs opened from agent pages stay the user's.
const WINDOW_OPEN_MATCH_MS = 2_000;
/** @typedef {{ url: string, at: number, sessionId: string | null }} PageOpen */
/** @type {Map<number, PageOpen[]>} */
const pageOpens = new Map(); // tab id -> openings its page reported

// The session that caused an opening is fixed when the page reports it, from the input just before; an
// input that arrives while the browser's report is processed cannot change it.
onCdpEvent((...[tabId, method, params]) => {
  if (method !== "Page.windowOpen") return;
  const list = (pageOpens.get(tabId) ?? []).filter((open) => Date.now() - open.at < WINDOW_OPEN_MATCH_MS);
  list.push({ url: normalizedUrl(params.url), at: Date.now(), sessionId: openingSession(tabId) });
  pageOpens.set(tabId, list);
});

/** @param {string | undefined} url */
function normalizedUrl(url) {
  if (!url || url === "about:blank") return "";
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/**
 * The page's report of an opening of `url`, or null.
 * @param {number} tabId
 * @param {string} url
 * @returns {PageOpen | null}
 */
function takePageOpen(tabId, url) {
  const list = pageOpens.get(tabId) ?? [];
  const index = list.findIndex((open) => open.url === normalizedUrl(url) && Date.now() - open.at < WINDOW_OPEN_MATCH_MS);
  return index >= 0 ? list.splice(index, 1)[0] : null;
}

/** @param {TabOpenedListener} listener */
export function onTabOpened(listener) {
  openedListeners.add(listener);
}

// When each session last pressed a button or key in each tab, so that a tab opened from an agent's input
// goes to the session that caused it. One entry per session, so no number of inputs from one session
// hides another's.
/** @type {Map<number, Map<string, number>>} */
const inputSessions = new Map(); // tab id -> Map session id -> time of its latest press
// The latest click of a session that opens a link in a new tab, by tab; each accounts for one opening.
/** @type {Map<number, { sessionId: string, at: number }>} */
const newTabClicks = new Map();

/**
 * @param {number} tabId
 * @param {string | null} sessionId
 * @param {boolean} newTab
 */
function noteAgentInput(tabId, sessionId, newTab) {
  if (!sessionId) return;
  if (newTab) newTabClicks.set(tabId, { sessionId, at: Date.now() });
  let presses = inputSessions.get(tabId);
  if (!presses) inputSessions.set(tabId, (presses = new Map()));
  presses.set(sessionId, Date.now());
}
onAgentPress(noteAgentInput);

// The one session that pressed input in the tab within the input window, or null when none or several
// did: an opening that two sessions may have caused belongs to neither.
/**
 * @param {number} tabId
 * @returns {string | null}
 */
export function openingSession(tabId) {
  const recent = [...(inputSessions.get(tabId) ?? new Map())].filter(([, at]) => Date.now() - at < AGENT_INPUT_WINDOW_MS);
  return recent.length === 1 ? recent[0][0] : null;
}

/**
 * The tabs whose agent-caused openings led to this tab, nearest first; empty for a tab the user opened.
 * @param {number} tabId
 * @returns {number[]}
 */
export function agentOpenerChain(tabId) {
  return agentAncestorsOf.get(tabId) ?? [];
}

// A tab that turned into a download closes at once; its download is matched to it a moment later (see
// downloads.js), so its openers stay known for a while. Tab IDs are not reused.
const REMOVED_TAB_MEMORY_MS = 10_000;
// The session each tab opened from an agent's input was given, kept as long.
/** @type {Map<number, string>} */
const openedFor = new Map(); // tab id -> session id

/**
 * @param {number} tabId
 * @returns {string | null}
 */
export function rememberedOwner(tabId) {
  return openedFor.get(tabId) ?? null;
}

/** @type {Map<number, ReturnType<typeof setTimeout>>} */
const removedTabTimers = new Map();

/** @param {number} tabId */
function forgetRemovedTabLater(tabId) {
  clearTimeout(removedTabTimers.get(tabId));
  removedTabTimers.set(tabId, setTimeout(() => {
    removedTabTimers.delete(tabId);
    agentAncestorsOf.delete(tabId);
    openedFor.delete(tabId);
  }, REMOVED_TAB_MEMORY_MS));
}

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetRemovedTabLater(tabId);
  pageOpens.delete(tabId);
  inputSessions.delete(tabId);
  newTabClicks.delete(tabId);
  activatedAt.delete(tabId);
  activatedFrom.delete(tabId);
  openedAt.delete(tabId);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  recordOpenedTab(details).catch(logFailure("Recording a tab a page opened"));
});

/**
 * Gives a tab a page opened its owner, if the agent's input led to it, and tells the listeners.
 * @param {{ sourceTabId: number, tabId: number, url: string }} details
 */
async function recordOpenedTab({ sourceTabId, tabId, url }) {
  const clickedAt = Date.now();
  const recentInput = await openingIsAgents(sourceTabId, sinceAgentInput(sourceTabId), tabId);
  const newTabClick = newTabClicks.get(sourceTabId);
  // The page's report may arrive just after the browser's.
  let reported = takePageOpen(sourceTabId, url);
  if (!reported && recentInput) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    reported = takePageOpen(sourceTabId, url);
  }
  // Without a report the opening is the browser's answer to the agent's click for a new tab, if there was one.
  const clicked = !reported && recentInput && newTabClick && clickedAt - newTabClick.at < AGENT_INPUT_WINDOW_MS ? newTabClick : null;
  if (clicked && newTabClicks.get(sourceTabId) === clicked) newTabClicks.delete(sourceTabId);
  const byAgent = recentInput && Boolean(reported ?? clicked);
  // The session recorded with the page's report; an opening it could not attribute has no owner.
  const sessionId = (reported ?? clicked)?.sessionId ?? null;
  if (byAgent) {
    agentAncestorsOf.set(tabId, [sourceTabId, ...agentOpenerChain(sourceTabId)].slice(0, 8));
    openedAt.set(tabId, clickedAt);
  }
  // The new tab gets its owner before listeners hear of it, so the report goes to that session.
  const owned = byAgent
    ? await serialized(async () => {
        const state = await load();
        const open = await chrome.tabs.get(tabId).then(() => true, () => false);
        if (!open) openedAt.delete(tabId);
        if (!sessionId || state.tabs[tabId]) {
          if (!open) forgetRemovedTabLater(tabId);
          return null;
        }
        // The session may have ended while the opening was judged; its new tab goes the way of a tab
        // still being created then (see groupAgentTabsNow).
        if (endedSessions.has(sessionId)) {
          if (open) await closeTabsOfEndedSession(state, sessionId, [tabId]);
          else forgetRemovedTabLater(tabId);
          return null;
        }
        openedFor.set(tabId, sessionId);
        // A popup that turned into a download may already have closed before its opening was judged:
        // keep its remembered owner briefly for download attribution without saving a ghost tab entry.
        if (!open) {
          forgetRemovedTabLater(tabId);
          return null;
        }
        state.tabs[tabId] = { sessionId, mark: null };
        keepLoaded(tabId);
        await save(state);
        return { sessionId };
      })
    : null;
  for (const listener of openedListeners) listener(sourceTabId, tabId, url, byAgent, false);
  if (owned) serialized(() => keepInBackground(tabId, sourceTabId)).catch(logFailure("Keeping an agent's new tab in the background"));
}

// How long the report of a new tab waits for its page, so that an agent that turns to it at once finds the page.
const FIRST_PAGE_MS = 1_000;

/**
 * Opens a link an agent followed in a new background tab of its session, instead of the page (see
 * quiet-navigation.js), and tells the listeners.
 * @param {{ tabId: number, windowId: number, site: string }} source The tab, its window, which may close with the
 *   click, and the origin the link is on.
 * @param {string} url
 * @param {string} sessionId Whose click it was.
 * @param {(tabId: number) => void} created Told of the tab before its page comes.
 */
export async function openForPage(source, url, sessionId, created) {
  const at = Date.now();
  // A tab the browser itself opens an address in brings the site its strictest cookies (SameSite=Strict), which a
  // link of another site must not. There the new tab goes to the address by itself.
  const foreign = !isSameSite(source.site, url);
  const [tab] = await createAgentTabs(sessionId, async () => {
    const options = { url: foreign ? "about:blank" : url, active: false };
    // A popup window takes no tabs, nor does one that closed; the browser then picks the window.
    const tab = await chrome.tabs.create({ ...options, windowId: source.windowId, openerTabId: source.tabId }).catch(() => chrome.tabs.create(options));
    if (tab.id === undefined) return [];
    agentAncestorsOf.set(tab.id, [source.tabId, ...agentOpenerChain(source.tabId)].slice(0, 8));
    openedAt.set(tab.id, at);
    openedFor.set(tab.id, sessionId);
    created(tab.id);
    return [tab];
  });
  if (tab?.id === undefined) return;
  if (foreign) await leaveBlankPage(tab.id, url);
  for (const listener of openedListeners) listener(source.tabId, tab.id, url, true, true);
}

/**
 * Whether two addresses are surely of one site: the same origin, or a host and one below it. Two hosts below the
 * same one may belong to different owners, which only a list of public suffixes would tell.
 * @param {string} origin
 * @param {string} url
 */
function isSameSite(origin, url) {
  const [from, to] = [new URL(origin), new URL(url)];
  const below = (/** @type {string} */ host, /** @type {string} */ parent) => parent.includes(".") && host.endsWith(`.${parent}`);
  return from.origin === to.origin || (from.protocol === to.protocol && (from.hostname === to.hostname || below(from.hostname, to.hostname) || below(to.hostname, from.hostname)));
}

// Blank tabs on their way to an address that may turn out to be a file: the browser closes a tab of its own then.
/** @type {Map<number, () => void>} */
const leavingBlank = new Map(); // tab id -> ends the wait for its page
onCdpEvent((...[tabId, method]) => {
  if (method !== "Page.downloadWillBegin" || !leavingBlank.has(tabId)) return;
  leavingBlank.get(tabId)?.();
  leavingBlank.delete(tabId);
  setTimeout(() => closeTab(tabId, { check: () => requireBlank(tabId) }).catch(ignore("it closed already, or the user has a use for it")), 500);
});

/** @param {number} tabId */
async function requireBlank(tabId) {
  const { url } = await chrome.tabs.get(tabId);
  if (url && url !== "about:blank") throw new Error("The tab shows a page");
}

/** @param {number} tabId @param {string} url */
async function leaveBlankPage(tabId, url) {
  let arrive = () => {};
  /** @type {Promise<void>} */
  const arrived = new Promise((resolve) => (arrive = resolve));
  /** @param {{ tabId: number, frameId: number, url: string }} details */
  const onCommitted = (details) => {
    if (details.tabId !== tabId || details.frameId !== 0 || details.url === "about:blank") return;
    leavingBlank.delete(tabId);
    chrome.webNavigation.onCommitted.removeListener(onCommitted);
    arrive();
  };
  chrome.webNavigation.onCommitted.addListener(onCommitted);
  leavingBlank.set(tabId, arrive);
  setTimeout(() => {
    leavingBlank.delete(tabId);
    chrome.webNavigation.onCommitted.removeListener(onCommitted);
  }, 60_000);
  await cdp(tabId, "Page.enable", {}, undefined, undefined, EXTENSION_WORK);
  await cdp(tabId, "Runtime.evaluate", { expression: `location.replace(${JSON.stringify(url)})` }, undefined, undefined, EXTENSION_WORK);
  await Promise.race([arrived, new Promise((resolve) => setTimeout(resolve, FIRST_PAGE_MS))]);
}

/**
 * Whether what happens now in a tab the user may be looking at is the agent's doing: its input there, or in a
 * tab that led to it, came right before, and the user has not turned to the tab since. Turning to a tab does
 * not count when that input opened it: a page brings its new tab to the front by itself.
 * @param {number} tabId
 */
export function agentActedRightBefore(tabId) {
  const now = Date.now();
  return [tabId, ...agentOpenerChain(tabId)].some((source) => {
    const inputAt = now - sinceAgentInput(source);
    return now - inputAt < FRONT_INPUT_WINDOW_MS && (inputAt > (activatedAt.get(tabId) ?? 0) || (source !== tabId && inputAt < (openedAt.get(tabId) ?? 0)));
  });
}

/**
 * Whether a tab that a page opens now is the agent's doing: some seconds after its input, or the script it ran
 * with a user gesture, unless the user may have clicked in the page themselves meanwhile.
 * @param {number} tabId
 * @param {number} sinceMs How long ago the agent's input or script was.
 * @param {number} [openedTabId] The new tab, if there is one yet.
 */
export async function openingIsAgents(tabId, sinceMs, openedTabId) {
  return sinceMs < AGENT_INPUT_WINDOW_MS && (agentActedRightBefore(tabId) || !(await tabInFront(tabId, openedTabId)));
}

const KEEP_BACKGROUND_CHECKS = 7;

// A popup window or foreground tab opened by an agent page would cover the user's work: it becomes a
// background tab in the session's group, next to the opener, and the tab the user had active stays so.
/**
 * @param {number} tabId
 * @param {number} sourceTabId
 */
async function keepInBackground(tabId, sourceTabId) {
  const state = await load();
  const [tab, source] = await Promise.all([chrome.tabs.get(tabId), chrome.tabs.get(sourceTabId)]).catch(() => []);
  if (!tab || !source) return;
  if (tab.windowId !== source.windowId) await chrome.tabs.move(tabId, { windowId: source.windowId, index: -1 }).catch(ignore("a tab left in another window still works for the agent"));
  // The browser may activate the new tab before or after it is reported; for a moment, any activation of
  // it is undone in favor of the tab the user had. First before the grouping: collapsing the group of the
  // active tab makes the browser activate a neighbor.
  const windowId = source.windowId;
  const previous = currentActive.get(windowId) === tabId ? lastActive.get(windowId) : currentActive.get(windowId);
  const giveBack = async () => {
    if (previous === undefined || previous === tabId) return true;
    if (!(await chrome.tabs.get(tabId).catch(() => null))?.active) return false;
    await chrome.tabs.update(previous, { active: true }).catch(ignore("the tab the user had may have closed"));
    return true;
  };
  let done = await giveBack();
  await putInGroups([tabId], state).catch(ignore("ownership does not depend on the group; the tab may also have closed"));
  for (let i = 1; i < KEEP_BACKGROUND_CHECKS && !done; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    done = await giveBack();
  }
}

// The active tab of each window before the latest switch, so that a tab activated by a page can be undone.
/** @type {Map<number, number>} */
const lastActive = new Map(); // window id -> tab id
/** @type {Map<number, number>} */
const currentActive = new Map();
/** @type {Map<number, number>} */
const activatedFrom = new Map(); // tab id -> the tab that was active when it first became the active one
/** @type {Map<number, number>} */
const activatedAt = new Map(); // tab id -> when it last became the active one of its window
/** @type {Map<number, number>} */
const openedAt = new Map(); // tab id -> when an agent's action opened it
// The service worker may start long after the last switch; begin with the tabs active now.
chrome.tabs
  .query({ active: true })
  .then((tabs) => {
    for (const tab of tabs) if (tab.id !== undefined && !currentActive.has(tab.windowId)) currentActive.set(tab.windowId, tab.id);
  })
  .catch(logFailure("Reading the active tabs"));
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const current = currentActive.get(windowId);
  if (current !== undefined) lastActive.set(windowId, current);
  if (current !== undefined && !activatedFrom.has(tabId)) activatedFrom.set(tabId, current);
  currentActive.set(windowId, tabId);
  activatedAt.set(tabId, Date.now());
});

// The window that has the focus and the one that had it before; WINDOW_ID_NONE while another app has it.
// The browser may report none for a moment as the focus passes between its windows.
const FOCUS_GAP_MS = 500;
/** @type {{ windowId: number, at: number }} */
let focused = { windowId: chrome.windows.WINDOW_ID_NONE, at: 0 };
/** @type {number} */
let focusedBefore = chrome.windows.WINDOW_ID_NONE;
chrome.windows
  .getLastFocused()
  .then((window) => {
    if (!focused.at && window.focused && window.id !== undefined) focused = { windowId: window.id, at: Date.now() };
  })
  .catch(ignore("without a window none has the focus"));
const focusPassing = () => focused.windowId === chrome.windows.WINDOW_ID_NONE && Date.now() - focused.at < FOCUS_GAP_MS;
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === focused.windowId) return;
  if (!focusPassing()) focusedBefore = focused.windowId;
  focused = { windowId, at: Date.now() };
});

/**
 * Whether the user is looking at the tab: it is the active one of the focused window. With `openedTabId`,
 * a tab that was just opened from it, whether that was so right before the new tab or its window took over.
 * @param {number} tabId
 * @param {number} [openedTabId]
 * @returns {Promise<boolean>}
 */
export async function tabInFront(tabId, openedTabId) {
  const [tab, opened] = await Promise.all([tabId, openedTabId].map((id) => (id === undefined ? null : chrome.tabs.get(id).catch(() => null))));
  if (!tab) return false;
  const { windowId } = tab;
  // The user may already be at a third tab, and the event of the switch to the new one may still be on its way.
  if (!tab.active && (openedTabId === undefined || (activatedFrom.get(openedTabId) ?? currentActive.get(windowId)) !== tabId)) return false;
  if ((await chrome.windows.get(windowId).catch(() => null))?.focused) return true;
  if (!opened || opened.windowId === windowId) return false;
  return (focused.windowId === opened.windowId || focusPassing() ? focusedBefore : focused.windowId) === windowId;
}

// Agent tabs are always in the background, which is where the browser discards tabs first to free
// memory; a discarded tab loses its page and what the agent typed into it.
/** @param {number} tabId */
function keepLoaded(tabId) {
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(ignore("a tab that closed needs no protection from discarding"));
}

// Records the group the tabs were put in, so that one the user moves out of it is told apart (userTookTab).
/** @param {AgentState} state @param {number[]} tabIds @param {number} groupId */
async function placed(state, tabIds, groupId) {
  for (const tabId of tabIds) if (state.tabs[tabId]) state.tabs[tabId].groupId = groupId;
  await save(state);
}

/**
 * Those of the tabs that are in the group they were last put in. One the user moved stays the user's
 * whatever the agent then does with it (see noteRearranged).
 * @param {number[]} tabIds
 * @returns {Promise<Set<number>>}
 */
export async function tabsNotMoved(tabIds) {
  if (!tabIds.length) return new Set();
  const { tabs } = await load();
  const unmoved = await Promise.all(tabIds.map(async (tabId) => tabs[tabId]?.groupId === undefined || (await chrome.tabs.get(tabId).catch(() => null))?.groupId === tabs[tabId].groupId));
  return new Set(tabIds.filter((_, index) => unmoved[index]));
}

/**
 * Records where an agent's own rearranging left the tabs it owns, which is no move by the user.
 * @param {number[]} tabIds
 */
export function noteRearranged(tabIds) {
  return serialized(async () => {
    const state = await load();
    let changed = false;
    for (const tabId of tabIds) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && state.tabs[tabId] && state.tabs[tabId].groupId !== tab.groupId) {
        state.tabs[tabId].groupId = tab.groupId;
        changed = true;
      }
    }
    if (changed) await save(state);
  });
}

// The window's agent group, if it still exists there.
/**
 * @param {number} windowId
 * @param {AgentState} state
 * @returns {Promise<number | undefined>}
 */
async function agentGroup(windowId, state) {
  const groupId = state.windowGroups[windowId];
  if (groupId === undefined) return undefined;
  const group = await chrome.tabGroups.get(groupId).catch(() => null);
  return group?.windowId === windowId ? groupId : undefined;
}

// Sessions that ended, oldest first, with the cause of each end ("explicit" when the session ended
// itself, "absent" when it ended for its absence from the live report), and the tabs being created for
// each session: a session may end while one of its tabs is still being created, and that tab then closes
// instead of outliving it. An ended session is forgotten once more than MAX_ENDED_SESSIONS ended after it
// and none of its tabs is being created. A session ended for its absence that is reported live again is
// forgotten at once, so it may open tabs again.
const MAX_ENDED_SESSIONS = 200;
/** @typedef {"explicit" | "absent"} EndCause */
/** @type {Map<string | null, EndCause>} */
const endedSessions = new Map(); // session id -> cause
/** @type {Map<string | null, number>} */
const creating = new Map(); // session id -> number of tabs being created

/**
 * @param {string | null} sessionId
 * @param {EndCause} cause
 */
function rememberEnded(sessionId, cause) {
  endedSessions.delete(sessionId);
  endedSessions.set(sessionId, cause);
  for (const id of endedSessions.keys()) {
    if (endedSessions.size <= MAX_ENDED_SESSIONS) break;
    if (!creating.has(id)) endedSessions.delete(id);
  }
}

// Opens tabs for the session with `create()` (which resolves with the new tabs) and records them as the
// session's, in the agent group of their window. Tabs whose session ended meanwhile are closed, and the
// call fails.
/**
 * @param {string | null} sessionId
 * @param {() => Promise<chrome.tabs.Tab[]>} create
 * @returns {Promise<chrome.tabs.Tab[]>}
 */
export async function createAgentTabs(sessionId, create) {
  creating.set(sessionId, (creating.get(sessionId) ?? 0) + 1);
  try {
    const tabs = await create();
    await serialized(() => groupAgentTabsNow(tabs.flatMap((tab) => (tab.id === undefined ? [] : [tab.id])), sessionId));
    return tabs;
  } finally {
    const count = (creating.get(sessionId) ?? 1) - 1;
    if (count) creating.set(sessionId, count);
    else creating.delete(sessionId);
  }
}

// Closes tabs of a session that ended while they were being created (see groupAgentTabsNow). A tab that
// stays open, because the user paused agents or the close failed, is recorded as the session's, so that
// it closes when the user resumes or the session ends again (also for its absence). Resolves with
// { open, paused, error }: the tabs that stayed open, whether agents are paused, and the first failure.
/**
 * @param {AgentState} state
 * @param {string | null} sessionId
 * @param {number[]} tabIds
 * @returns {Promise<{ open: number[], paused: boolean, error: unknown }>}
 */
async function closeTabsOfEndedSession(state, sessionId, tabIds) {
  // Recorded as closing until the close is done, as in endSessionNow.
  for (const tabId of tabIds) state.closing[tabId] = { sessionId, mark: null };
  await save(state);
  const { open, error, refusedForPause } = await closeTabs(tabIds);
  for (const tabId of tabIds) delete state.closing[tabId];
  if (!open.length) {
    await save(state);
    return { open, paused: false, error: null };
  }
  const paused = refusedForPause || (await isPaused());
  for (const tabId of open) state.tabs[tabId] = { sessionId, mark: null };
  // A session forgotten as ended meanwhile (reported live again) is noted as an explicit end.
  if (paused) notePausedEnd(state, sessionId, endedSessions.get(sessionId) ?? "explicit");
  await save(state);
  return { open, paused, error };
}

// Closes the tabs, each on its own with closeTab and asking `check` right before it goes (see closeTab),
// so that a tab that is already gone or does not close leaves the others to close. Resolves with what was
// observed: { closed, open, error, refusedForPause }, the tabs that closed, those still open afterwards,
// the error of the first of those, and whether a pause kept one open. A pause the user ended before the
// close reported it still counts: the end then waits for the resume, whose turn comes after this one.
// A tab that was gone already is in neither list.
/**
 * @param {number[]} tabIds
 * @param {(tabId: number, removing: boolean) => Promise<void>} [check]
 * @returns {Promise<{ closed: number[], open: number[], error: unknown, refusedForPause: boolean }>}
 */
async function closeTabs(tabIds, check) {
  const errors = await Promise.all(tabIds.map((tabId) => closeTab(tabId, { check: check && ((removing) => check(tabId, removing)) }).then(() => null, (/** @type {unknown} */ error) => error)));
  /** @type {number[]} */
  const closed = [];
  /** @type {number[]} */
  const open = [];
  /** @type {unknown} */
  let error = null;
  let refusedForPause = false;
  for (const [index, tabId] of tabIds.entries()) {
    const tabError = errors[index];
    if (!tabError) closed.push(tabId);
    else if (await chrome.tabs.get(tabId).then(() => true, () => false)) {
      open.push(tabId);
      error ??= tabError;
      if (tabError instanceof Error && tabError.message === PAUSED_ERROR) refusedForPause = true;
    }
  }
  return { closed, open, error, refusedForPause };
}

/**
 * @param {number[]} tabIds
 * @param {string | null} sessionId
 * @returns {Promise<void>}
 */
async function groupAgentTabsNow(tabIds, sessionId) {
  if (!tabIds.length) return;
  const state = await load();
  if (endedSessions.has(sessionId)) {
    const { open, paused, error } = await closeTabsOfEndedSession(state, sessionId, tabIds.filter((tabId) => !isKept(state.tabs[tabId]?.mark)));
    const ended = tabIds.length === 1 ? "The agent session ended while its tab was being created" : "The agent session ended while its tabs were being created";
    if (paused) throw new Error(`${ended}; ${open.length === 1 ? "tab" : "tabs"} ${open.join(", ")} ${open.length === 1 ? "closes" : "close"} when the user resumes agents`);
    if (open.length) throw new Error(`${ended}; ${open.length === 1 ? "tab" : "tabs"} ${open.join(", ")} stayed open (${errorMessage(error)})`);
    throw new Error(`${ended}; ${tabIds.length === 1 ? "the tab was" : "the tabs were"} closed`);
  }
  // Ownership is recorded even if grouping fails, so that the session's end still closes the tabs.
  for (const tabId of tabIds) {
    state.tabs[tabId] = { sessionId, mark: null };
    keepLoaded(tabId);
  }
  await save(state);
  // The group only tidies the tab strip. The browser refuses to change the strip while the user drags a
  // tab, for example, and the tab works without the group, so that fails no call and is tried again later.
  await putInGroups(tabIds, state).catch((error) => {
    console.warn(`Grouping agent tabs failed: ${errorMessage(error)}`);
    setTimeout(() => {
      serialized(async () => {
        const current = await load();
        const tabs = await Promise.all(tabIds.map((tabId) => chrome.tabs.get(tabId).catch(() => null)));
        // A tab the user pinned or grouped meanwhile stays where they put it.
        const loose = tabs.flatMap((tab) => (tab?.id !== undefined && !tab.pinned && tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE ? [tab.id] : []));
        await putInGroups(loose.filter((tabId) => current.tabs[tabId]?.sessionId && current.tabs[tabId].groupId === undefined), current);
      }).catch(logFailure("Grouping agent tabs again"));
    }, REGROUP_DELAY_MS);
  });
}

const REGROUP_DELAY_MS = 3_000;

/** @param {number[]} tabIds @param {AgentState} state */
async function putInGroups(tabIds, state) {
  /** @type {Map<number, [number, ...number[]]>} */
  const byWindow = new Map();
  for (const tab of await Promise.all(tabIds.map((tabId) => chrome.tabs.get(tabId).catch(() => null)))) {
    if (tab?.id === undefined) continue;
    const ids = byWindow.get(tab.windowId);
    if (ids) ids.push(tab.id);
    else byWindow.set(tab.windowId, [tab.id]);
  }
  for (const [windowId, ids] of byWindow) {
    // Only a normal window has a tab strip with groups; the tab of a popup window is the session's all the same.
    if ((await chrome.windows.get(windowId).catch(() => null))?.type !== "normal") continue;
    const groupId = await agentGroup(windowId, state);
    if (groupId !== undefined) {
      await chrome.tabs.group({ tabIds: ids, groupId });
      await placed(state, ids, groupId);
    } else {
      const created = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
      state.windowGroups[windowId] = created;
      await placed(state, ids, created);
      // Collapsed, so that the tabs of several agent sessions take one chip in the user's tab strip.
      await chrome.tabGroups.update(created, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: true });
    }
  }
}

/** @returns {Promise<Record<string, AgentTabEntry>>} */
export async function agentTabs() {
  await restoredTabs;
  return (await load()).tabs;
}


// Closes the session's unmarked tabs (those it opened and those its pages opened) and forgets the
// session. Its marked tabs and those the user took (userTookTab) leave the agent group: they are the user's now. When no live session has a
// tab in a window's group anymore, the remaining tabs (ones the user moved there or opened from an agent
// page) leave it too, so the group goes away. While agents are paused, a session that owns tabs is only
// noted as ended (pausedEnds), and all this happens when the user resumes.
/**
 * @param {string | null} sessionId
 * @returns {Promise<{ closed: number }>}
 */
export function endSession(sessionId) {
  return serialized(() => endSessionNow(sessionId, "explicit"));
}

// Ends the session for `cause`, as in endSession (see endedSessions for the causes). `superseded` tells
// whether the reason to end it stopped holding (a newer live report for an end for its absence); it is
// asked after every await up to each tab's removal, and then the session keeps the tabs that are still
// open, as it does when the user pauses meanwhile. Resolves with { closed }, the number of tabs that
// closed; rejects when tabs failed to close, which stay the session's so that its next end closes them.
/**
 * @param {string | null} sessionId
 * @param {EndCause} cause
 * @param {() => boolean} [superseded]
 * @returns {Promise<{ closed: number }>}
 */
async function endSessionNow(sessionId, cause, superseded = () => false) {
  rememberEnded(sessionId, cause);
  const forget = () => endedSessions.delete(sessionId);
  const state = await load();
  // A tab the user took is kept like a marked one.
  /** @type {Set<number>} */
  const taken = new Set();
  /** @param {number} tabId @param {AgentTabEntry} entry */
  const checkTaken = async (tabId, entry) => {
    if (await userTookTab(tabId, entry, state)) taken.add(tabId);
    return taken.has(tabId);
  };
  await Promise.all(Object.entries(state.tabs).filter(([, entry]) => entry.sessionId === sessionId && !isKept(entry.mark)).map(([tabId, entry]) => checkTaken(Number(tabId), entry)));
  if (await isPaused()) return keepUntilResume(state, sessionId, cause);
  if (superseded()) {
    forget();
    return { closed: 0 };
  }
  const { pausedEnds, absentEnds } = state;
  state.pausedEnds = pausedEnds.filter((id) => id !== sessionId);
  state.absentEnds = absentEnds.filter((id) => id !== sessionId);
  /** @type {number[]} */
  const toClose = [];
  /** @type {number[]} */
  const kept = [];
  /** @type {Record<string, AgentTabEntry>} */
  const ended = {};
  for (const [tabId, entry] of Object.entries(state.tabs)) {
    if (entry.sessionId !== sessionId) continue;
    if (isKept(entry.mark) || taken.has(Number(tabId))) kept.push(Number(tabId));
    else toClose.push(Number(tabId));
    ended[tabId] = entry;
    state.closing[tabId] = entry;
    delete state.tabs[tabId];
  }
  // The session gets back its tabs except those that closed, and none of them is closing anymore.
  /** @param {number[]} closed */
  const restore = (closed) => {
    for (const [tabId, entry] of Object.entries(ended)) {
      delete state.closing[tabId];
      if (!closed.includes(Number(tabId))) state.tabs[tabId] = entry;
    }
  };
  // Undoes the end for a newer report: the session's tabs and ends as they were, and it may open tabs again.
  /** @param {number[]} closed */
  const undo = async (closed) => {
    restore(closed);
    state.pausedEnds = pausedEnds;
    state.absentEnds = absentEnds;
    await save(state);
    forget();
    return { closed: closed.length };
  };
  await save(state);
  if (superseded()) return undo([]);
  const { closed, open: left, error, refusedForPause } = await closeTabs(toClose, async (tabId, removing) => {
    if (superseded()) throw new Error("The session was reported live again");
    // The user may turn to the tab while its close is prepared. Once it is being removed, it is the browser
    // that brings a tab to the front, to ask whether to leave the page.
    if (!removing && await checkTaken(tabId, ended[tabId])) throw new Error("The user took this tab");
  });
  const open = left.filter((tabId) => !taken.has(tabId));
  kept.push(...left.filter((tabId) => taken.has(tabId)));
  if (superseded()) return undo(closed);
  if (open.length && (refusedForPause || (await isPaused()))) {
    restore(closed);
    await keepUntilResume(state, sessionId, cause);
    return { closed: closed.length };
  }
  if (superseded()) return undo(closed);
  forgetEmulation(sessionId).catch(logFailure("Taking back an ended session's emulation settings"));
  // The end is done: the tabs that stayed open stay the session's, the kept ones are no one's.
  for (const tabId of Object.keys(ended)) delete state.closing[tabId];
  for (const tabId of open) state.tabs[tabId] = ended[tabId];
  await save(state);
  // A kept tab is the user's again, so the browser may discard it like any other (see keepLoaded).
  // It leaves only the group Bruse made; one the user or the agent put it in stays as it is.
  // The browser reports the group as gone when the user moves it to another window, where its title tells it.
  const inBruseGroup = async (/** @type {number} */ tabId) => {
    const { groupId } = await chrome.tabs.get(tabId);
    return Object.values(state.windowGroups).includes(groupId) || (await chrome.tabGroups.get(groupId)).title === GROUP_TITLE;
  };
  await Promise.all(kept.map((tabId) => inBruseGroup(tabId).then((grouped) => (grouped ? chrome.tabs.ungroup(tabId) : undefined)).catch(ignore("a kept tab that closed or left the group needs no ungrouping"))));
  for (const tabId of kept) chrome.tabs.update(tabId, { autoDiscardable: true }).catch(ignore("a kept tab that closed needs no change"));
  // A kept tab has no owner now: unless the user shares it, no session may use it, so the debugger
  // leaves it, also while a dialog holds it.
  for (const tabId of kept) if (!(await anyoneMayAccess(tabId))) await detach(tabId);
  const live = new Set(Object.entries(state.tabs).filter(([, entry]) => entry.sessionId).map(([tabId]) => Number(tabId)));
  for (const windowId of Object.keys(state.windowGroups)) {
    const groupId = await agentGroup(Number(windowId), state);
    if (groupId === undefined) continue;
    const members = (await chrome.tabs.query({ groupId })).flatMap((tab) => (tab.id === undefined ? [] : [tab.id]));
    if (members.some((id) => live.has(id))) continue;
    await Promise.all(members.map((id) => chrome.tabs.ungroup(id).catch(ignore("a stray that closed or left the group needs no ungrouping"))));
  }
  if (open.length) {
    throw new Error(
      `Closed ${closed.length} of the session's ${toClose.length} tabs; ${open.length === 1 ? "tab" : "tabs"} ${open.join(", ")} stayed open (${errorMessage(error)}) and ${open.length === 1 ? "stays" : "stay"} the session's, so ending it again closes ${open.length === 1 ? "it" : "them"}`,
    );
  }
  return { closed: closed.length };
}

// Ends the session while agents are paused: a session that owns tabs is only noted as ended, so they stay
// open until the user resumes.
/**
 * @param {AgentState} state
 * @param {string | null} sessionId
 * @param {EndCause} cause
 * @returns {Promise<{ closed: number }>}
 */
async function keepUntilResume(state, sessionId, cause) {
  if (Object.values(state.tabs).some((entry) => entry.sessionId === sessionId)) {
    notePausedEnd(state, sessionId, cause);
    await save(state);
  }
  return { closed: 0 };
}

// Notes in `state` that the session ended for `cause` while agents are paused. An end for the session's
// absence (absentEnds) is undone if the session is reported live again before the user resumes; its own
// end is not.
/**
 * @param {AgentState} state
 * @param {string | null} sessionId
 * @param {EndCause} cause
 */
function notePausedEnd(state, sessionId, cause) {
  if (!state.pausedEnds.includes(sessionId)) state.pausedEnds.push(sessionId);
  const others = state.absentEnds.filter((id) => id !== sessionId);
  state.absentEnds = cause === "absent" ? [...others, sessionId] : others;
}

// Sessions the connected hub reports as live (its own and its clients'), or null while no authenticated
// hub reports. A session that owns tabs and stays absent from the reports for ABSENT_SESSION_GRACE_MS
// ended without saying so, for example because its server was killed while it was the hub: it ends as
// in endSession, so its marked tabs stay. The grace period leaves the other servers time to elect a new
// hub and reconnect. Without a hub, or when the hub changes, nothing is closed and the period starts over.
// While agents are paused no session ends this way; one still absent when the user resumes ends then, and
// one that reconnected meanwhile keeps its tabs.
const ABSENT_SESSION_GRACE_MS = 45_000;
// Each report is a new `live` object, so a sweep that holds an older one knows that a newer report came.
/** @typedef {{ ids: Set<string>, absentSince: Map<string, number> }} LiveReport absentSince: session id -> time first found absent */
/** @type {LiveReport | null} */
let live = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let absenceTimer;
// An end for absence that left tabs open is tried again later, a few times, each time after twice the
// wait before; the session keeps those tabs meanwhile. Its next explicit end or the user's resume also
// tries again.
const MAX_ABSENT_END_ATTEMPTS = 4;
/** @type {Map<string, { attempts: number, retryAt: number }>} */
const failedAbsentEnds = new Map(); // session id -> { attempts, retryAt }

/** @param {string[] | null} sessionIds */
export function setLiveSessions(sessionIds) {
  clearTimeout(absenceTimer);
  if (!sessionIds) {
    live = null;
    return;
  }
  live = { ids: new Set(sessionIds), absentSince: live?.absentSince ?? new Map() };
  // A session that reconnected after it was ended for its absence may open tabs again.
  for (const id of live.ids) {
    if (endedSessions.get(id) === "absent") endedSessions.delete(id);
  }
  serialized(endAbsentSessions).catch(logFailure("Ending absent sessions"));
}

async function endAbsentSessions() {
  const current = live;
  if (!current) return;
  const state = await load();
  // A session ended for its absence while paused that is live again keeps its tabs after the resume.
  const returned = state.absentEnds.filter((id) => id !== null && current.ids.has(id));
  if (returned.length) {
    state.pausedEnds = state.pausedEnds.filter((id) => !returned.includes(id));
    state.absentEnds = state.absentEnds.filter((id) => !returned.includes(id));
    await save(state);
  }
  const owners = new Set(Object.values(state.tabs).flatMap((entry) => (entry.sessionId ? [entry.sessionId] : [])));
  const now = Date.now();
  const paused = await isPaused();
  for (const id of current.absentSince.keys()) if (!owners.has(id) || current.ids.has(id)) current.absentSince.delete(id);
  for (const id of failedAbsentEnds.keys()) if (!owners.has(id) || current.ids.has(id)) failedAbsentEnds.delete(id);
  // When the session's end is due: after the grace period, or after the wait of a failed attempt; never
  // once the attempts are used up.
  /**
   * @param {string} id
   * @param {number} since when the session was first found absent
   */
  const dueAt = (id, since) => {
    const failed = failedAbsentEnds.get(id);
    if (!failed) return since + ABSENT_SESSION_GRACE_MS;
    return failed.attempts >= MAX_ABSENT_END_ATTEMPTS ? Infinity : failed.retryAt;
  };
  for (const id of owners) {
    if (current.ids.has(id)) continue;
    let since = current.absentSince.get(id);
    if (since === undefined) current.absentSince.set(id, (since = now));
    if (paused || now < dueAt(id, since)) continue;
    // A newer report (the session may be back) or a lost hub arrived while this sweep read storage or
    // ended another session; the sweep that report queued decides from here.
    if (live !== current) return;
    try {
      await endSessionNow(id, "absent", () => live !== current);
      failedAbsentEnds.delete(id);
    } catch (error) {
      // The session keeps the tabs that stayed open (see endSessionNow); a later sweep tries again.
      const attempts = (failedAbsentEnds.get(id)?.attempts ?? 0) + 1;
      failedAbsentEnds.set(id, { attempts, retryAt: Date.now() + ABSENT_SESSION_GRACE_MS * 2 ** (attempts - 1) });
      console.warn(`Ending absent agent session ${id} left tabs open (attempt ${attempts} of ${MAX_ABSENT_END_ATTEMPTS}): ${errorMessage(error)}`);
    }
    if (live !== current) return;
    if (!failedAbsentEnds.has(id)) current.absentSince.delete(id);
  }
  const due = Math.min(...[...current.absentSince].map(([id, since]) => dueAt(id, since))) - Date.now();
  if (paused || live !== current || !Number.isFinite(due)) return;
  clearTimeout(absenceTimer);
  absenceTimer = setTimeout(() => {
    serialized(endAbsentSessions).catch(logFailure("Ending absent sessions"));
  }, Math.max(due, 0) + 50);
}

// Sessions that ended while agents were paused end fully once the user resumes; checked also when the
// service worker starts, in case the user resumed while it was not running.
async function endPausedEnds() {
  if (await isPaused()) return;
  const state = await load();
  for (const id of state.pausedEnds) {
    const absent = state.absentEnds.includes(id);
    // An end for absence no longer holds once the session is reported live (setLiveSessions forgets it
    // as ended when a report names it).
    const superseded = absent ? () => endedSessions.get(id) !== "absent" || (id !== null && Boolean(live?.ids.has(id))) : undefined;
    try {
      await endSessionNow(id, absent ? "absent" : "explicit", superseded);
    } catch (error) {
      // The session keeps the tabs that stayed open: its next end, or the sweep for its absence, tries again.
      console.warn(`Ending agent session ${id} after the resume left tabs open: ${errorMessage(error)}`);
    }
  }
}
// A reload can interrupt a session end or the cleanup of a closed tab. Give
// unfinished entries back to their sessions, keeping only tabs Chrome still has.
// A failed query leaves the stored state intact for the next worker.
async function reconcileTabs() {
  const state = await load();
  let changed = Object.keys(state.closing).length > 0;
  state.tabs = { ...state.closing, ...state.tabs };
  state.closing = {};
  const ids = Object.keys(state.tabs).map(Number);
  if (!ids.length) return;
  const open = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
  for (const id of ids) {
    if (open.has(id)) continue;
    delete state.tabs[id];
    changed = true;
  }
  if (changed) await save(state);
}
const restoredTabs = serialized(reconcileTabs).catch(logFailure("Restoring agent tabs"));

onPausedChange((/** @type {boolean} */ paused) => {
  if (paused) return;
  serialized(endPausedEnds).catch(logFailure("Ending sessions that ended while agents were paused"));
  serialized(endAbsentSessions).catch(logFailure("Ending absent sessions"));
});
serialized(endPausedEnds).catch(logFailure("Ending sessions that ended while agents were paused"));
