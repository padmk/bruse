// Persistent JavaScript session behind the `js` tool. Code runs as the body of an async function in a
// long-lived vm context; top-level declarations are rewritten into context globals (see hoist.mjs) so
// that values such as `const tab = …` survive between calls and can be redeclared.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import vm from "node:vm";
import { createCua } from "./cua/index.mjs";
import { hoistTopLevelDeclarations } from "./hoist.mjs";
import { useOutput } from "./cua/output.mjs";

// Text one call may return. MCP clients drop larger results from the model's view (Claude Code saves
// results over 25,000 tokens to a file instead), and a long accessibility tree of a busy page mostly
// costs reading time; values in the REPL stay complete.
const MAX_OUTPUT_CHARS = 30_000;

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
  gap.text += `\n… Output truncated. Omitted slice(${from}, ${to}) of ${total} UTF-16 units. REPL values are complete. For a single string s, read the gap in parts with nodeRepl.write(s.slice(${from}, ${Math.min(from + head, to)})).\n${afterGap}`;
  return kept;
}

function imagePayload(image, mimeType) {
  if (image instanceof Uint8Array || Buffer.isBuffer(image)) return { data: Buffer.from(image).toString("base64"), mimeType: mimeType ?? "image/png" };
  if (image && typeof image === "object" && image.bytes) return imagePayload(image.bytes, image.mimeType);
  if (typeof image === "string") {
    const dataUrl = image.match(/^data:([^;]+);base64,(.*)$/);
    if (dataUrl) return { data: dataUrl[2], mimeType: dataUrl[1] };
    const path = image.startsWith("file:") ? fileURLToPath(image) : image;
    const extension = (path.split(".").pop() ?? "").toLowerCase();
    const type = { jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[extension] ?? "image/png";
    return { data: readFileSync(path).toString("base64"), mimeType: type };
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
  process, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, fetch, Headers, Request, Response, FormData, Blob, File,
  AbortController, AbortSignal, Event, EventTarget, WebSocket, crypto, structuredClone, atob, btoa, performance, queueMicrotask,
  require: cellRequire(),
};

export class Repl {
  // Set by reset(), which the constructor and every later REPL reset run.
  /** @type {vm.Context} */
  context;
  /** @type {ReturnType<typeof createCua>} */
  cuaSession;

  constructor() {
    this.reset();
  }

  reset() {
    this.cuaSession?.dispose();
    for (const clear of this.timers?.values() ?? []) clear();
    this.cuaSession = createCua();
    // Timers the code scheduled, cleared on reset so that leftover callbacks never run.
    const timers = (this.timers = new Map());
    const track = (start, stop, once) => (callback, ms, ...args) => {
      const handle = start((...callbackArgs) => {
        if (once) timers.delete(handle);
        return callback(...callbackArgs);
      }, ms, ...args);
      timers.set(handle, () => stop(handle));
      return handle;
    };
    const untrack = (stop) => (handle) => {
      timers.delete(handle);
      stop(handle);
    };
    this.items = null;
    let context;
    // Writes from a context that was reset (for example a timed-out cell still running) are dropped.
    const write = (value) => {
      if (context === this.context) this.pushText(typeof value === "string" ? value : inspect(value, { depth: 6, breakLength: 120 }));
    };
    const nodeRepl = {
      write,
      emitImage: async (image, mimeType) => {
        const { data, mimeType: type } = imagePayload(await image, mimeType);
        if (context === this.context) this.items?.push({ type: "image", data, mimeType: type });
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

  // Adds text to `items`, by default those of the call running now (none after a reset).
  pushText(text, items = this.items) {
    if (!items) return;
    const last = items[items.length - 1];
    if (last?.type === "text") last.text += `\n${text}`;
    else items.push({ type: "text", text });
  }

  // Runs one `js` call and returns MCP content items plus whether it failed. The server sets the timeout.
  // A reset while the call runs ends what the cell's code writes; its own failure and result still go to
  // this call.
  // `replyBy` (a Date.now() time) is when the server's wait for the reply runs out, less its grace.
  async run(code, timeoutMs, replyBy = Date.now() + timeoutMs) {
    const output = (this.items = []);
    const session = this.cuaSession;
    useOutput({
      text: (text) => this.pushText(text),
      image: (data, mimeType) => output.push({ type: "image", data, mimeType }),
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
      await Promise.race([script.runInContext(this.context, { timeout: timeoutMs }), timeout]);
    } catch (error) {
      isError = true;
      // Errors thrown in the vm come from another realm, so instanceof Error does not apply.
      const text = typeof error?.stack === "string" ? error.stack : error?.message ?? String(error);
      this.pushText(text.split("\n").filter((line) => !line.includes("node:internal")).slice(0, 6).join("\n"), output);
      if (/Script execution timed out/.test(text)) timedOut = true;
    } finally {
      // Also when the vm timeout threw before the race began, so the timer does not reject unobserved.
      clearTimeout(timer);
    }
    const notifications = await session.takeNotifications(replyBy);
    if (notifications.length) this.pushText(`Notifications:\n${notifications.map((n) => `- ${n}`).join("\n")}`, output);
    const items = output.length ? limitText(output) : [{ type: "text", text: "" }];
    if (this.items === output) this.items = null;
    useOutput(null);
    // Code that outlived its call could still act; the server replaces this worker when it sees timedOut.
    if (timedOut) this.reset();
    return { content: items, isError, timedOut };
  }
}
