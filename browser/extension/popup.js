// The toolbar popup: shows whether agents may use the browser, pauses or resumes them, shares the
// current tab with agents or stops sharing it, and holds the access settings (which tabs agents can use,
// and the optional history and bookmarks permissions).

import { ALL_TABS, accessMode, setAccessMode, setShared, sharedTabs } from "./access.js";
import { checkPageUrl } from "./guard.js";
import { isPaused, onPausedChange, setPaused } from "./pause.js";
import { handoffOrigin, isKeptMark, loadAgentState, userTookTab, waitingHandoffs } from "./agent-state.js";
import { HANDOFF_REASONS, logFailure } from "./shared.js";

// An element of popup.html, which has each one this script looks up.
/**
 * @template {HTMLElement} E
 * @param {string} id
 * @param {{ new (): E, prototype: E }} type
 * @returns {E}
 */
function element(id, type) {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`popup.html has no ${type.name} #${id}`);
  return found;
}

const status = element("status", HTMLElement);
const toggle = element("toggle", HTMLButtonElement);
const toggleLabel = element("toggle-label", HTMLElement);
const hint = element("hint", HTMLElement);
const error = element("error", HTMLElement);
const mascot = element("mascot", HTMLImageElement);
element("name", HTMLElement).textContent = chrome.runtime.getManifest().name;

let paused = await isPaused();
let connected = false;
let pairing = "idle";
let closing = 0;
let hasAgentTabs = false;
let pending = 0;

async function closingCount() {
  const state = await loadAgentState();
  if (!state.pausedEnds.length) return 0;
  const open = await chrome.tabs.query({ pinned: false });
  const closing = await Promise.all(open.map(async ({ id }) => {
    if (id === undefined) return false;
    const entry = state.tabs[id];
    return entry && state.pausedEnds.includes(entry.sessionId) && !isKeptMark(entry.mark) &&
      !await userTookTab(id, entry, state);
  }));
  return closing.filter(Boolean).length;
}

function renderStatus() {
  document.body.classList.toggle("paused", paused);
  document.body.classList.toggle("connected", connected);
  const busy = pairing === "busy";
  const failed = !connected && !busy && pairing !== "idle";
  document.body.classList.toggle("failed", failed);
  status.textContent = paused ? "Paused" : connected ? "Connected" : busy ? "Waiting" : failed ? "Pairing failed" : "Idle";
  toggleLabel.textContent = paused ? "Resume agents" : "Pause agents";
  const warning = closing ? `Resuming will close ${closing} agent tab${closing === 1 ? "" : "s"}.` : "Agents are paused. Their tabs stay open.";
  const fault = pairing === "host-missing" ? "Pairing host missing. Run bruse setup." : "Could not pair. Run bruse doctor.";
  const detail = busy ? "Another browser or profile is connected." : failed ? fault : "";
  hint.textContent = paused ? [warning, detail].filter(Boolean).join(" ") : detail || (connected ? "" : "Start an agent session to connect.");
  const mood = paused ? "paused" : pending ? "waiting" : failed ? "offline" : busy ? "waiting" : hasAgentTabs ? "working" : "ready";
  if (mascot.dataset.mood !== mood) {
    mascot.dataset.mood = mood;
    mascot.src = `icons/mascot.svg#${mood}`;
  }
}

const connection = chrome.runtime.connect({ name: "popup" });
connection.onMessage.addListener((verified) => {
  connected = verified === true;
  pairing = typeof verified === "string" ? verified : "idle";
  renderStatus();
});
connection.onDisconnect.addListener(() => {
  connected = false;
  pairing = "idle";
  renderStatus();
});
let countRevision = 0;
async function refreshCount() {
  const revision = ++countRevision;
  const count = paused ? await closingCount() : 0;
  if (revision !== countRevision) return false;
  closing = count;
  renderStatus();
  return true;
}
onPausedChange((value) => {
  paused = value;
  refreshCount().catch(logFailure("Counting tabs before resume"));
});
await refreshCount();
toggle.disabled = false;
toggle.addEventListener("click", () => {
  togglePause().catch(logFailure("Pausing or resuming agents"));
});

async function togglePause() {
  toggle.disabled = true;
  error.textContent = "";
  try {
    if (paused) {
      const shown = closing;
      if (!await refreshCount() || shown !== closing || !paused) return;
    }
    await setPaused(!paused);
    paused = await isPaused();
    renderStatus();
  } catch {
    error.textContent = "Could not confirm the pause setting. Reopen the popup to check.";
  } finally {
    toggle.disabled = false;
  }
}

// --- Sharing ---

const scope = element("scope", HTMLElement);
const shareButton = element("share", HTMLButtonElement);
const shareLabel = element("share-label", HTMLElement);
const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
// The pages agents may use are the ones the user can share.
/** @param {string | undefined} url */
const shareable = (url) => {
  try {
    checkPageUrl(url ?? "");
    return true;
  } catch {
    // The reason is written for agents; the button says that the tab cannot be shared.
    return false;
  }
};
const modeRadios = [...document.querySelectorAll('input[name="mode"]')].filter((radio) => radio instanceof HTMLInputElement);

/** @param {HTMLButtonElement} button @param {number} tabId @param {boolean} shared */
async function changeShare(button, tabId, shared) {
  button.disabled = true;
  error.textContent = "";
  try {
    if (shared) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (active?.id !== tabId) {
        error.textContent = "The active tab changed. Reopen the popup to share it.";
        return;
      }
    }
    await setShared(tabId, shared);
  } catch {
    error.textContent = "Could not confirm sharing. Reopen the popup to check.";
    button.disabled = false;
  }
}

/** @param {number} tabId @param {chrome.tabs.Tab} tab */
function sharedItem(tabId, tab) {
  const item = document.createElement("li");
  const label = document.createElement("span");
  label.textContent = tab.title || tab.url || "Untitled tab";
  label.title = label.textContent;
  label.dir = "auto";
  const stop = document.createElement("button");
  stop.type = "button";
  stop.textContent = "Stop";
  stop.setAttribute("aria-label", `Stop sharing ${label.textContent}`);
  stop.addEventListener("click", () => {
    changeShare(stop, tabId, false).catch(logFailure("Stopping the share"));
  });
  item.append(label, stop);
  return item;
}

let sharingRevision = 0;
async function renderSharing() {
  const revision = ++sharingRevision;
  const [mode, shared, { tabs }] = await Promise.all([accessMode(), sharedTabs(), loadAgentState()]);
  const all = mode === ALL_TABS;
  const rows = all ? [] : await Promise.all([...shared].map(async (id) => {
    const tab = await chrome.tabs.get(id).catch(() => null);
    return tab ? sharedItem(id, tab) : null;
  }));
  if (revision !== sharingRevision) return;
  hasAgentTabs = Object.values(tabs).some((entry) => entry.sessionId);
  renderStatus();
  for (const radio of modeRadios) radio.checked = radio.value === mode;
  document.body.classList.toggle("all-tabs", all);
  scope.textContent = all ? "All tabs" : "Agent tabs + shared tabs";
  element("sharing", HTMLElement).hidden = all;
  element("shared", HTMLElement).replaceChildren(...rows.filter((row) => row !== null));
  const id = current?.id;
  const owned = id !== undefined && Boolean(tabs[id]?.sessionId);
  // The shared tab already has a Stop action in the list.
  shareButton.hidden = id !== undefined && shared.has(id);
  shareButton.disabled = id === undefined || owned || !shareable(current?.url);
  shareLabel.textContent = owned ? "Agent tab" : shareButton.disabled ? "This tab can’t be shared" : "Share this tab";
}

shareButton.addEventListener("click", () => {
  if (current?.id !== undefined) changeShare(shareButton, current.id, true).catch(logFailure("Sharing the tab"));
});

for (const radio of modeRadios) {
  radio.addEventListener("change", () => {
    error.textContent = "";
    setAccessMode(radio.value).catch(() => {
      error.textContent = "Could not change tab access.";
      renderSharing().catch(logFailure("Refreshing tab access"));
    });
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "local" && ("accessMode" in changes || "agentState" in changes)) || (area === "session" && "sharedTabs" in changes)) {
    renderSharing().catch(logFailure("Refreshing shared tabs"));
  }
});
await renderSharing();

// Show the current origin, never an agent-supplied message, URL path or page title.
const handoffs = element("handoffs", HTMLElement);
const requests = element("requests", HTMLUListElement);
const handoffError = element("handoff-error", HTMLElement);
let revision = 0;
async function renderRequests() {
  const currentRevision = ++revision;
  const waiting = await waitingHandoffs();
  const rows = await Promise.all(waiting.map(async ({ tabId, id, reason }) => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return null;
    const row = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = HANDOFF_REASONS[reason];
    const origin = document.createElement("small");
    const displayed = handoffOrigin(tab);
    origin.textContent = displayed || "Check the address in the tab";
    label.append(origin);
    const action = document.createElement("button");
    const here = tab.active && tab.windowId === current?.windowId;
    action.type = "button";
    action.textContent = here ? "Done" : "Show tab";
    action.setAttribute("aria-label", `${action.textContent}, ${label.firstChild?.textContent}, ${origin.textContent}`);
    action.addEventListener("click", () => {
      action.disabled = true;
      handoffError.textContent = "";
      const handle = async () => {
        if (here) {
          if (!await chrome.runtime.sendMessage({ type: "handoff.done", tabId, id, origin: displayed })) throw new Error("Handoff changed");
        } else {
          if (!(await waitingHandoffs()).some((request) => request.tabId === tabId && request.id === id)) throw new Error("Handoff changed");
          if (handoffOrigin(await chrome.tabs.get(tabId)) !== displayed) throw new Error("Page changed");
          const shown = await chrome.tabs.update(tabId, { active: true });
          if (shown) await chrome.windows.update(shown.windowId, { focused: true });
        }
        await renderRequests();
      };
      handle().catch(() => {
        action.disabled = false;
        handoffError.textContent = "Could not update this request. Reopen the popup to check it.";
      });
    });
    row.append(label, action);
    return row;
  }));
  if (revision !== currentRevision) return;
  requests.replaceChildren(...rows.filter((row) => row !== null));
  pending = requests.childElementCount;
  handoffs.hidden = !pending;
  element("count", HTMLElement).textContent = String(pending);
  renderStatus();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (paused && area === "local" && "agentState" in changes) refreshCount().catch(logFailure("Counting tabs before resume"));
  if (area === "local" && "agentState" in changes) renderRequests().catch(logFailure("Listing handoffs"));
});
chrome.tabs.onUpdated.addListener((_, changes) => {
  if (paused && (changes.pinned !== undefined || changes.groupId !== undefined)) refreshCount().catch(logFailure("Counting tabs before resume"));
  if (changes.url && !handoffs.hidden) renderRequests().catch(logFailure("Refreshing handoff origins"));
});
await renderRequests();

// --- Optional permissions ---

for (const permission of /** @type {const} */ (["history", "bookmarks"])) {
  const box = element(`perm-${permission}`, HTMLInputElement);
  box.checked = await chrome.permissions.contains({ permissions: [permission] });
  box.addEventListener("change", () => {
    // The browser asks for confirmation. Always show the permission it actually kept.
    box.disabled = true;
    error.textContent = "";
    (box.checked ? chrome.permissions.request({ permissions: [permission] }) : chrome.permissions.remove({ permissions: [permission] }))
      .catch(() => {
        error.textContent = "Could not change this permission.";
      })
      .then(() => chrome.permissions.contains({ permissions: [permission] }))
      .then((checked) => {
        box.checked = checked;
        box.disabled = false;
      })
      .catch(() => {
        error.textContent = "Could not confirm permissions. Reopen the popup to check.";
      });
  });
}
