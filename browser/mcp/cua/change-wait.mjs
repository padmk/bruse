// A DOM event only wakes the reader. A change must still be visible in the same AX view.
// Periodic reads cover subframes, shadow trees and values assigned without an event.
import { simplifyTree } from "./ax-tree.mjs";
import { hasText, pageText, textMatcher } from "./find.mjs";

/** @typedef {import("./tab.mjs").Tab} Tab */
const WATCH = `ms => new Promise(resolve => {
  const finish = () => {
    observer.disconnect();
    clearTimeout(timer);
    document.removeEventListener("input", finish, true);
    document.removeEventListener("change", finish, true);
    resolve(true);
  };
  const observer = new MutationObserver(finish);
  const timer = setTimeout(finish, ms);
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  document.addEventListener("input", finish, true);
  document.addEventListener("change", finish, true);
})`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Page timers can be throttled in a background tab. Bound the command independently,
// and limit the rate of expensive reads when a noisy page keeps signalling mutations.
/** @param {Tab} tab @param {number} ms @param {number} minDelay */
async function waitForSignal(tab, ms, minDelay) {
  if (ms <= minDelay) return sleep(ms);
  const start = Date.now();
  // Give the page time to disconnect and return before the command expires.
  const watchMs = ms - 25;
  const send = tab.cdpSender(null, { timeoutMs: ms });
  try {
    await send("Runtime.evaluate", { expression: `(${WATCH})(${watchMs})`, awaitPromise: true, returnByValue: true });
  } catch {
    // Navigation, an open dialog or a throttled timer can interrupt the hint.
    // The following read checks access and reports any lasting failure.
  }
  const rest = minDelay - (Date.now() - start);
  if (rest > 0) await sleep(rest);
}

/**
 * @typedef {Awaited<ReturnType<Tab["readState"]>>} ReadState
 */

// Whether a state shows a page: a navigation during the read leaves its main frame without a loader or nodes.
/** @param {ReadState} state */
export const isReliable = (state) => !state.page || state.page.trees.some((tree) => tree.main && tree.loaderId && tree.nodes.length);

/** @param {Tab} tab @param {number} timeoutMs @param {{ initialState?: ReadState, initialReadMs?: number, observed?: { state: ReadState | null } }} [options] */
export async function waitForChange(tab, timeoutMs, { initialState, initialReadMs = 0, observed } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("timeoutMs must be a positive whole number up to 2147483647");
  const baseline = tab.lastAX;
  if (!baseline) throw new Error("Call getAXState() before waitForChange() to establish the state to compare.");
  const deadline = Date.now() + timeoutMs;
  const timeout = new Error(`No change observed within ${timeoutMs} ms`);
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw timeout;
    return ms;
  };
  let timer;
  const expired = new Promise((_, reject) => (timer = setTimeout(() => reject(timeout), timeoutMs)));
  if (observed && initialState) observed.state = isReliable(initialState) ? initialState : null;
  try {
    let pending = initialState;
    for (let minDelay = 100; ; minDelay = Math.min(600, minDelay * 2)) {
      const start = Date.now();
      remaining();
      let state;
      let readMs;
      if (pending) {
        // The caller already read and checked this unchanged state; wait for a signal before reading again.
        state = pending;
        pending = undefined;
        readMs = initialReadMs;
      } else {
        state = await Promise.race([tab.readState(remaining), expired]);
        remaining();
        if (tab.lastAX !== baseline) {
          if (observed) observed.state = null;
          throw new Error("The accessibility state was read again or the tab closed while waiting. Call getAXState() again.");
        }
        if (observed) observed.state = isReliable(state) ? state : null;
        const text = tab.renderState(state, baseline, true);
        if (text !== null) return text;
        readMs = Date.now() - start;
      }
      // Leave enough time for a final observation near the deadline, based on the last read.
      const reserve = Math.max(50, Math.min(800, Math.ceil(readMs * 1.5)));
      const left = remaining();
      if (left <= reserve) return await expired;
      const delay = Math.min(state.page ? 1200 : 200, left - reserve);
      await Promise.race([state.page ? waitForSignal(tab, delay, minDelay) : sleep(delay), expired]);
    }
  } finally {
    clearTimeout(timer);
  }
}

// How long after an action a text that should go away may take to appear first, such as a chat's Stop button.
const APPEAR_MS = 2_000;
// After this long without `quietMs`, back off slightly further between full snapshots on noisy streams.
const LONG_WAIT_MS = 5_000;

/**
 * What waitFor() waits for; all conditions given must hold.
 * @typedef {object} WaitCondition
 * @property {string | RegExp} [text] on the page
 * @property {string | RegExp} [gone] not on the page
 * @property {number} [quietMs] the page's text has not changed for this long
 */

/**
 * Resolves with any note the agent should know about the wait and the state that satisfied it.
 * @param {Tab} tab
 * @param {WaitCondition} condition
 * @param {number} timeoutMs
 * @returns {Promise<{ note: string | undefined, state: ReadState }>}
 */
export async function waitForCondition(tab, { text, gone, quietMs }, timeoutMs) {
  if (text === undefined && gone === undefined && quietMs === undefined) throw new Error('waitFor needs a condition, e.g. { text: "Saved" }, { gone: "Loading" } or { quietMs: 2000 }');
  if (quietMs !== undefined && !(Number.isFinite(quietMs) && quietMs > 0)) throw new Error("quietMs must be a positive number of milliseconds");
  const present = text === undefined ? null : textMatcher(text);
  const absent = gone === undefined ? null : textMatcher(gone);
  const start = Date.now();
  const deadline = start + timeoutMs;
  const appearUntil = tab.lastActionAt + APPEAR_MS;
  let goneSeen = false;
  let last = null;
  let changedAt = start;
  let unmet = [];
  const remaining = () => Math.max(1, deadline - Date.now());
  const stillWaiting = () => new Error(`Still waiting after ${Date.now() - start} ms: ${unmet.join("; ") || "the page has not answered"}. The page was not acted on; read it, or wait again (a longer wait needs a longer timeout_ms).`);
  for (let minDelay = 100; ; ) {
    const readAt = Date.now();
    const state = await tab.readState(remaining).catch((error) => {
      throw Date.now() >= deadline ? stillWaiting() : error;
    });
    // An open dialog hides the page, and the agent has to answer it.
    if (!state.page) return { note: undefined, state };
    const root = simplifyTree(state.page);
    if (quietMs !== undefined) {
      const now = pageText(root);
      if (now !== last) changedAt = readAt;
      last = now;
    }
    unmet = [];
    if (present && !hasText(root, present)) unmet.push(`${JSON.stringify(String(text))} is not on the page`);
    if (absent) {
      const there = hasText(root, absent);
      goneSeen ||= there;
      if (there) unmet.push(`${JSON.stringify(String(gone))} is still on the page`);
      else if (!goneSeen && Date.now() < appearUntil) unmet.push(`${JSON.stringify(String(gone))} may still appear`);
    }
    if (quietMs !== undefined && Date.now() - changedAt < quietMs) unmet.push(`the page changed ${Date.now() - changedAt} ms ago`);
    if (!unmet.length) {
      const note = absent && !goneSeen ? `${JSON.stringify(String(gone))} was not on the page at any time of this wait. Unless the page was done before, name what it shows while it works.` : undefined;
      return { note, state };
    }
    // The next read needs about as long as this one did.
    const left = deadline - Date.now() - (Date.now() - readAt) * 1.5;
    if (left <= 50) throw stillWaiting();
    await waitForSignal(tab, Math.min(left, quietMs === undefined ? 1200 : 300), Math.min(left, minDelay));
    const maxDelay = quietMs === undefined && Date.now() - start >= LONG_WAIT_MS ? 1_000 : 600;
    minDelay = Math.min(maxDelay, minDelay * 1.5);
  }
}
