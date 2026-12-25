// Keeps the user's app in front while the agent works. Brave brings its window to the front when a
// page opens a tab or window, also when the agent's input caused it. Links that open one never get that
// far (see quiet-navigation.js in the extension); what a script opens (window.open) does. The
// guard notes the frontmost app before the agent's clicks and key presses, and when a page of a tab it
// just gave input to opens something and the browser took the front, it gives the front back. macOS only.

import { execFile } from "node:child_process";
import { AGENT_INPUT_WINDOW_MS, isPressInput, logFailure } from "../extension/shared.js";

const CHECK_DELAYS_MS = [20, 50, 80, 120, 180, 260, 400, 700, 1_000, 1_500];
const FRONT_CACHE_MS = 500;
// How long after a page's own report of an opening the extension's report of the new tab may come.
const OPENED_WAIT_MS = 500;
// The test suite runs without it: its browsers stay in the background, so any browser in front is the user's.
const enabled = process.platform === "darwin" && !process.env.BRUSE_NO_FOCUS_GUARD;

function run(command, args) {
  return new Promise((resolve) => execFile(command, args, { timeout: 2_000 }, (error, stdout) => resolve(error ? "" : stdout)));
}

async function frontmostApp() {
  const asn = (await run("lsappinfo", ["front"])).trim();
  if (!asn) return null;
  return (await run("lsappinfo", ["info", "-only", "bundleid", asn])).match(/bundleID="([^"]+)"/)?.[1] ?? null;
}

const inputs = new Map(); // tab id -> { app, at, guarding, waiting } for the agent's latest input
let cached = { app: null, at: 0 };
/** @type {Promise<string | null> | null} */
let pendingFront = null;

async function cachedFrontmostApp() {
  if (Date.now() - cached.at <= FRONT_CACHE_MS) return cached.app;
  if (!pendingFront) {
    pendingFront = frontmostApp()
      .then((app) => {
        cached = { app, at: Date.now() };
        return app;
      })
      .finally(() => {
        pendingFront = null;
      });
  }
  return pendingFront;
}

// Called before the agent's input reaches a tab.
export async function beforeInput(tabId) {
  if (!enabled) return;
  const app = await cachedFrontmostApp();
  const now = Date.now();
  for (const [id, entry] of inputs) if (now - entry.at > AGENT_INPUT_WINDOW_MS && !entry.guarding) inputs.delete(id);
  inputs.set(tabId, { app, at: now });
}

// Chromium-based browsers the extension may run in; only one of them taking the front is undone, so
// a switch the user makes to another app in the meantime stands.
const BROWSER_BUNDLE = /^(com\.brave\.Browser|com\.google\.Chrome|org\.chromium\.Chromium|com\.microsoft\.edgemac|com\.vivaldi\.Vivaldi|com\.operasoftware\.Opera|company\.thebrowser\.Browser)/;

// Called for every browser event; reacts to a tab or window opened by a page of a tab with recent input.
export function onEvent(event) {
  if (!enabled || (event.method !== "Page.windowOpen" && event.method !== "tabs.opened")) return;
  // The extension opened the tab itself, in the background; a browser in front is the user's.
  if (event.params?.quiet) return;
  const input = inputs.get(event.tabId);
  if (!input?.app || BROWSER_BUNDLE.test(input.app) || Date.now() - input.at > AGENT_INPUT_WINDOW_MS) return;
  if (event.method === "tabs.opened") {
    clearTimeout(input.waiting);
    // A tab the user opened there is their own doing.
    if (event.params?.byAgent !== false) guard(input);
    return;
  }
  // The page's own report does not say who caused the opening, but it is the only one of a tab the browser
  // closes at once, for a link to a file it downloads.
  clearTimeout(input.waiting);
  input.waiting = setTimeout(() => guard(input), OPENED_WAIT_MS);
}

function guard(input) {
  if (input.guarding) return;
  input.guarding = true;
  // The browser takes the front once per opening, within moments. One restore undoes it; after that,
  // the browser in front is the user's own choice.
  const check = async (index) => {
    const front = await frontmostApp();
    if (front && BROWSER_BUNDLE.test(front)) {
      cached = { app: null, at: 0 };
      // Only an app that still runs; `open` would launch one the user quit.
      if ((await run("lsappinfo", ["find", `bundleid=${input.app}`])).trim()) await run("open", ["-b", input.app]);
      return;
    }
    // The user's own switch to another app ends the guard too.
    if (front && front !== input.app) return;
    if (index + 1 < CHECK_DELAYS_MS.length) checkLater(index + 1, CHECK_DELAYS_MS[index + 1] - CHECK_DELAYS_MS[index]);
  };
  const checkLater = (index, delayMs) =>
    setTimeout(() => {
      check(index).catch(logFailure("Giving the front back to the user's app"));
    }, delayMs);
  checkLater(0, CHECK_DELAYS_MS[0]);
}

// Browser calls whose input can make a page open a tab.
export function isOpeningInput(method, params) {
  return method === "cdp" && isPressInput(params?.method, params?.params);
}
