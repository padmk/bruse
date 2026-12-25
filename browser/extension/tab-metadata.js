// Changes to a live tab share the session queue with close, ownership and cleanup.
import { existingTab, requireAgentEffect } from "./access.js";
import { loadAgentState as load, saveAgentState as save } from "./agent-state.js";
import { serialized } from "./sessions.js";
import { isTabName } from "./shared.js";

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
