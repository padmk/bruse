// The user's switch that stops agents. While paused, the extension holds no debugger session and runs no
// agent request; the toolbar popup turns it on and off, and so does the browser's own "Cancel" on its
// debugging bar. The state lives in storage, so it survives restarts and every context sees one value.
// isPaused reads it from there each time: the change event that updates `paused` (for the toolbar badge
// and the listeners) arrives a moment after the user switches.

import { logFailure } from "./shared.js";
import { waitingHandoffs } from "./agent-state.js";

/** @typedef {(paused: boolean) => void} PausedListener */

/** @type {Set<PausedListener>} */
const listeners = new Set();
let paused = false;
chrome.storage.local.get("paused").then(({ paused: stored }) => apply(Boolean(stored))).catch(logFailure("Reading whether agents are paused"));

export const PAUSED_ERROR = `The user paused ${chrome.runtime.getManifest().name} in the browser, so agents cannot use it now. Tell the user; they can resume it from the ${chrome.runtime.getManifest().name} icon in the browser toolbar.`;

export async function isPaused() {
  const { paused: stored } = await chrome.storage.local.get("paused");
  return Boolean(stored);
}

/** @param {boolean} value */
export function setPaused(value) {
  return chrome.storage.local.set({ paused: Boolean(value) });
}

// Called with the new state whenever it changes.
/** @param {PausedListener} listener */
export function onPausedChange(listener) {
  listeners.add(listener);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "paused" in changes) apply(Boolean(changes.paused.newValue));
  else if (area === "local" && "agentState" in changes) updateBadge();
});

/** @param {boolean} value */
function apply(value) {
  const changed = value !== paused;
  paused = value;
  updateBadge();
  if (changed) for (const listener of listeners) listener(paused);
}

// Only the worker writes the global badge. A pending storage read must never
// overwrite a newer pause or handoff.
let revision = 0;
function updateBadge() {
  if (typeof document !== "undefined") return;
  const current = ++revision;
  waitingHandoffs().then(async (requests) => {
    if (revision !== current) return;
    const name = chrome.runtime.getManifest().name;
    const count = requests.length;
    const text = paused ? "II" : count ? String(count) : "";
    const title = paused ? `${name}: agents paused` : count ? `${name}: ${count} waiting for you` : name;
    await Promise.all([
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color: paused ? "#b3261e" : "#650d26" }),
      chrome.action.setTitle({ title }),
    ]);
  }).catch(logFailure("Updating the toolbar badge"));
}
