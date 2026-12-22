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
 * stays unanswered, as its timers never fire (see repl.mjs). So do the ones it still waits for, unless the
 * call had `ended`: a later call may await a promise from it and then learns that it was cancelled.
 * @typedef {{ readonly stopped: boolean, ended: boolean }} Cell
 */
/** @type {AsyncLocalStorage<Cell>} */
export const currentCell = new AsyncLocalStorage();

/** @type {import("../extension/shared.js").BrowserCall} */
export function callBrowser(method, ...[params = {}]) {
  const cell = currentCell.getStore();
  if (cell?.stopped) return new Promise(() => {});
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
