// A DOM event only wakes the reader. A change must still be visible in the same AX view.
// Periodic reads cover subframes, shadow trees and values assigned without an event.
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

/** @param {Tab} tab @param {number} timeoutMs */
export async function waitForChange(tab, timeoutMs) {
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
  try {
    for (let minDelay = 100; ; minDelay = Math.min(600, minDelay * 2)) {
      const start = Date.now();
      remaining();
      const state = await Promise.race([tab.readState(remaining), expired]);
      remaining();
      if (tab.lastAX !== baseline) throw new Error("The accessibility state was read again or the tab closed while waiting. Call getAXState() again.");
      const text = tab.renderState(state, baseline, true);
      if (text !== null) return text;
      // Leave enough time for a final observation near the deadline, based on the last read.
      const reserve = Math.max(50, Math.min(800, Math.ceil((Date.now() - start) * 1.5)));
      const left = remaining();
      if (left <= reserve) return await expired;
      const delay = Math.min(state.page ? 1200 : 200, left - reserve);
      await Promise.race([state.page ? waitForSignal(tab, delay, minDelay) : sleep(delay), expired]);
    }
  } finally {
    clearTimeout(timer);
  }
}
