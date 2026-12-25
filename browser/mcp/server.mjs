#!/usr/bin/env node
// MCP stdio server with a persistent JavaScript REPL (`js`) whose `cua` global controls the user's
// browser through the extension (see cua/ and browser-link.mjs).

import { Worker } from "node:worker_threads";
import { ignore, isPressInput, logFailure } from "../extension/shared.js";
import { callBrowser, endSession, onBrowserEvent } from "./browser-link.mjs";
import { PRODUCT_NAME, VERSION } from "./config.mjs";
import { beforeInput, isOpeningInput, onEvent as guardFocus } from "./focus-guard.mjs";
import { updateNotice } from "./update-notice.mjs";
import { onLines } from "./lines.mjs";

const SERVER_INFO = { name: PRODUCT_NAME, version: VERSION };

const DEFAULT_TIMEOUT_MS = 30_000;

const JS_DESCRIPTION = `Control the user's browser by running JavaScript in a persistent REPL with the global \`cua\`.
The code runs as Node.js on the user's computer with the user's permissions (files, processes, network).

On the first call, or after js_reset, run exactly one entry call; it also returns the documentation:
- \`const tab = await cua.createBrowserTab("1", url)\` to open a page in a background tab (browser "1" is the connected browser),
- \`await cua.getState()\` only to find tabs the user already has open, then \`const tab = await cua.getTab(tabId)\` to bind one.

Then act by element number from the accessibility state and check the result in the same call, e.g.
\`await tab.click(12); await tab.getAXState();\`. Later getAXState() calls return only changes.
Top-level declarations persist between calls. Use nodeRepl.write(value) to output other values.
If a call says the browser extension did not connect, stop and tell the user; do not do the task another way, such as fetching pages from the REPL.`;

const TOOLS = [
  {
    name: "js",
    description: JS_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "JavaScript to run; top-level await is supported." },
        timeout_ms: { type: "integer", minimum: 1, description: `Execution timeout in milliseconds, default ${DEFAULT_TIMEOUT_MS}.` },
        title: { type: "string", maxLength: 80, description: "Short user-facing description of what the code does." },
      },
      required: ["code"],
      additionalProperties: false,
    },
    // Claude Code shows annotations.title as the tool's name (clients such as T3 Code display it);
    // the top-level MCP `title` it ignores.
    annotations: { title: PRODUCT_NAME, openWorldHint: true },
    // Claude Code otherwise defers MCP tools behind tool search, which costs a model turn before the
    // first browser call.
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: "js_reset",
    description: "Reset the persistent REPL: all bindings are discarded and the next js call starts fresh. Browser tabs stay open.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: `${PRODUCT_NAME} reset` },
  },
];

// Time the worker gets beyond a call's timeout to report on its own before it is terminated.
const TERMINATE_GRACE_MS = 500;
// A reset or stop the worker does not confirm in time (it is busy or stuck) replaces the worker instead.
const RESET_WAIT_MS = 2_000;
// Timers take at most 2^31 - 1 ms and run a longer delay at once, which would end the call as timed out.
const MAX_TIMEOUT_MS = 2 ** 31 - 1 - TERMINATE_GRACE_MS;

// The timeout of a js call from its `timeout_ms` argument; clients may send null for an argument left out.
function callTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1) throw Object.assign(new Error("timeout_ms must be a whole number of milliseconds, 1 or more"), { code: -32602 });
  return Math.min(value, MAX_TIMEOUT_MS);
}

// How long a stopped call waits for the extension to confirm that it cancelled the session's requests in flight.
const CANCEL_WAIT_MS = 3_000;
// What the agent is told about the browser requests of code that was stopped, by whether the extension
// confirmed their cancellation (see requests.js in the extension).
// A press or navigation that reached the page before the cancel stays done, so an action is never said to
// have had no effect.
const REQUESTS_CANCELLED = "the browser requests it was still waiting for were cancelled. An action it had already sent may have taken effect: check the page before repeating it";
const REQUESTS_UNCONFIRMED = "the browser extension did not confirm that its browser requests were cancelled (it is unreachable or older than this server), so one of them may still take effect: check the page before repeating an action";
const STATE_KEPT = "Node.js code it started in modules or other processes may still run. Variables and tabs from earlier calls are kept; cua.listTabs() also lists a tab this call was opening";
const STATE_LOST = "Its variables are gone: bind tabs again with cua.getTab(id), IDs from cua.listTabs()";
/** @typedef {{ confirmed: boolean, kept: boolean }} Stopped whether the extension confirmed the cancel, and whether the REPL kept its state */
/** @param {string} what @param {Stopped} stopped */
const stoppedNote = (what, { confirmed, kept }) => `${what} Its code was stopped, and ${confirmed ? REQUESTS_CANCELLED : REQUESTS_UNCONFIRMED}. ${kept ? STATE_KEPT : `The REPL had to be restarted. ${STATE_LOST}`}.`;

// Has the extension cancel this session's requests in flight of REPLs before generation `current`, the
// replacement's. Resolves with whether it confirmed.
/** @param {number} current */
async function cancelInFlight(current) {
  let timer;
  const confirmed = await Promise.race([
    callBrowser("session.cancel", { before: current }).then(() => true, () => false),
    new Promise((resolve) => (timer = setTimeout(() => resolve(false), CANCEL_WAIT_MS))),
  ]);
  clearTimeout(timer);
  return confirmed;
}
// What a call the client cancelled resolves with; such a call gets no reply.
const CANCELLED = Symbol("cancelled");
// Marks a settle reply produced by an unexpected worker exit (already restarted by worker.on("exit")).
const CRASHED = Symbol("crashed");

// Mouse buttons and keys the REPL's code holds pressed. A worker replaced in the middle of a long press
// would leave them down in the page; the host releases them.
class PressedInput {
  constructor() {
    this.pressed = new Map(); // "tab:mouse:button" or "tab:key:code" -> the press's cdp call
  }

  // Notes a press as it is sent. Returns what to do once the call succeeds: a release forgets its press
  // only then, and only if no newer press of the same key or button came meanwhile, so a release that is
  // cancelled or fails leaves the press to releaseInput.
  note(method, params) {
    const done = () => {};
    if (method !== "cdp") return done;
    const mouse = params?.method === "Input.dispatchMouseEvent";
    if (!mouse && params?.method !== "Input.dispatchKeyEvent") return done;
    const { type, button, code, key } = params.params ?? {};
    const id = mouse ? `${params.tabId}:mouse:${button}` : `${params.tabId}:key:${code ?? key}`;
    if (isPressInput(params.method, params.params)) this.pressed.set(id, params);
    else if (type === (mouse ? "mouseReleased" : "keyUp")) {
      const press = this.pressed.get(id);
      return () => {
        if (this.pressed.get(id) === press) this.pressed.delete(id);
      };
    }
    return done;
  }

  // The presses held now, which the host forgets; release them with releaseInput.
  take() {
    const held = [...this.pressed.values()];
    this.pressed.clear();
    return held;
  }
}

// Releases presses a replaced worker held. The releases carry no generation, so no session.cancel aborts
// them; they are sent after the worker's requests were cancelled, so a press it still had in flight
// cannot land after its release.
/** @param {ReturnType<PressedInput["take"]>} held */
function releaseInput(held) {
  // Newest first, so a chord's key goes up before its modifiers.
  for (const { tabId, sessionId, method, params } of held.reverse()) {
    const { key, code, windowsVirtualKeyCode, modifiers } = params;
    const release = method === "Input.dispatchMouseEvent" ? { ...params, type: "mouseReleased", clickCount: 1, buttons: 0, force: 0 } : { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers };
    callBrowser("cdp", { tabId, sessionId, method, params: release }).catch(ignore("a tab that is gone holds no input"));
  }
}

// Hosts the REPL worker and relays its browser calls and events through this thread's browser link.
// A call that times out or is cancelled is stopped inside the worker, which keeps the REPL's state (see
// repl.mjs); a worker that does not answer, busy in the call's code, is replaced.
class ReplHost {
  // Set by start(), which the constructor and every replacement run.
  /** @type {Worker} */
  worker;

  constructor() {
    this.nextId = 1;
    this.generation = 0; // of the current worker, moved on by each reset; its requests carry it (see requests.js in the extension)
    this.pending = new Map();
    this.runId = null; // request id of the js call the worker is running
    this.relayedGeneration = 0; // the generation of the latest browser call relayed
    this.lastExitCancel = Promise.resolve(true); // confirmation of cancelInFlight from the latest unexpected worker exit
    this.pressed = new PressedInput();
    onBrowserEvent((event) => {
      guardFocus(event);
      this.worker.postMessage({ type: "browser-event", event });
    });
    this.start();
  }

  start() {
    // The server's standard output carries the MCP protocol, so what REPL code or a module it loads prints
    // there (process.stdout) goes to the server's log instead.
    ++this.generation;
    const worker = (this.worker = new Worker(new URL("./repl-worker.mjs", import.meta.url), { stderr: false, stdout: true }));
    worker.stdout.pipe(process.stderr, { end: false });
    let failure = null;
    worker.on("message", (message) => {
      // A call gets the generation current when it arrives: a reset (see reset()) answers after the calls
      // the worker sent before it, and moves the generation on for those it sends afterwards.
      if (message.type === "browser-call") {
        this.relay(worker, this.generation, message).catch(logFailure("Relaying a browser call"));
        return;
      }
      this.pending.get(message.id)?.resolve(message.result);
      this.pending.delete(message.id);
    });
    worker.on("error", (error) => {
      failure = error;
      process.stderr.write(`[browser-control] REPL worker failed: ${error instanceof Error ? error.stack : error}\n`);
    });
    // A worker that dies on its own (not replaced) fails its pending calls and is started again.
    worker.on("exit", () => {
      if (worker !== this.worker) return;
      const reason = failure?.message ?? "it exited";
      const entries = [...this.pending.values()];
      this.pending.clear();
      // Cancel request timeouts immediately so cancelInFlight (up to 3 s) never races settle's 2 s wait.
      for (const entry of entries) entry.stopTimer();
      const held = this.pressed.take();
      this.start();
      const cancelled = (this.lastExitCancel = cancelInFlight(this.generation).then((confirmed) => {
        releaseInput(held);
        return confirmed;
      }));
      cancelled.then((confirmed) => {
        for (const entry of entries) {
          if (entry.type === "run") {
            entry.resolve({ content: [{ type: "text", text: `The REPL crashed (${reason}) and was started again; ${confirmed ? REQUESTS_CANCELLED : REQUESTS_UNCONFIRMED}. ${STATE_LOST}.` }], isError: true });
          } else {
            entry.resolve({ [CRASHED]: true, confirmed });
          }
        }
      }, logFailure("Cancelling the browser requests of a crashed REPL"));
    });
  }

  async relay(worker, generation, { callId, method, params }) {
    // A replaced worker may still be running until it is terminated, and a reset worker's code from before
    // the reset may still be waiting here; neither reaches anything anymore.
    const current = () => worker === this.worker && generation === this.generation;
    if (!current()) return;
    let reply;
    this.relayedGeneration = generation;
    try {
      if (isOpeningInput(method, params)) {
        await beforeInput(params.tabId);
        // The REPL may have been replaced or reset meanwhile; its input must not arrive after that.
        if (!current()) return;
      }
      const released = this.pressed.note(method, params);
      reply = { type: "browser-reply", callId, result: await callBrowser(method, params, { wanted: current, generation }) };
      if (current()) released();
    } catch (error) {
      reply = { type: "browser-reply", callId, error: error?.message ?? String(error) };
    }
    if (current()) worker.postMessage(reply);
  }

  // Replaces the worker and has the extension cancel the browser requests the old one left in flight.
  // `confirmed` resolves with whether the extension did, `terminated` once the old worker's code ended,
  // which takes as long as a child process it waits for.
  replace() {
    const old = this.worker;
    for (const entry of this.pending.values()) entry.stopTimer();
    this.pending.clear();
    const held = this.pressed.take();
    this.start();
    const confirmed = cancelInFlight(this.generation).then((answer) => {
      releaseInput(held);
      return answer;
    });
    return { confirmed, terminated: old.terminate() };
  }

  // Replaces the worker and waits for the end of the old one. Resolves as `confirmed` does.
  async restart() {
    const { confirmed, terminated } = this.replace();
    await terminated;
    return confirmed;
  }

  // Waits for the worker's answer, or `waitMs` (undefined when it does not answer in time).
  request(message, waitMs) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = waitMs ? setTimeout(() => (this.pending.delete(id), resolve(undefined)), waitMs) : undefined;
      this.pending.set(id, {
        type: message.type,
        stopTimer: () => clearTimeout(timer),
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
      });
      if (message.type === "run") this.runId = id;
      this.worker.postMessage({ ...message, id });
    });
  }

  // Resolves with the call's result, or with { cancelled: how it was stopped } when cancelRun() ended it.
  // The code of a call that timed out or was cancelled is stopped and its browser requests cancelled, so
  // nothing of it reaches the browser anymore.
  async run(code, timeoutMs) {
    // `replyBy` is when this call stops waiting less the grace; the worker's own waits end by then.
    const worker = this.worker;
    const result = await this.request({ type: "run", code, timeoutMs, replyBy: Date.now() + timeoutMs }, timeoutMs + TERMINATE_GRACE_MS);
    this.runId = null;
    if (result === CANCELLED) {
      const stopped = this.worker === worker ? await this.stop() : { confirmed: await this.lastExitCancel, kept: false };
      return { cancelled: stopped };
    }
    if (result !== undefined && !result.timedOut) return result;
    const stopped = this.worker === worker ? await this.stop() : { confirmed: await this.lastExitCancel, kept: false };
    const content = result?.content ?? [{ type: "text", text: `Execution timed out after ${timeoutMs} ms` }];
    return { content: [...content, { type: "text", text: stoppedNote("The call timed out.", stopped) }], isError: true };
  }

  // Stops the code of the call that timed out or was cancelled.
  /** @returns {Promise<Stopped>} */
  async stop() {
    return this.settle({ type: "stop" });
  }

  // Ends the js call that is running, if any, without waiting for its code.
  cancelRun() {
    const entry = this.pending.get(this.runId);
    this.pending.delete(this.runId);
    entry?.resolve(CANCELLED);
  }

  async reset() {
    return (await this.settle({ type: "reset" })).confirmed;
  }

  // Has the worker stop the running call's code, or all code with the REPL's state (a reset); a worker
  // that does not confirm in time is replaced. As after a replacement, the extension cancels the browser
  // requests of that code still in flight, and the keys and mouse buttons it held are released. Resolves
  // with whether the extension confirmed the cancel (true when no request was sent since the last one) and
  // whether the worker was kept.
  /** @param {{ type: "stop" | "reset" }} message @returns {Promise<Stopped>} */
  async settle(message) {
    const reply = await this.request(message, RESET_WAIT_MS);
    if (reply === undefined) return { confirmed: await this.restart(), kept: false };
    if (reply && typeof reply === "object" && CRASHED in reply) return { confirmed: reply.confirmed, kept: false };
    const used = this.relayedGeneration === this.generation;
    const held = this.pressed.take();
    ++this.generation;
    const confirmed = used ? await cancelInFlight(this.generation) : true;
    releaseInput(held);
    return { confirmed, kept: true };
  }
}

const repl = new ReplHost();
// Calls share one REPL and one output sink, so they run one at a time.
let queue = Promise.resolve();

function serialized(task) {
  const result = queue.then(task, task);
  queue = result.catch(ignore("the task's caller gets its failure; the queue only keeps the order"));
  return result;
}

// The js calls that wait for their turn or run, by request id, so that the client can cancel them
// (notifications/cancelled, sent when the user interrupts the agent): a waiting call is skipped, and a
// running one is stopped at once instead of acting on pages until its code or timeout ends.
const jsCalls = new Map(); // request id -> { cancelled, running }
// Set when a call was cancelled, until the next call has told the agent: the note to add on what became of
// its browser requests and of the REPL's state.
/** @type {string | null} */
let pendingCancelNote = null;

function cancelCall(requestId) {
  const call = jsCalls.get(requestId);
  if (!call || call.cancelled) return;
  call.cancelled = true;
  if (call.running) repl.cancelRun();
}

async function runJs(call, code, timeoutMs) {
  if (call.cancelled) return CANCELLED;
  call.running = true;
  const result = await repl.run(code, timeoutMs);
  if ("cancelled" in result) {
    pendingCancelNote = stoppedNote("The previous call was cancelled.", result.cancelled);
    return CANCELLED;
  }
  // Cancelled after its code finished: its result is dropped, but nothing of it was stopped.
  if (call.cancelled) return CANCELLED;
  const notes = [pendingCancelNote, updateNotice()].filter(Boolean);
  pendingCancelNote = null;
  return notes.length ? { ...result, content: [...result.content, ...notes.map((text) => ({ type: "text", text }))] } : result;
}

/** @returns {Promise<unknown>} */
async function handle(message) {
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: "Browser automation through the js tool's cua API. To open a page, start with cua.createBrowserTab(\"1\", url); cua.getState() lists the tabs the user already has open.",
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const { name, arguments: args = {} } = message.params ?? {};
      if (name === "js") {
        const timeoutMs = callTimeout(args.timeout_ms);
        const call = { cancelled: false, running: false };
        jsCalls.set(message.id, call);
        return serialized(() => runJs(call, String(args.code ?? ""), timeoutMs)).finally(() => jsCalls.delete(message.id));
      }
      if (name === "js_reset") {
        return serialized(async () => {
          const confirmed = await repl.reset();
          pendingCancelNote = null;
          return { content: [{ type: "text", text: confirmed ? "The REPL was reset." : `The REPL was reset, but ${REQUESTS_UNCONFIRMED}.` }] };
        });
      }
      throw Object.assign(new Error(`Unknown tool ${name}`), { code: -32602 });
    }
    default:
      throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 });
  }
}

onLines(
  process.stdin,
  (line) => {
    answer(line).catch(logFailure("Answering an MCP message"));
  },
  // The client closed the session: close this session's unmarked agent tabs, then exit.
  shutDown,
);

// Answers one line of the MCP stream; a request gets its reply, a notification none.
async function answer(line) {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  if (message.id === undefined) {
    if (message.method === "notifications/cancelled") cancelCall(message.params?.requestId);
    return;
  }
  try {
    const result = await handle(message);
    if (result === CANCELLED) return;
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: error.code ?? -32603, message: error.message } })}\n`);
  }
}

// Clients may also stop the server with a signal; the session's tabs are cleaned up the same way.
let shuttingDown = false;
function shutDown() {
  if (shuttingDown) return;
  shuttingDown = true;
  // The session's code stops first, so that it neither acts after the end nor leaves a key or button held.
  (repl.relayedGeneration ? repl.replace().confirmed : Promise.resolve())
    .then(endSession)
    .catch(logFailure("Ending the session"))
    .finally(() => process.exit(0));
}
process.on("SIGTERM", shutDown);
process.on("SIGHUP", shutDown);
