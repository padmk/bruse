// Opens the tabs that pages ask for after an agent's input, in the background (see quiet-navigation.js), and
// remembers which tab stands for which window of a script, so that a later address goes there and the script
// learns when it closed.

import { mayAccess } from "./access.js";
import { EXTENSION_WORK, cdp, recentScriptGesture, sinceAgentInput } from "./cdp.js";
import { expectFile } from "./downloads.js";
import { isPaused } from "./pause.js";
import { isRecord } from "./record.js";
import { agentTabs, openForPage, openingIsAgents, openingSession } from "./sessions.js";
import { ignore, logFailure } from "./shared.js";

// How long a blank window may wait for its address.
const WINDOW_HELD_MS = 60_000;

/**
 * A window a page's script opened: whose it is, and its tab once it has an address.
 * @typedef {{ opener: number, documentId: string, id: number, sessionId: string, until: number, tab: Promise<number | null> | null }} PageWindow
 */
/** @type {Map<string, PageWindow>} */
const pageWindows = new Map(); // "<document>:<number the page gave it>" -> window

chrome.tabs.onRemoved.addListener((closed) => {
  for (const [key, window] of pageWindows) {
    if (window.opener === closed) pageWindows.delete(key);
    else window.tab?.then((tabId) => {
      if (tabId !== closed) return;
      pageWindows.delete(key);
      return chrome.tabs.sendMessage(window.opener, { windowClosed: window.id }, { documentId: window.documentId });
    }).catch(ignore("the page that opened it may be gone"));
  }
});

/**
 * The session whose input or script makes the page open a tab now; null when it may be the user's click, or that
 * of several sessions.
 * @param {number} tabId
 * @param {boolean} byScript
 */
async function sessionOfOpening(tabId, byScript) {
  const script = byScript ? recentScriptGesture(tabId) : null;
  if (byScript && !script) return null;
  if (!(await openingIsAgents(tabId, script ? Date.now() - script.at : sinceAgentInput(tabId)))) return null;
  return script ? script.sessionId : openingSession(tabId);
}

/** Whether the window may still get an address: its session has the page and the window's tab.
 * @param {PageWindow} window */
async function isUsable(window) {
  if ((await isPaused()) || !(await mayAccess(window.sessionId, window.opener))) return false;
  if (!window.tab) return Date.now() < window.until;
  const tabId = await window.tab;
  return tabId !== null && (await agentTabs())[tabId]?.sessionId === window.sessionId;
}

/**
 * Listens to the pages. The message can come from any page the agent just clicked in, so it does no more than a
 * page can do after a click: one web address, or data of its own (blob:), in a tab, for a link of another site as
 * from there. A frame without an origin of its own may be one that opens no tabs.
 * @param {(tabId: number, sessionId: string, params: { url: string, popup: boolean }) => void} announce
 */
export function openWindowsOfPages(announce) {
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    const { id: opener, windowId } = sender.tab ?? {};
    const { documentId, origin: site = "null" } = sender;
    if (opener === undefined || windowId === undefined || !documentId || sender.id !== chrome.runtime.id || !isRecord(message)) return;
    const { openInBackground: url, window: id, popup, byScript } = message;
    const opens = typeof url === "string" && (/^https?:/.test(url) || url.startsWith(`blob:${site}/`));
    if (site === "null" || !(opens || (url === null && typeof id === "number"))) return void reply(false);
    const key = `${documentId}:${id}`;
    const known = pageWindows.get(key);

    /** @param {string} address @param {string} sessionId @returns {Promise<number | null>} */
    const open = (address, sessionId) => {
      announce(opener, sessionId, { url: address, popup: popup === true });
      return new Promise((resolve) => {
        const created = (/** @type {number} */ tabId) => {
          expectFile(opener, tabId, address, "");
          resolve(tabId);
        };
        openForPage({ tabId: opener, windowId, site }, address, sessionId, created).catch(logFailure("Opening a page's tab in the background")).finally(() => resolve(null));
      });
    };
    const answer = async () => {
      if (known) {
        if (!opens || !(await isUsable(known))) return reply(false);
        reply(true);
        const tabId = await known.tab;
        if (tabId === null) known.tab = open(url, known.sessionId);
        // From the page the tab shows, as a script that holds the window has it.
        else await cdp(tabId, "Runtime.evaluate", { expression: `location.href = ${JSON.stringify(url)}` }, undefined, undefined, EXTENSION_WORK);
        return;
      }
      const sessionId = await sessionOfOpening(opener, byScript === true);
      reply(sessionId !== null);
      if (sessionId === null) return;
      const tab = opens ? open(url, sessionId) : null;
      if (typeof id === "number") pageWindows.set(key, { opener, documentId, id, sessionId, until: Date.now() + WINDOW_HELD_MS, tab });
    };
    answer().catch(logFailure("Answering a page that opens a window"));
    return true; // The reply comes later.
  });
}
