// Changes to a live tab share the session queue with close, ownership and cleanup.
import { existingTab, requireAgentEffect } from "./access.js";
import { handoffOrigin, loadAgentState as load, saveAgentState as save } from "./agent-state.js";
import { serialized } from "./sessions.js";
import { isHandoffReason, isTabName } from "./shared.js";

/** @typedef {import("./requests.js").AgentRequest} AgentRequest */

// onRemoved cleans up a closed tab on this same queue. Check Chrome before the
// write and before reporting success in case the tab closed during storage I/O.
/**
 * @template T
 * @param {number} tabId
 * @param {AgentRequest} request
 * @param {(tabs: import("./agent-state.js").AgentState["tabs"]) => T} update
 */
function updateMetadata(tabId, request, update) {
  return serialized(async () => {
    const state = await load();
    await existingTab(tabId);
    await requireAgentEffect(request, { reach: [tabId] });
    const result = update(state.tabs);
    await save(state);
    await existingTab(tabId);
    return result;
  });
}

/** @param {number} tabId @param {string | null} mark @param {AgentRequest} request */
export function markTab(tabId, mark, request) {
  return updateMetadata(tabId, request, (tabs) => {
    const entry = tabs[tabId] ??= { sessionId: null, mark: null };
    if (entry.sessionId && entry.sessionId !== request.session) throw new Error("Only the session that opened an agent tab can change its mark");
    if (entry.handoff && mark !== "handoff") {
      if (!entry.handoff.done) throw new Error("The handoff is waiting for the user");
      delete entry.handoff;
    }
    entry.mark = mark;
    return null;
  });
}

/** @param {number} tabId @param {unknown} name @param {AgentRequest} request */
export function nameTab(tabId, name, request) {
  return updateMetadata(tabId, request, (tabs) => {
    if (name !== null && !isTabName(name)) throw new Error("Use a tab name of 1 to 64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit");
    const entry = tabs[tabId];
    if (!request.session || entry?.sessionId !== request.session) throw new Error("Only the session that opened a tab can name it");
    if (name !== null && Object.values(tabs).some((other) => other !== entry && other.sessionId === request.session && other.name === name)) {
      throw new Error("Another tab in this session already has that name");
    }
    if (name === null) delete entry.name;
    else entry.name = name;
    return null;
  });
}

// An agent can request a user step on its own tab only. A retry while waiting
// keeps the same id. A later request cannot be answered by an old popup.
/** @param {number} tabId @param {unknown} reason @param {AgentRequest} request */
export function requestHandoff(tabId, reason, request) {
  return updateMetadata(tabId, request, (tabs) => {
    if (!isHandoffReason(reason)) throw new Error("Choose login, verification or review for the handoff");
    const entry = tabs[tabId];
    if (!request.session || entry?.sessionId !== request.session) throw new Error("Only the session that opened a tab can request a handoff");
    if (entry.handoff && !entry.handoff.done) {
      if (entry.handoff.reason !== reason) throw new Error("Another handoff is waiting on this tab");
      return entry.handoff;
    }
    entry.mark = "handoff";
    entry.handoff = { id: crypto.randomUUID(), reason, done: false };
    return entry.handoff;
  });
}

/** @param {number} tabId @param {string} id @param {string} origin */
export function finishHandoff(tabId, id, origin) {
  return serialized(async () => {
    const state = await load();
    const handoff = state.tabs[tabId]?.handoff;
    if (!handoff || handoff.id !== id || handoff.done) return false;
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || handoffOrigin(tab) !== origin) return false;
    handoff.done = true;
    await save(state);
    return true;
  });
}
