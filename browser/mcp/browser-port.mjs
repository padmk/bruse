// Browser access for code running in the REPL worker. The connection to the browser lives in the
// server's main thread (browser-link.mjs), so replacing the worker never drops it; calls and events
// cross the thread boundary as messages.

import { AsyncLocalStorage } from "node:async_hooks";
import { parentPort as threadPort, workerData } from "node:worker_threads";

if (!threadPort) throw new Error("browser-port.mjs runs in the REPL worker thread");
const parentPort = threadPort;

export const sessionId = workerData.sessionId;

const pending = new Map(); // call id -> { resolve, reject }
const eventListeners = new Set();
let nextId = 1;

parentPort.on("message", (message) => {
  if (message.type === "browser-reply") {
    const call = pending.get(message.callId);
    pending.delete(message.callId);
    if (message.error !== undefined) call?.reject(new Error(message.error));
    else call?.resolve(message.result);
  } else if (message.type === "browser-event") {
    for (const listener of eventListeners) listener(message.event);
  }
});

/**
 * One `js` call as its code sees it. Once `stopped`, its code gets no further: each browser call it makes
 * stays unanswered, as its timers never fire (see repl.mjs), and so do the ones it still waits for.
 * A call that had `ended` may have left a promise that a later one awaits, which has to learn that it was
 * cancelled: its browser calls and requests fail and its timers still fire, `leeway` times in all, so that
 * the code gets to its end. Then it gets no further either, which ends code that never would.
 * @typedef {{ readonly stopped: boolean, readonly signal: AbortSignal, ended: boolean, leeway: number }} Cell
 */
/** @type {AsyncLocalStorage<Cell>} */
export const currentCell = new AsyncLocalStorage();

export const STOPPED_ERROR = "This request was cancelled when a js call was stopped";

let silenced = false;
/** Whether code left by an earlier call was cut off for good since this was last asked. */
export function takeSilenced() {
  const was = silenced;
  silenced = false;
  return was;
}

/**
 * Whether a stopped call's code is still to hear of what it asks for.
 * @param {Cell} cell
 */
export function mayHear(cell) {
  if (cell.ended && cell.leeway-- > 0) return true;
  if (cell.ended) silenced = true;
  return false;
}

/**
 * Calls `listener` when the running code's call is stopped, saying whether the code is to hear of it.
 * Returns a function that ends the watch.
 * @param {(reason: Error, heard: boolean) => void} listener
 * @returns {() => void}
 */
export function onStop(listener) {
  const cell = currentCell.getStore();
  if (!cell) return () => {};
  const stopped = () => listener(cell.signal.reason, cell.ended);
  cell.signal.addEventListener("abort", stopped, { once: true });
  return () => cell.signal.removeEventListener("abort", stopped);
}

/**
 * What a request of a stopped call gets instead of an answer; null while the call may go on.
 * @param {Cell | undefined} cell
 * @returns {Promise<never> | null}
 */
export function refusal(cell) {
  if (!cell?.stopped) return null;
  return mayHear(cell) ? Promise.reject(new Error(STOPPED_ERROR)) : new Promise(() => {});
}

/** @type {import("../extension/shared.js").BrowserCall} */
export function callBrowser(method, ...[params = {}]) {
  const cell = currentCell.getStore();
  const refused = refusal(cell);
  if (refused) return refused;
  return new Promise((settle, fail) => {
    const silent = () => cell?.stopped && !cell.ended;
    const resolve = (result) => silent() || settle(result);
    const reject = (error) => silent() || fail(error);
    const callId = nextId++;
    pending.set(callId, { resolve, reject });
    parentPort.postMessage({ type: "browser-call", callId, method, params });
  });
}

// Ends the calls still waiting for an answer, which a stop or reset of the REPL keeps the server from passing
// on, so nothing of the code before it waits for ever (but that of a stopped call, see callBrowser).
/** @param {string} reason */
export function abandonPendingCalls(reason) {
  for (const { reject } of pending.values()) reject(new Error(reason));
  pending.clear();
}

export function onBrowserEvent(listener) {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}
