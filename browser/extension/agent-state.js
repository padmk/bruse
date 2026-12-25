// The stored record of agent sessions' tabs (see AgentState). sessions.js keeps it; this module only
// reads and writes it, without listeners, so the popup can use it.

/** @typedef {import("./shared.js").AgentTabEntry} AgentTabEntry */

/**
 * @typedef {object} AgentState
 * @property {Record<string, AgentTabEntry>} tabs tab id -> the session that owns the tab and its mark
 * @property {Record<string, number>} windowGroups window id -> the id of its agent tab group
 * @property {(string | null)[]} pausedEnds sessions that ended while agents were paused, whose tabs close on resume
 * @property {(string | null)[]} absentEnds those of pausedEnds that ended for their absence from the hub's reports
 * @property {Record<string, AgentTabEntry>} closing tab id -> its entry, for the tabs a session's end is closing:
 *   no session owns them meanwhile, and a service worker that stopped before the end finished gives them
 *   back to their session, so that a later end closes them
 */

// Marked tabs survive session cleanup: deliverables are results for the user, handoffs wait for later work.
/** @param {string | null | undefined} mark */
export function isKeptMark(mark) {
  return mark === "deliverable" || mark === "handoff";
}

/** @returns {Promise<AgentState>} */
export async function loadAgentState() {
  // A record an older version wrote may lack a field.
  /** @type {{ agentState?: Partial<AgentState> }} */
  const { agentState } = await chrome.storage.local.get("agentState");
  return { tabs: {}, windowGroups: {}, pausedEnds: [], absentEnds: [], closing: {}, ...agentState };
}

/**
 * @param {AgentState} state
 * @returns {Promise<void>}
 */
export function saveAgentState(state) {
  return chrome.storage.local.set({ agentState: state });
}

/**
 * The session that owns the tab (opened it, or its page opened it from the agent's input), or null.
 * @param {number} tabId
 * @returns {Promise<string | null>}
 */
export async function tabOwner(tabId) {
  return (await loadAgentState()).tabs[tabId]?.sessionId ?? null;
}

// What the browser gives as the group of a tab in none.
const NO_GROUP = -1;

/**
 * Whether the user took an agent's tab for themselves: pinned it, moved it out of the group Bruse or the
 * agent put it in, or has it in front of them. A tab in front is the active one of the focused window, or
 * of any window that also holds tabs of no session, where agents open tabs in the background only and may
 * not switch them. Such a tab may hold what the user typed, so it stays open when its session ends.
 * @param {number} tabId
 * @param {AgentTabEntry} entry
 * @param {AgentState} state
 * @returns {Promise<boolean>}
 */
export async function userTookTab(tabId, entry, state) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return false;
  // A tab that never got a group, such as one of a popup window, may only be in the group Bruse is putting it in.
  const moved = entry.groupId === undefined ? tab.groupId !== NO_GROUP && !Object.values(state.windowGroups).includes(tab.groupId) : tab.groupId !== entry.groupId;
  if (tab.pinned || moved) return true;
  if (!tab.active) return false;
  if ((await chrome.windows.get(tab.windowId).catch(() => null))?.focused) return true;
  const others = await chrome.tabs.query({ windowId: tab.windowId });
  return others.some(({ id }) => id !== undefined && !state.tabs[id]?.sessionId && !state.closing[id]?.sessionId);
}

export async function waitingHandoffs() {
  const { tabs } = await loadAgentState();
  return Object.entries(tabs).flatMap(([id, { handoff }]) => handoff && !handoff.done ? [{ tabId: Number(id), ...handoff }] : []);
}

/** @param {chrome.tabs.Tab} tab */
export function handoffOrigin(tab) {
  return tab.url && /^https?:/.test(tab.url) ? new URL(tab.url).origin : "";
}
