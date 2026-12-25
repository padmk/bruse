import { installPairingHost } from "../installer/native-host.mjs";
// What the end-to-end tests run against, kept apart from any Bruse installation on this machine: a copy of
// browser/ whose hub listens on a free port, Chromium with that copy's extension in a temporary profile,
// MCP servers (agent sessions) with their own state directory, and local test sites.

import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ignore } from "../browser/extension/shared.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {() => any} condition @param {{ timeoutMs?: number, intervalMs?: number, message?: string | (() => string) }} [options] */
export const until = async (condition, { timeoutMs = 20_000, intervalMs = 100, message = "condition" } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${typeof message === "function" ? message() : message}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
};

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `bruse-test-${prefix}-`));
}

// Directories made by tempDir; tests delete only these.
function removeTemp(path) {
  if (!path.startsWith(tmpdir()) || !path.includes("bruse-test-")) return;
  rmSync(path, { recursive: true, force: true });
}

// The TCP port a listening server got.
export function listeningPort(server) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The server is not listening on a TCP port");
  return address.port;
}

export async function freePort() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = listeningPort(server);
  server.close();
  return port;
}

// Chrome for Testing or Playwright's Chromium; branded Chrome does not load unpacked extensions this way.
function findChromium() {
  if (process.env.BRUSE_TEST_CHROME) return process.env.BRUSE_TEST_CHROME;
  const cache = platform() === "darwin" ? join(homedir(), "Library", "Caches", "ms-playwright") : join(homedir(), ".cache", "ms-playwright");
  const candidates = [
    ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-linux64", "chrome"],
    ["chrome-linux-arm64", "chrome"],
    ["chrome-linux", "chrome"],
  ];
  const versions = existsSync(cache) ? readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)) : [];
  versions.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const version of versions) {
    for (const parts of candidates) {
      const path = join(cache, version, ...parts);
      if (existsSync(path)) return path;
    }
  }
  return null;
}

// Replaces the value of `const name = …;` in a file of the copy.
function setConstant(file, name, value) {
  const source = readFileSync(file, "utf8");
  const changed = source.replace(new RegExp(`(const ${name} = )[^;]+;`), `$1${value};`);
  if (changed === source) throw new Error(`${name} not found in ${file}`);
  writeFileSync(file, changed);
}

// A copy of browser/ whose extension and servers use `port` for the hub. `absentSessionGraceMs`
// shortens how long the extension waits before it ends a session the hub no longer reports.
/** @param {number} port @param {{ absentSessionGraceMs?: number }} [options] */
export function browserCopy(port, { absentSessionGraceMs } = {}) {
  const dir = tempDir("browser");
  cpSync(join(root, "browser"), join(dir, "browser"), { recursive: true, filter: (path) => !path.endsWith(".DS_Store") });
  setConstant(join(dir, "browser", "extension", "shared.js"), "HUB_PORT", port);
  if (absentSessionGraceMs !== undefined) setConstant(join(dir, "browser", "extension", "sessions.js"), "ABSENT_SESSION_GRACE_MS", absentSessionGraceMs);
  return {
    dir,
    browserDir: join(dir, "browser"),
    extensionDir: join(dir, "browser", "extension"),
    serverPath: join(dir, "browser", "mcp", "server.mjs"),
    remove: () => removeTemp(dir),
  };
}

// A minimal Chrome DevTools Protocol client over the browser's WebSocket.
async function connectCdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error(`CDP connection to ${url} failed`)), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry?.timer);
      if (message.error) entry?.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry?.resolve(message.result);
    } else for (const listener of listeners) listener(message);
  });
  socket.addEventListener("close", () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${entry.method}: CDP connection closed`));
    }
    pending.clear();
  });
  return {
    send(method, params = {}, sessionId) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method}: no CDP reply within 30 s`));
        }, 30_000);
        pending.set(id, { resolve, reject, method, timer });
      });
    },
    on: (listener) => listeners.add(listener),
    close: () => socket.close(),
  };
}

// Headless Chromium with the extension from `extensionDir` loaded, in a fresh profile with Developer mode on
// (without it Chromium disables an unpacked extension that reloads itself).
/** @param {string} extensionDir @param {{ pairing?: { browserDir: string, stateDir?: string } }} [options] */
export async function launchBrowser(extensionDir, { pairing } = {}) {
  const executable = findChromium();
  if (!executable) throw new Error("No Chromium for tests found; install one with `npx playwright install chromium` or set BRUSE_TEST_CHROME");
  const profile = tempDir("profile");
  // Downloads go to the profile, not the user's Downloads folder.
  const downloads = join(profile, "Downloads");
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }));
  if (pairing) await installPairingHost({ ...pairing, node: process.execPath, dataDirs: [profile], launcher: join(profile, "pairing-host") });
  const args = [
    "--headless=new",
    "--enable-unsafe-extension-debugging",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    // Keeps a run with a temporary HOME from opening the "Keychain Not Found" dialog.
    "--use-mock-keychain",
    "--no-default-browser-check",
    "--disable-features=DialMediaRouteProvider,MacAppCodeSignClone",
    ...(platform() === "linux" ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
  const exited = once(child, "exit");
  let cdp = null;
  const stop = async () => {
    cdp?.send("Browser.close").catch(ignore("the browser closes its connection while it exits; the process exit is what stop waits for"));
    cdp?.close();
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    if (child.exitCode === null && child.signalCode === null) await exited;
    clearTimeout(timer);
    removeTemp(profile);
  };
  try {
    return await prepare();
  } catch (error) {
    await stop();
    throw error;
  }

  async function prepare() {
    const portFile = join(profile, "DevToolsActivePort");
    // The browser may be caught writing the file, before its second line (the path).
    const [port, path] = await until(() => {
      const lines = existsSync(portFile) ? readFileSync(portFile, "utf8").trim().split("\n") : [];
      return lines.length >= 2 && lines;
    }, {
      timeoutMs: 60_000,
      message: () => `Chromium to start (${stderr.slice(-500)})`,
    });
    cdp = await connectCdp(`ws://127.0.0.1:${port}${path}`);

    await inPage("chrome://extensions", "chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })");
    const { id: extensionId } = await cdp.send("Extensions.loadUnpacked", { path: extensionDir });

    const popupUrl = `chrome-extension://${extensionId}/popup.html`;
    return {
      cdp,
      extensionId,
      downloads,
      // Pages (not extension or internal targets) open in the browser.
      async pages() {
        const { targetInfos } = await cdp.send("Target.getTargets");
        return targetInfos.filter((target) => target.type === "page" && !target.url.startsWith("chrome"));
      },
      inPage,
      // The extension's popup page, opened as a tab.
      openPopup: () => openPage(popupUrl),
      // Runs an expression in the popup page, the way the user's clicks there change settings. The
      // expression may await and import the extension's modules.
      inPopup: (expression) => inPage(popupUrl, expression),
      // A DevTools connection to the extension's service worker: `evaluate(expression)` runs an expression
      // there and resolves with its value (awaiting a promise); `close()` ends the connection.
      async worker() {
        const { targetInfos } = await cdp.send("Target.getTargets");
        const target = targetInfos.find((info) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId}/`));
        const { sessionId, evaluate } = await attach(target.targetId);
        return { evaluate, close: () => cdp.send("Target.detachFromTarget", { sessionId }) };
      },
      close: stop,
    };
  }

  // Attaches to a target: `evaluate(expression)` resolves with the expression's value (awaiting a promise).
  async function attach(targetId) {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    return {
      targetId,
      sessionId,
      async evaluate(expression) {
        const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
    };
  }

  async function openPage(url) {
    const { targetId } = await cdp.send("Target.createTarget", { url });
    const page = await attach(targetId);
    // A new tab starts with a loaded about:blank document; wait for the page itself.
    await until(() => page.evaluate('location.protocol !== "about:" && document.readyState === "complete"'), { message: `${url} to load` });
    return page;
  }

  // Runs an expression, which may await, in a new tab at `url` and closes the tab.
  async function inPage(url, expression) {
    const { targetId, evaluate } = await openPage(url);
    try {
      return await evaluate(`(async () => (${expression}))()`);
    } finally {
      await cdp.send("Target.closeTarget", { targetId });
    }
  }
}

// An agent session: the MCP server over stdio, with the js tool as `js(code)` and `json(code)`.
/** @param {string} serverPath @param {{ stateDir?: string, env?: NodeJS.ProcessEnv }} [options] */
export async function startSession(serverPath, { stateDir, env = {} } = {}) {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, BROWSER_CONTROL_STATE_DIR: stateDir, BRUSE_NO_FOCUS_GUARD: "1", ...env },
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-8000)));
  const exited = once(child, "exit");
  const pending = new Map();
  let nextId = 1;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  }).on("close", () => {
    // Cancelled MCP calls have no reply. Once stdout closes their deadlines serve no purpose.
    for (const finish of pending.values()) finish();
  });
  const request = (method, params = {}, timeoutMs = 120_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`No reply to ${method} within ${timeoutMs} ms. Server stderr:\n${stderr}`));
      }, timeoutMs);
      pending.set(id, (message) => {
        clearTimeout(timer);
        pending.delete(id);
        if (message) resolve(message);
        else reject(new Error(`Server closed before replying to ${method}. Server stderr:\n${stderr}`));
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  // Runs a cell; resolves with its text output, rejects with it when the cell failed.
  const js = async (code, timeoutMs) => {
    const reply = await request("tools/call", { name: "js", arguments: { code } }, timeoutMs);
    const text = (reply.result?.content ?? [])
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    if (reply.error || reply.result?.isError) throw Object.assign(new Error(text || JSON.stringify(reply.error)), { output: text });
    return text;
  };
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bruse-tests", version: "0" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  return {
    request,
    // The id the next request() gets, so that a test can name it in a notification.
    get nextRequestId() {
      return nextId;
    },
    write: (/** @type {string} */ text) => child.stdin.write(text),
    notify: (method, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`),
    js,
    // The value of an expression, which may await, in the REPL.
    json: async (/** @type {string} */ code) => lastJson(await js(`nodeRepl.write(JSON.stringify(await (${code})));`)),
    // Ends the session the way an MCP client does, by closing stdin; the server closes its tabs and exits.
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      if (child.exitCode === null && child.signalCode === null) await exited;
      clearTimeout(timer);
    },
    kill: () => child.kill("SIGKILL"),
  };
}

// The value a cell printed with nodeRepl.write(JSON.stringify(value)).
export function lastJson(text) {
  const lines = text.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // Not the JSON line; an earlier one may be.
    }
  }
  throw new Error(`No JSON in output:\n${text}`);
}

// A connection to the hub the way a peer MCP server makes it (mutual authentication with the token in
// `stateDir`), for sending requests to the extension directly: `call(method, params)` resolves with the
// result or rejects with the error. It names its session with a hello unless `hello` is false.
/** @param {number} port @param {string} stateDir @param {{ sessionId?: string, hello?: boolean }} [options] */
export async function hubClient(port, stateDir, { sessionId = randomUUID(), hello = true } = {}) {
  const token = readFileSync(join(stateDir, "hub-token"), "utf8").trim();
  const hmac = (message) => createHmac("sha256", token).update(message).digest("hex");
  const socket = new WebSocket(`ws://127.0.0.1:${port}/client`);
  const nonce = randomBytes(32).toString("hex");
  const pending = new Map();
  let nextId = 1;
  await new Promise((resolve, reject) => {
    let hubNonce = null;
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === "challenge") {
        hubNonce = message.nonce;
        socket.send(JSON.stringify({ type: "auth", nonce, mac: hmac(`client:${hubNonce}:${nonce}`) }));
      } else if (message.type === "auth-ok") {
        if (message.mac === hmac(`hub:${nonce}:${hubNonce}`)) resolve(undefined);
        else reject(new Error("The hub did not prove the token"));
      } else if (message.id !== undefined) {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    });
    socket.addEventListener("close", () => reject(new Error("The hub closed the connection")));
  });
  if (hello) socket.send(JSON.stringify({ type: "hello", sessionId }));
  return {
    sessionId,
    // `generation` marks the request as one of that REPL generation, which session.cancel can abort.
    call: (method, params = {}, /** @type {{ generation?: number }} */ { generation } = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method}: no hub reply within 30 s`));
        }, 30_000);
        pending.set(id, (reply) => {
          clearTimeout(timer);
          if (reply.error) reject(Object.assign(new Error(reply.error), { code: reply.code }));
          else resolve(reply.result);
        });
        socket.send(JSON.stringify({ id, method, params, ...(generation === undefined ? {} : { generation }) }));
      }),
    close: () => socket.close(),
  };
}

// One masked WebSocket frame, the way a client sends it: final unless `fin` is false; `rsv` sets reserved bits.
export function frame(opcode, payload, { fin = true, rsv = 0 } = {}) {
  if (payload.length >= 65536) throw new Error("frame too long");
  const mask = randomBytes(4);
  const offset = payload.length < 126 ? 2 : 4;
  const out = Buffer.alloc(offset + 4 + payload.length);
  out[0] = (fin ? 0x80 : 0) | rsv | opcode;
  out[1] = 0x80 | (offset === 2 ? payload.length : 126);
  if (offset === 4) out.writeUInt16BE(payload.length, 2);
  mask.copy(out, offset);
  for (let i = 0; i < payload.length; i++) out[offset + 4 + i] = payload[i] ^ mask[i % 4];
  return out;
}

// Asks the hub for a WebSocket: resolves with the raw `socket` and its first bytes, or the `status` of a refusal.
export function upgrade(port, path, origin, host) {
  return new Promise((resolve, reject) => {
    const headers = { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") };
    if (origin) headers.Origin = origin;
    if (host) headers.Host = host;
    const req = http.request({ host: "127.0.0.1", port, path, headers });
    req.on("upgrade", (_response, socket, head) => resolve({ socket, head }));
    req.on("response", (response) => {
      response.resume();
      resolve({ status: response.statusCode });
    });
    req.on("error", reject);
    req.end();
  });
}

// A WebSocket connection to the hub that speaks frames directly: `messages` holds the hub's messages parsed,
// `next(matches)` waits for the next (matching) one.
export async function rawPeer(port, path, origin) {
  const result = await upgrade(port, path, origin);
  if (!result.socket) throw new Error(`upgrade of ${path} rejected: ${result.status}`);
  const { socket } = result;
  /** @type {{ type?: string }[]} */
  const messages = [];
  const peer = { socket, messages, closed: false, send: (value) => socket.write(frame(0x1, Buffer.from(JSON.stringify(value)))), destroy: () => socket.destroy() };
  let data = result.head;
  let taken = 0;
  const parseFrames = () => {
    while (data.length >= 2) {
      let length = data[1] & 127;
      let offset = 2;
      if (length === 126) {
        if (data.length < 4) return;
        length = data.readUInt16BE(2);
        offset = 4;
      }
      if (data.length < offset + length) return;
      if ((data[0] & 0x0f) === 0x1) peer.messages.push(JSON.parse(data.subarray(offset, offset + length).toString()));
      data = data.subarray(offset + length);
    }
  };
  socket.on("data", (chunk) => {
    data = Buffer.concat([data, chunk]);
    parseFrames();
  });
  socket.on("close", () => (peer.closed = true));
  socket.on("error", ignore("a reset ends the peer, which the test reads from closed"));
  parseFrames();
  peer.next = async (matches = () => true) => {
    const message = await until(() => peer.messages.slice(taken).find(matches), { message: `a message on ${path}` });
    taken = peer.messages.indexOf(message) + 1;
    return message;
  };
  return peer;
}

// A local site serving `routes` ({ "/path": html string or (req, res) => void }) on 127.0.0.1 or localhost.
async function startSite(routes, host = "127.0.0.1") {
  const server = http.createServer((req, res) => {
    const route = routes[new URL(req.url ?? "", "http://x").pathname];
    if (typeof route === "function") return route(req, res);
    if (route === undefined) return res.writeHead(404).end("not found");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(route);
  });
  server.listen(0, host);
  await once(server, "listening");
  return { origin: `http://${host}:${listeningPort(server)}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

// The number of the element that a tree's line with `text` starts with.
export function elementNumber(tree, text) {
  const line = tree.split("\n").find((s) => s.includes(text) && /\d+/.test(s));
  if (!line) throw new Error(`Missing ${text} in ${tree}`);
  return Number(line.match(/\d+/)[0]);
}

let holdCount = 0;

// Everything one test file needs: a browser copy on a free port, Chromium with its extension, a state
// directory, and a way to start sessions. Call `close()` in after(). `options` go to browserCopy.
export async function startEnvironment(options = {}) {
  const port = await freePort();
  const copy = browserCopy(port, options);
  const stateDir = tempDir("state");
  const browser = await launchBrowser(copy.extensionDir, { pairing: { browserDir: copy.browserDir, stateDir } });
  const sessions = [];
  const sites = [];
  return {
    port,
    copy,
    stateDir,
    browser,
    async session(options = {}) {
      const session = await startSession(copy.serverPath, { stateDir, ...options });
      sessions.push(session);
      return session;
    },
    // Starts a local site (see startSite), which close() ends.
    async site(routes, host) {
      const site = await startSite(routes, host);
      sites.push(site);
      return site;
    },
    inPopup: browser.inPopup,
    worker: browser.worker,
    // The tab at `url`, once the extension's tabs API lists it.
    tabOf: (url) => until(() => browser.inPopup(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url === ${JSON.stringify(url)}))`), { message: `${url} in the tabs API` }),
    // A tab the user opens, in a window of its own when `newWindow`.
    async userTab(url, newWindow = false) {
      await browser.cdp.send("Target.createTarget", { url, newWindow });
      return this.tabOf(url);
    },
    // Holds the first call of the browser API `api` (such as "chrome.storage.local.get") that the
    // extension's service worker makes for which `holds` is true, an expression of the call's arguments
    // `args` and of `stack`, where it was called from; the call waits until `release()`. With `answered`,
    // the browser answers first and the answer is held, like a reply that comes late with what held when
    // it was read. So a test can act (pause, stop a share, reconnect) at a chosen step of the extension's
    // work. `held()` waits for the call. With the test's `t`, a test that ends early still releases it.
    /** @param {string} api @param {string} holds @param {{ t?: import("node:test").TestContext, answered?: boolean, timeoutMs?: number }} [options] */
    async holdCall(api, holds, { t, answered = false, timeoutMs = 20_000 } = {}) {
      const worker = await this.worker();
      const dot = api.lastIndexOf(".");
      const key = `held${++holdCount}`;
      await worker.evaluate(`(() => {
        const owner = ${api.slice(0, dot)};
        const original = owner.${api.slice(dot + 1)};
        const held = (globalThis.${key} = { owner, original, calls: 0, release: null });
        owner.${api.slice(dot + 1)} = async function (...args) {
          const stack = new Error().stack;
          if (held.calls || !(${holds})) return original.apply(this, args);
          held.calls++;
          const answer = ${answered} ? await original.apply(this, args) : undefined;
          await new Promise((resolve) => (held.release = resolve));
          return ${answered} ? answer : original.apply(this, args);
        };
      })()`);
      const release = async () => {
        await worker.evaluate(`globalThis.${key}.owner.${api.slice(dot + 1)} = globalThis.${key}.original; globalThis.${key}.release?.()`);
        await worker.close();
      };
      t?.after(() => release().catch(ignore("cleanup: a release the test made already fails")));
      return {
        held: () => until(() => worker.evaluate(`globalThis.${key}.calls > 0`), { timeoutMs, message: `the extension to call ${api}` }),
        release,
      };
    },
    // Counts the storage changes that reach the extension's service worker from now on: `seen(key)` waits
    // until a change of `key` did, which the extension's own listeners heard first.
    async watchStorage() {
      const worker = await this.worker();
      const key = `changes${++holdCount}`;
      await worker.evaluate(`chrome.storage.onChanged.addListener((changes) => (globalThis.${key} ??= []).push(...Object.keys(changes)))`);
      return {
        seen: (name) => until(() => worker.evaluate(`(globalThis.${key} ?? []).includes(${JSON.stringify(name)})`), { message: `the extension to hear of the change of ${name}` }),
        close: () => worker.close(),
      };
    },
    // Shares a tab with agents, as "Share this tab" in the popup does.
    share(tabId, shared = true) {
      return this.inPopup(`import("./access.js").then((access) => access.setShared(${Number(tabId)}, ${shared}))`);
    },
    // Switches between "agent-tabs" (the default) and "all-tabs".
    setAccessMode(mode) {
      return this.inPopup(`import("./access.js").then((access) => access.setAccessMode(${JSON.stringify(mode)}))`);
    },
    async close() {
      await Promise.all(sessions.map((session) => session.close().catch(() => session.kill())));
      await browser.close();
      // Last, since a server waits for its open connections.
      await Promise.all(sites.map((site) => site.close()));
      copy.remove();
      removeTemp(stateDir);
    },
  };
}
