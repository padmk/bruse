// Persistent JavaScript session behind the `js` tool. Code runs as the body of an async function in a
// long-lived vm context; top-level declarations are rewritten into context globals (see hoist.mjs) so
// that values such as `const tab = …` survive between calls and can be redeclared.

import { setMaxListeners } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { finished } from "node:stream";
import { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { inspect, types } from "node:util";
import vm from "node:vm";
import { STOPPED_ERROR, abandonPendingCalls, currentCell, mayHear, onStop, refusal, takeSilenced } from "./browser-port.mjs";
import { createCua } from "./cua/index.mjs";
import { hoistTopLevelDeclarations } from "./hoist.mjs";
import { useOutput } from "./cua/output.mjs";

// Text one call may return. MCP clients drop larger results from the model's view (Claude Code saves
// results over 25,000 tokens to a file instead), and a long accessibility tree of a busy page mostly
// costs reading time; values in the REPL stay complete.
const MAX_OUTPUT_CHARS = 30_000;

// Whether code pauses for a fixed second or more.
/** @param {string} code */
const sleepsLong = (code) => [...code.matchAll(/(?:setTimeout\(\s*(?:\w+|\(\)\s*=>\s*\w+\(\w*\))\s*,|waitForTimeout\()\s*([\d_]+)/g)].some(([, ms]) => Number(ms.replaceAll("_", "")) >= 1_000);

// Keep the start and the end, where late fields, errors and browser notifications appear. Count
// offsets across text items only, so images keep their place and a single string can be sliced in JS.
function limitText(items) {
  const total = items.reduce((sum, item) => sum + (item.type === "text" ? item.text.length : 0), 0);
  if (total <= MAX_OUTPUT_CHARS) return items;
  const head = 20_000;
  const tail = total - (MAX_OUTPUT_CHARS - head - 256); // reserve space for the notice
  let offset = 0;
  let from = head;
  let to = tail;
  const gap = { type: "text", text: "" };
  let afterGap = "";
  const kept = [];
  for (const item of items) {
    if (item.type !== "text") {
      kept.push(item);
      continue;
    }
    const start = offset;
    offset += item.text.length;
    if (offset <= head || start >= tail) {
      kept.push(item);
      continue;
    }
    // Prefer a nearby line break. On long lines, leave a split surrogate pair in the omitted part.
    if (start <= head) {
      gap.text = item.text.slice(0, head - start).replace(/\n[^\n]{0,512}$|[\uD800-\uDBFF]$/, "");
      from = start + gap.text.length;
      kept.push(gap);
    }
    if (offset > tail) {
      const suffix = item.text.slice(tail - start).replace(/^[^\n]{0,512}\n|^[\uDC00-\uDFFF]/, "");
      to = offset - suffix.length;
      if (kept.at(-1) === gap) afterGap = suffix;
      else if (suffix) kept.push({ type: "text", text: suffix });
    }
  }
  gap.text += `\n… Output truncated. Omitted slice(${from}, ${to}) of ${total} UTF-16 units. REPL values are complete. On a page, tab.find(text) shows just the part with a text. For a single string s, read the gap in parts with nodeRepl.write(s.slice(${from}, ${Math.min(from + head, to)})).\n${afterGap}`;
  return kept;
}

// An error as the agent sees it: without the frames of this server's own files, which say nothing about the
// agent's code, and with a pointer where the message alone does not tell how to go on.
/** @param {string} stack */
export function errorText(stack) {
  const lines = stack.replace(/^Error: (?=\w*Error: )/, "").split("\n").filter((line) => !/^\s+at .*(node:internal|\/browser\/mcp\/)/.test(line));
  const text = lines.slice(0, 6).join("\n");
  if (/^TypeError: .* is not a function/.test(text)) return `${text}\nawait cua.help("tab") and cua.help("locators") list what there is.`;
  return text;
}

// The type of an image by its first bytes.
/** @param {Buffer} bytes */
function imageType(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  const magic = bytes.toString("latin1", 0, 12);
  if (magic.startsWith("GIF8")) return "image/gif";
  return magic.startsWith("RIFF") && magic.endsWith("WEBP") ? "image/webp" : "image/png";
}

function imagePayload(image, mimeType) {
  // Bytes made in the REPL's context are of its own Uint8Array, so instanceof does not apply.
  if (types.isUint8Array(image)) {
    const bytes = Buffer.from(image);
    return { data: bytes.toString("base64"), mimeType: mimeType ?? imageType(bytes) };
  }
  if (image && typeof image === "object" && image.bytes) return imagePayload(image.bytes, image.mimeType);
  if (typeof image === "string") {
    const dataUrl = image.match(/^data:([^;]+);base64,(.*)$/);
    if (dataUrl) return { data: dataUrl[2], mimeType: dataUrl[1] };
    const path = image.startsWith("file:") ? fileURLToPath(image) : image;
    return imagePayload(readFileSync(path));
  }
  throw new Error("emitImage expects bytes, { bytes, mimeType }, a data URL or a file path");
}

// `require` for cells: relative paths resolve against the directory the server was started in, or
// against this module when that directory is gone (reading it then throws).
function cellRequire() {
  try {
    return createRequire(join(process.cwd(), "repl.js"));
  } catch {
    return createRequire(import.meta.url);
  }
}

// Globals of Node.js that code written for it expects; a vm context starts with the language's own only.
// Timers come separately, tracked per REPL session (see reset).
const NODE_GLOBALS = {
  process, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, fetch: stoppableFetch, Headers, Request, Response, FormData, Blob, File,
  AbortController, AbortSignal, Event, EventTarget, WebSocket, crypto, structuredClone, atob, btoa, performance, queueMicrotask,
  require: cellRequire(),
};

const PAGE_GLOBALS = new Set(["document", "window", "location", "localStorage", "sessionStorage", "getComputedStyle", "scrollTo", "alert"]);
const MAX_STRAY_ERRORS = 5;

const isStopped = () => currentCell.getStore()?.stopped === true;

// How many requests and timers of a call that ended before a stop still get an answer after it (see Cell).
const LEEWAY = 100;

/** What the calls between two stops share. @typedef {{ stopped: boolean, controller: AbortController }} Life */
/** @returns {Life} */
function newLife() {
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  return { stopped: false, controller };
}
/** @param {Life} life */
function endLife(life) {
  life.stopped = true;
  life.controller.abort(new Error(STOPPED_ERROR));
}

// `fetch` for cells: like a browser call, one of a stopped call is not made. One under way is aborted, also
// while its body is read. A response an earlier call only keeps stays readable, like its other variables.
/** @param {Parameters<typeof fetch>[0]} input @param {Parameters<typeof fetch>[1]} [init] @returns {Promise<Response>} */
function stoppableFetch(input, init) {
  const cell = currentCell.getStore();
  const refused = refusal(cell);
  if (refused) return refused;
  const request = input instanceof Request ? input : null;
  const own = init?.signal ?? request?.signal;
  const stop = new AbortController();
  const signal = own ? AbortSignal.any([own, stop.signal]) : stop.signal;
  // Options may be a Request too, whose fields are no properties of its own. Any option given makes `fetch`
  // forget where a Request came from, so that is given as well.
  const given = init ?? (request ? { referrer: request.referrer, referrerPolicy: request.referrerPolicy } : {});
  const options = new Proxy({}, { get: (_, key) => (key === "signal" ? signal : Reflect.get(given, key)) });
  /** @type {WeakRef<Response> | undefined} */
  let received;
  const unwatch = onStop((reason, heard) => {
    const response = received?.deref();
    if (!heard || !response || response.bodyUsed) stop.abort(reason);
  });
  return new Promise((resolve, reject) => {
    const silent = () => cell?.stopped && !cell.ended;
    fetch(input, options).then(
      (response) => {
        received = new WeakRef(response);
        if (response.body instanceof WebReadableStream) finished(response.body, unwatch);
        else unwatch();
        if (!silent()) resolve(response);
      },
      (error) => {
        unwatch();
        if (!silent()) reject(error);
      },
    );
  });
}

export class Repl {
  // Set by reset(), which the constructor and every later REPL reset run.
  /** @type {vm.Context} */
  context;
  /** @type {ReturnType<typeof createCua>} */
  cuaSession;

  constructor() {
    /** @type {string[]} */
    this.strayErrors = [];
    // Whether the agent was told that it need not sleep (once a session).
    this.toldOfSleep = false;
    // Whether the agent was told of code that ended with the last stop.
    this.toldOfStop = false;
    // Shared by all calls since the last stop, which ends the code of each of them.
    this.life = newLife();
    this.reset();
  }

  reset() {
    endLife(this.life);
    this.life = newLife();
    this.cuaSession?.dispose();
    for (const clear of this.timers?.values() ?? []) clear();
    this.cuaSession = createCua();
    // Timers the code scheduled, cleared on reset so that leftover callbacks never run.
    const timers = (this.timers = new Map());
    // Inert timer handle returned when a stopped running call schedules a timer; avoids registering
    // real timers that will never fire while keeping clearTimeout/unref calls safe.
    const inertTimer = Object.freeze({
      ref() { return this; },
      unref() { return this; },
      refresh() { return this; },
      hasRef() { return false; },
      [Symbol.toPrimitive]() { return 0; },
    });
    // A stopped call's code runs no timer callback anymore, which also ends its sleeps for good (but see Cell).
    const track = (start, stop, once) => (callback, ...args) => {
      const cell = currentCell.getStore();
      if (cell?.stopped && !cell.ended) return inertTimer;
      const handle = start((...callbackArgs) => {
        const over = cell?.stopped && !mayHear(cell);
        if (once || over) timers.delete(handle);
        if (over) return stop(handle);
        return callback(...callbackArgs);
      }, ...args);
      timers.set(handle, () => stop(handle));
      return handle;
    };
    const untrack = (stop) => (handle) => {
      timers.delete(handle);
      if (handle !== inertTimer) stop(handle);
    };
    this.items = null;
    let context;
    // Writes from a context that was reset (for example a timed-out cell still running) are dropped.
    const write = (value) => {
      if (context === this.context && !isStopped()) this.pushText(typeof value === "string" ? value : inspect(value, { depth: 6, breakLength: 120 }));
    };
    const nodeRepl = {
      write,
      emitImage: async (image, mimeType) => {
        const { data, mimeType: type } = imagePayload(await image, mimeType);
        if (context === this.context && !isStopped()) this.items?.push({ type: "image", data, mimeType: type });
      },
    };
    const consoleProxy = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((level) => [level, (...args) => write(args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 4 }))).join(" "))]));
    context = this.context = vm.createContext({
      cua: this.cuaSession.cua,
      nodeRepl,
      console: consoleProxy,
      setTimeout: track(setTimeout, clearTimeout, true),
      clearTimeout: untrack(clearTimeout),
      setInterval: track(setInterval, clearInterval, false),
      clearInterval: untrack(clearInterval),
      setImmediate: track(setImmediate, clearImmediate, true),
      clearImmediate: untrack(clearImmediate),
      ...NODE_GLOBALS,
    });
  }

  // Stops the code of the call that is running and what earlier calls left running: at its next browser
  // call, fetch or timer it goes no further, and it writes nothing more. What the calls declared stays.
  stop() {
    endLife(this.life);
    this.life = newLife();
    this.toldOfStop = false;
    // The stopped call may end much later, with its timeout; the next one is not to notice.
    this.items = null;
    useOutput(null);
    this.cuaSession.setDeadline(Infinity);
    // The extension cancels every request in flight, also one an earlier call left running.
    abandonPendingCalls(STOPPED_ERROR);
  }

  // An error nothing in the agent's code handled, such as that of a call it did not await; the agent
  // reads it at the end of the running or the next call.
  /** @param {unknown} error */
  noteStrayError(error) {
    if (this.strayErrors.length >= MAX_STRAY_ERRORS) return;
    const message = error && typeof error === "object" && "message" in error ? error.message : error;
    // An interval left by an earlier call fails at each tick.
    if (message === STOPPED_ERROR && this.toldOfStop) return;
    if (message === STOPPED_ERROR) this.toldOfStop = true;
    this.strayErrors.push(`Code of this or an earlier call failed without being awaited: ${String(message)}`);
  }

  // Adds text to `items`, by default those of the call running now.
  pushText(text, items = this.items) {
    if (!items) return;
    const last = items[items.length - 1];
    if (last?.type === "text") last.text += `\n${text}`;
    else items.push({ type: "text", text });
  }

  // Runs one `js` call and returns MCP content items plus whether it failed. The server sets the timeout.
  // `replyBy` (a Date.now() time) is when the server's wait for the reply runs out, less its grace.
  async run(code, timeoutMs, replyBy = Date.now() + timeoutMs) {
    const output = (this.items = []);
    const session = this.cuaSession;
    if (this.life.stopped) this.life = newLife();
    const { life } = this;
    /** @type {import("./browser-port.mjs").Cell} */
    const cell = { get stopped() { return life.stopped; }, signal: life.controller.signal, ended: false, leeway: LEEWAY };
    session.setDeadline(replyBy);
    useOutput({
      text: (text) => isStopped() || this.pushText(text),
      image: (data, mimeType) => isStopped() || output.push({ type: "image", data, mimeType }),
    });
    let isError = false;
    let timedOut = false;
    let timer;
    try {
      const script = new vm.Script(`(async () => {\n${hoistTopLevelDeclarations(code)}\n})()`, {
        filename: "repl.js",
        lineOffset: -1,
        // Lets code use import("node:fs") and other modules.
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Execution timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      });
      // The vm timeout interrupts synchronous code (e.g. an endless loop before the first await).
      const run = async () => {
        try {
          await script.runInContext(this.context, { timeout: timeoutMs });
        } finally {
          await session.showOwed();
        }
      };
      await Promise.race([currentCell.run(cell, run), timeout]);
    } catch (error) {
      isError = true;
      // Errors thrown in the vm come from another realm, so instanceof Error does not apply.
      const text = typeof error?.stack === "string" ? error.stack : error?.message ?? String(error);
      this.pushText(errorText(text), output);
      const missing = /^ReferenceError: (\w+) is not defined/.exec(text)?.[1];
      if (missing && PAGE_GLOBALS.has(missing)) this.pushText("This code runs in Node.js, not in the page. Page code goes into await tab.evaluate(() => …).", output);
      // Most often a tab from before a restart.
      else if (missing) this.pushText(await session.tabsHint(), output);
      if (error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") timedOut = true;
    } finally {
      // Also when the vm timeout threw before the race began, so the timer does not reject unobserved.
      clearTimeout(timer);
    }
    if (timedOut) {
      endLife(life);
      this.toldOfStop = false;
      if (takeSilenced()) this.pushText("If this call waited for a promise from before the last stopped call: the code behind it no longer runs, so start it again.", output);
    } else cell.ended = true;
    const result = () => ({ content: output.length ? limitText(output) : [{ type: "text", text: "" }], isError, timedOut });
    // Stopped meanwhile: what the REPL holds for its next call is not this one's.
    if (this.items !== output) return result();
    const notifications = [...(await session.takeNotifications()), ...this.strayErrors.splice(0)];
    if (!this.toldOfSleep && sleepsLong(code)) {
      this.toldOfSleep = true;
      notifications.push("This call slept for a fixed time. Reads and evaluate wait for the page's answer by themselves; for anything slower tab.waitFor(text), { gone: text } or { quietMs } returns as soon as it is there.");
    }
    if (notifications.length) this.pushText(`Notifications:\n${notifications.map((n) => `- ${n}`).join("\n")}`, output);
    if (this.items === output) {
      this.items = null;
      useOutput(null);
      session.setDeadline(Infinity);
    }
    return result();
  }
}
