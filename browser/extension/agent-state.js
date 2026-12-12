// The stored record of agent sessions' tabs (see AgentState). sessions.js keeps it; this module only
// reads and writes it, without listeners, so the popup can use it.

import { isHandoffReason, isTabName } from "./shared.js";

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

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function stringOrNull(value) {
  return typeof value === "string" ? value : null;
}

/**
 * @param {unknown} value
 * @returns {(string | null)[]}
 */
function sessionList(value) {
  return Array.isArray(value) ? value.filter((id) => id === null || typeof id === "string") : [];
}

/**
 * @param {unknown} value
 * @returns {Record<string, AgentTabEntry>}
 */
function tabEntries(value) {
  /** @type {Record<string, AgentTabEntry>} */
  const entries = {};
  if (!isRecord(value)) return entries;
  for (const [tabId, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    const { handoff } = entry;
    const sessionId = stringOrNull(entry.sessionId);
    entries[tabId] = { sessionId, mark: stringOrNull(entry.mark) };
    if (sessionId && isTabName(entry.name)) entries[tabId].name = entry.name;
    if (sessionId && entry.mark === "handoff" && isRecord(handoff) && typeof handoff.id === "string" && isHandoffReason(handoff.reason) && typeof handoff.done === "boolean") {
      entries[tabId].handoff = { id: handoff.id, reason: handoff.reason, done: handoff.done };
    }
  }
  return entries;
}

/**
 * What storage holds, as an AgentState: a missing or malformed field is empty.
 * @param {unknown} stored
 * @returns {AgentState}
 */
function parseAgentState(stored) {
  const record = isRecord(stored) ? stored : {};
  /** @type {AgentState} */
  const state = { tabs: tabEntries(record.tabs), windowGroups: {}, pausedEnds: sessionList(record.pausedEnds), absentEnds: sessionList(record.absentEnds), closing: tabEntries(record.closing) };
  if (isRecord(record.windowGroups)) {
    for (const [windowId, groupId] of Object.entries(record.windowGroups)) {
      if (typeof groupId === "number") state.windowGroups[windowId] = groupId;
    }
  }
  return state;
}

/** @returns {Promise<AgentState>} */
export async function loadAgentState() {
  const { agentState } = await chrome.storage.local.get("agentState");
  return parseAgentState(agentState);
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

export async function waitingHandoffs() {
  const { tabs } = await loadAgentState();
  return Object.entries(tabs).flatMap(([id, { handoff }]) => handoff && !handoff.done ? [{ tabId: Number(id), ...handoff }] : []);
}

/** @param {chrome.tabs.Tab} tab */
export function handoffOrigin(tab) {
  return tab.url && /^https?:/.test(tab.url) ? new URL(tab.url).origin : "";
}
