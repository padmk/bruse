// Agent sessions: tabs an agent session opened, the one agent tab group per window that holds the tabs
// of all live sessions, and cleanup when a session ends or its server is gone. State lives in
// chrome.storage.local so it survives service worker restarts and extension reloads, while MCP servers
// keep their sessions; tab and group IDs change when the browser starts, so it starts empty then.
// While the user has paused agents no session's tabs close: a session that ends then keeps its tabs
// until the user resumes, so the user can look at what was done.

import { loadAgentState as load, saveAgentState as save } from "./agent-state.js";
import { anyoneMayAccess } from "./access.js";
import { closeTab, detach, onAgentPress, onCdpEvent, sinceAgentInput } from "./cdp.js";
import { PAUSED_ERROR, isPaused, onPausedChange } from "./pause.js";
import { AGENT_INPUT_WINDOW_MS, ignore, logFailure } from "./shared.js";

/** @typedef {import("./agent-state.js").AgentState} AgentState */
/** @typedef {import("./shared.js").AgentTabEntry} AgentTabEntry */
/**
 * Hears of each tab a page opened: whether the agent's input in the opener led to it (`byAgent`).
 * @typedef {(openerTabId: number, tabId: number, url: string, byAgent: boolean) => void} TabOpenedListener
 */

const GROUP_TITLE = chrome.runtime.getManifest().name;
const GROUP_COLOR = "grey";
// Marked tabs survive session cleanup: deliverables are results for the user, handoffs wait for later work.
const KEPT_MARKS = new Set(["deliverable", "handoff"]);

/** @param {string | null | undefined} mark */
function isKept(mark) {
  return mark != null && KEPT_MARKS.has(mark);
}

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The list as a non-empty tuple, or null when it is empty, for the tab APIs that take one.
 * @template T
 * @param {T[]} list
 * @returns {[T, ...T[]] | null}
 */
function nonEmpty(list) {
  return list.length ? [list[0], ...list.slice(1)] : null;
}

// Read-modify-write operations on the state run one at a time so concurrent requests do not
// overwrite each other's changes.
/** @type {Promise<unknown>} */
let queue = Promise.resolve();
/**
 * @template T
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>}
 */
function serialized(task) {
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

// Tabs that pages open (target=_blank links, window.open, also with noopener) are reported by the
// browser together with the tab that opened them. A tab that a session's page opened in response to
// the agent's input belongs to that session. Other new tabs, including ones the user opens from such a
// page or moves into the agent group, belong to none.
/** @type {Set<TabOpenedListener>} */
const openedListeners = new Set();
/** @type {Map<number, number[]>} */
const agentAncestorsOf = new Map(); // tab id -> tabs whose agent actions led to it, nearest first

// A page opened a tab from an agent action when both hold: the page itself reported the opening
// (Page.windowOpen: a link click or window.open, unlike the browser's own context menu commands) and
// the agent pressed a button or key in that tab just before, and that tab is not the one the user is
// looking at (the active tab of the focused window, where a click may be the user's). Other tabs
// opened from agent pages stay the user's.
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

/**
 * @param {number} tabId
 * @param {string | null} sessionId
 */
function noteAgentInput(tabId, sessionId) {
  if (!sessionId) return;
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
// The session each tab opened from an agent's input was given, kept for a while after the tab closes:
// a popup that turns into a download closes before its download is matched (see downloads.js).
/** @type {Map<number, string>} */
const openedFor = new Map(); // tab id -> session id

/**
 * @param {number} tabId
 * @returns {string | null}
 */
export function rememberedOwner(tabId) {
  return openedFor.get(tabId) ?? null;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  setTimeout(() => agentAncestorsOf.delete(tabId), REMOVED_TAB_MEMORY_MS);
  setTimeout(() => openedFor.delete(tabId), REMOVED_TAB_MEMORY_MS);
  pageOpens.delete(tabId);
  inputSessions.delete(tabId);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  recordOpenedTab(details).catch(logFailure("Recording a tab a page opened"));
});

/**
 * Gives a tab a page opened its owner, if the agent's input led to it, and tells the listeners.
 * @param {{ sourceTabId: number, tabId: number, url: string }} details
 */
async function recordOpenedTab({ sourceTabId, tabId, url }) {
  const source = await chrome.tabs.get(sourceTabId).catch(() => null);
  const sourceInFront = source?.active && (await chrome.windows.get(source.windowId).catch(() => null))?.focused;
  const recentInput = sinceAgentInput(sourceTabId) < AGENT_INPUT_WINDOW_MS && !sourceInFront;
  // The page's report may arrive just after the browser's.
  let reported = takePageOpen(sourceTabId, url);
  if (!reported && recentInput) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    reported = takePageOpen(sourceTabId, url);
  }
  const byAgent = recentInput && Boolean(reported);
  // The session recorded with the page's report; an opening it could not attribute has no owner.
  const reportedSession = reported?.sessionId ?? null;
  if (byAgent) agentAncestorsOf.set(tabId, [sourceTabId, ...agentOpenerChain(sourceTabId)].slice(0, 8));
  // The new tab gets its owner before listeners hear of it, so the report goes to that session.
  const owned = byAgent
    ? await serialized(async () => {
        const state = await load();
        const sessionId = reportedSession;
        if (!sessionId || state.tabs[tabId]) return null;
        // The session may have ended while the opening was judged; its new tab goes the way of a tab
        // still being created then (see groupAgentTabsNow).
        if (endedSessions.has(sessionId)) {
          await closeTabsOfEndedSession(state, sessionId, [tabId]);
          return null;
        }
        state.tabs[tabId] = { sessionId, mark: null };
        keepLoaded(tabId);
        openedFor.set(tabId, sessionId);
        await save(state);
        return { sessionId, state };
      })
    : null;
  for (const listener of openedListeners) listener(sourceTabId, tabId, url, byAgent);
  if (owned) serialized(() => keepInBackground(tabId, sourceTabId, owned.sessionId, owned.state)).catch(logFailure("Keeping an agent's new tab in the background"));
}

const KEEP_BACKGROUND_CHECKS = 7;

// A popup window or foreground tab opened by an agent page would cover the user's work: it becomes a
// background tab in the session's group, next to the opener, and the tab the user had active stays so.
/**
 * @param {number} tabId
 * @param {number} sourceTabId
 * @param {string} sessionId
 * @param {AgentState} state
 */
async function keepInBackground(tabId, sourceTabId, sessionId, state) {
  const [tab, source] = await Promise.all([chrome.tabs.get(tabId), chrome.tabs.get(sourceTabId)]).catch(() => []);
  if (!tab || !source) return;
  if (tab.windowId !== source.windowId) await chrome.tabs.move(tabId, { windowId: source.windowId, index: -1 }).catch(ignore("a tab left in another window still works for the agent"));
  const groupId = await agentGroup(source.windowId, state);
  if (groupId !== undefined) await chrome.tabs.group({ tabIds: [tabId], groupId }).catch(ignore("ownership does not depend on the group; the tab may also have closed"));
  // The browser may activate the new tab before or after it is reported; for a moment, any activation of
  // it is undone in favor of the tab the user had.
  const windowId = source.windowId;
  const previous = currentActive.get(windowId) === tabId ? lastActive.get(windowId) : currentActive.get(windowId);
  if (previous === undefined || previous === tabId) return;
  for (let i = 0; i < KEEP_BACKGROUND_CHECKS; i++) {
    if ((await chrome.tabs.get(tabId).catch(() => null))?.active) {
      await chrome.tabs.update(previous, { active: true }).catch(ignore("the tab the user had may have closed"));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

// The active tab of each window before the latest switch, so that a tab activated by a page can be undone.
/** @type {Map<number, number>} */
const lastActive = new Map(); // window id -> tab id
/** @type {Map<number, number>} */
const currentActive = new Map();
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
  currentActive.set(windowId, tabId);
});

// The window's agent group, if it still exists there.
// Agent tabs are always in the background, which is where the browser discards tabs first to free
// memory; a discarded tab loses its page and what the agent typed into it.
/** @param {number} tabId */
function keepLoaded(tabId) {
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(ignore("a tab that closed needs no protection from discarding"));
}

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
// The keys are session IDs as requests carry them: null for a request from a client that named no session.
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
 * @param {() => Promise<void>} [check]
 * @returns {Promise<{ closed: number[], open: number[], error: unknown, refusedForPause: boolean }>}
 */
async function closeTabs(tabIds, check) {
  const errors = await Promise.all(tabIds.map((tabId) => closeTab(tabId, { check }).then(() => null, (/** @type {unknown} */ error) => error)));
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
 * createAgentTabs for one tab, which `create()` resolves with.
 * @param {string | null} sessionId
 * @param {() => Promise<chrome.tabs.Tab>} create
 * @returns {Promise<chrome.tabs.Tab>}
 */
export async function createAgentTab(sessionId, create) {
  const [tab] = await createAgentTabs(sessionId, async () => [await create()]);
  return tab;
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
  try {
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
      } else {
        const created = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
        // Collapsed, so that the tabs of several agent sessions take one chip in the user's tab strip.
        await chrome.tabGroups.update(created, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: true });
        state.windowGroups[windowId] = created;
      }
    }
  } finally {
    await save(state);
  }
}

/**
 * @param {number} tabId
 * @param {string | null} mark
 * @param {() => Promise<void>} check throws when the request may no longer mark the tab
 * @returns {Promise<null>}
 */
export function markTab(tabId, mark, check) {
  return serialized(() => markTabNow(tabId, mark, check));
}

/**
 * @param {number} tabId
 * @param {string | null} mark
 * @param {() => Promise<void>} check throws when the request may no longer mark the tab, such as after a cancel
 */
async function markTabNow(tabId, mark, check) {
  const state = await load();
  // Asked right before the write, since the request may have waited for earlier changes of the state.
  await check();
  state.tabs[tabId] ??= { sessionId: null, mark: null };
  state.tabs[tabId].mark = mark;
  await save(state);
  return null;
}

/** @returns {Promise<Record<string, AgentTabEntry>>} */
export async function agentTabs() {
  return (await load()).tabs;
}


// Closes the session's unmarked tabs (those it opened and those its pages opened) and forgets the
// session. Its marked tabs leave the agent group: they are the user's now. When no live session has a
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
  const forget = () => {
    if (endedSessions.get(sessionId) === cause) endedSessions.delete(sessionId);
  };
  const state = await load();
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
    if (isKept(entry.mark)) kept.push(Number(tabId));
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
  // The user may have paused agents meanwhile; then the session keeps its tabs after all.
  if (await isPaused()) {
    restore([]);
    return keepUntilResume(state, sessionId, cause);
  }
  if (superseded()) return undo([]);
  const { closed, open, error, refusedForPause } = await closeTabs(toClose, async () => {
    if (superseded()) throw new Error("The session was reported live again");
  });
  if (superseded()) return undo(closed);
  if (open.length && (refusedForPause || (await isPaused()))) {
    restore(closed);
    await keepUntilResume(state, sessionId, cause);
    return { closed: closed.length };
  }
  if (superseded()) return undo(closed);
  // The end is done: the tabs that stayed open stay the session's, the kept ones are no one's.
  for (const tabId of Object.keys(ended)) delete state.closing[tabId];
  for (const tabId of open) state.tabs[tabId] = ended[tabId];
  await save(state);
  // A kept tab is the user's again, so the browser may discard it like any other (see keepLoaded).
  await Promise.all(kept.map((tabId) => chrome.tabs.ungroup(tabId).catch(ignore("a kept tab that closed or left the group needs no ungrouping"))));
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
    const strays = nonEmpty(members.filter((id) => !toClose.includes(id)));
    if (strays) await chrome.tabs.ungroup(strays).catch(ignore("strays that closed or left the group need no ungrouping"));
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
// Tabs that an end was closing when the service worker stopped (an extension reload) go back to their
// session, so that its next end, or the sweep for its absence, closes them; see AgentState.closing.
async function returnClosingTabs() {
  const state = await load();
  const entries = Object.entries(state.closing);
  if (!entries.length) return;
  for (const [tabId, entry] of entries) {
    if (!state.tabs[tabId] && (await chrome.tabs.get(Number(tabId)).then(() => true, () => false))) state.tabs[tabId] = entry;
  }
  state.closing = {};
  await save(state);
}
serialized(returnClosingTabs).catch(logFailure("Returning the tabs of an unfinished session end"));

onPausedChange((/** @type {boolean} */ paused) => {
  if (paused) return;
  serialized(endPausedEnds).catch(logFailure("Ending sessions that ended while agents were paused"));
  serialized(endAbsentSessions).catch(logFailure("Ending absent sessions"));
});
serialized(endPausedEnds).catch(logFailure("Ending sessions that ended while agents were paused"));
