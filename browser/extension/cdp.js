// Chrome DevTools Protocol sessions over chrome.debugger. A tab stays attached while in use and is
// detached after a quiet period, which also removes the browser's "started debugging" bar. The module
// also tracks per-tab state that CDP only reports as events (open JavaScript dialogs, console output,
// network requests, out-of-process frames) and when the agent last pressed a button or key in a tab.

import { PAUSED_ERROR, isPaused, onPausedChange, setPaused } from "./pause.js";
import { FrameSessions } from "./frame-sessions.js";
import { carriesGesture, isOwnMessage, keepWindowBack } from "./quiet-navigation.js";
import { requireNotCancelled } from "./requests.js";
import { LOAD_PAGE_HINT, PASSWORD_MANAGER_ELEMENTS, checkPdfSize, errorMessage, ignore, isClickRelease, isNewTabClick, isPressInput, logFailure, unresponsivePageError } from "./shared.js";

/** @typedef {import("./shared.js").PageDialog} PageDialog */
/** @typedef {import("./shared.js").FrameInfo} FrameInfo */
/** @typedef {import("./shared.js").PageState} PageState */
/** @typedef {import("./shared.js").ConsoleEntry} ConsoleEntry */
/** @typedef {import("./shared.js").NetworkEntry} NetworkEntry */
/** @typedef {import("devtools-protocol/types/protocol-mapping.js").ProtocolMapping.Events} CdpEvents */
/** @typedef {import("./shared.js").CdpCommands} CdpCommands */
/** @typedef {Record<string, unknown>} CommandParams */

const PROTOCOL_VERSION = "1.3";
const IDLE_DETACH_MS = 120_000;
const COMMAND_TIMEOUT_MS = 30_000;
// A page that does not take input within this time is stuck; waiting longer only blocks the agent.
const INPUT_TIMEOUT_MS = 5_000;
const MAX_CONSOLE_ENTRIES = 500;
const MAX_REQUESTS = 300;
// Commands that still work while a JavaScript dialog blocks the page. Reading the page's size and
// capturing it are not among them: behind a dialog they get no reply.
const DIALOG_SAFE_METHODS = new Set(["Page.handleJavaScriptDialog", "Fetch.continueResponse", "Fetch.disable"]);

// A tab without a page answers no command; each would wait for its timeout. That is a tab whose renderer
// crashed, or one the browser has not loaded since it started; the browser reports both as unloaded. (A
// tab it discarded to free memory is reported apart, see the service worker.)
const NO_PAGE = `This tab has no loaded page: it crashed, or the browser has not loaded it yet. ${LOAD_PAGE_HINT}`;

/** @param {number} tabId */
export async function hasNoPage(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return tab?.status === "unloaded" && !tab.discarded;
}

/**
 * A request that has not finished: the child session it started in (null for the tab's own target), its
 * frame, the document load it belongs to, its URL, its resource type and when it started.
 * @typedef {{ session: string | null, frameId: string | undefined, loaderId: string, url: string, type: string | undefined, startedAt: number }} InflightRequest
 */
/** @typedef {NetworkEntry & { id: string }} RequestEntry */
/**
 * The debugger session of an attached tab and the page state CDP reported as events.
 * @typedef {object} DebuggerSession
 * @property {number} lastUsed
 * @property {PageDialog | null} dialog
 * @property {ConsoleEntry[]} console
 * @property {(() => void)[]} dialogWaiters Called when a JavaScript dialog opens.
 * @property {(() => void)[]} crashWaiters Called when the tab's renderer crashes.
 * @property {Map<string, string>} pageContexts "<session>:<context ID or unique ID>" -> unique ID of a page's own context
 * @property {Map<string, Omit<FrameInfo, "frameId">>} frames Cross-origin frames by frame ID
 * @property {RequestEntry[]} requests
 * @property {Map<string, InflightRequest>} inflight By request ID
 * @property {number} lastLogAt The page's time of the latest message
 * @property {number} loggedUntil Messages up to this time are recorded already (see resting)
 * @property {Map<string, { params: CommandParams, sessionId: string | null }>} overrides The agents' emulation
 *   settings by command, each with the agent session that made it (see resting)
 * @property {number} activeCommands Commands currently running in executeWithDialog
 * @property {boolean} pendingLeave Whether forgetEmulation deferred leaving until commands and dialogs finish
 * @property {number} attachedAt
 * @property {number | null} networkActivityAt
 * @property {ReturnType<typeof setTimeout> | null} drawing Ends keepDrawing()
 */
/**
 * A CDP event as listeners get it: the tab, the event's name and parameters, and the child session it
 * came from (undefined for the tab's own target).
 * @typedef {{ [M in keyof CdpEvents]: [tabId: number, method: M, params: CdpEvents[M] extends [infer P] ? P : undefined, source: string | undefined] }[keyof CdpEvents]} CdpEvent
 */
/** @typedef {(...event: CdpEvent) => void} CdpEventListener */

/** @type {Map<number, DebuggerSession>} */
const sessions = new Map();
// What a tab detached for idleness keeps for its next attach: the messages and requests recorded, and the
// agent's emulation settings (such as the viewport), which end with the debugger session. Any other end of
// a debugger session (a pause, lost access, a crash, the tab's end) drops it.
/** @typedef {Pick<DebuggerSession, "console" | "requests" | "overrides" | "loggedUntil">} RestingTab */
/** @type {Map<number, RestingTab>} */
const resting = new Map();

// What takes back a setting of the Emulation domain; one not listed lasts until the debugger leaves the tab.
/** @type {Map<string, [method: string, params?: CommandParams]>} */
const SETTING_RESETS = new Map([
  ["DeviceMetricsOverride", ["Emulation.clearDeviceMetricsOverride"]],
  ["GeolocationOverride", ["Emulation.clearGeolocationOverride"]],
  ["IdleOverride", ["Emulation.clearIdleOverride"]],
  ["DevicePostureOverride", ["Emulation.clearDevicePostureOverride"]],
  ["DisplayFeaturesOverride", ["Emulation.clearDisplayFeaturesOverride"]],
  ["EmulatedMedia", ["Emulation.setEmulatedMedia", { media: "", features: [] }]],
  ["EmulatedVisionDeficiency", ["Emulation.setEmulatedVisionDeficiency", { type: "none" }]],
  ["CPUThrottlingRate", ["Emulation.setCPUThrottlingRate", { rate: 1 }]],
  ["TouchEmulationEnabled", ["Emulation.setTouchEmulationEnabled", { enabled: false }]],
  ["ScriptExecutionDisabled", ["Emulation.setScriptExecutionDisabled", { value: false }]],
  // Emulation.resetPageScaleFactor leaves setPageScaleFactor in place in Chrome, so reset via factor 1.
  ["PageScaleFactor", ["Emulation.setPageScaleFactor", { pageScaleFactor: 1 }]],
  ["FocusEmulationEnabled", ["Emulation.setFocusEmulationEnabled", { enabled: true }]],
  ["TimezoneOverride", ["Emulation.setTimezoneOverride", { timezoneId: "" }]],
  ["LocaleOverride", ["Emulation.setLocaleOverride", { locale: "" }]],
  ["DefaultBackgroundColorOverride", ["Emulation.setDefaultBackgroundColorOverride", {}]],
  ["AutoDarkModeOverride", ["Emulation.setAutoDarkModeOverride", {}]],
  ["ScrollbarsHidden", ["Emulation.setScrollbarsHidden", { hidden: false }]],
  ["DocumentCookieDisabled", ["Emulation.setDocumentCookieDisabled", { disabled: false }]],
  ["EmitTouchEventsForMouse", ["Emulation.setEmitTouchEventsForMouse", { enabled: false }]],
  ["DisabledImageTypes", ["Emulation.setDisabledImageTypes", { imageTypes: [] }]],
  ["DataSaverOverride", ["Emulation.setDataSaverOverride", {}]],
]);

/**
 * Takes back an ended agent session's emulation settings in the tabs that outlive it. A tab behind a dialog
 * takes the commands once that closes, so nothing else should wait for them.
 * @param {string | null} sessionId
 */
export async function forgetEmulation(sessionId) {
  /** @param {RestingTab} tab */
  const forget = ({ overrides }) => {
    const made = [...overrides].filter(([, override]) => override.sessionId === sessionId).map(([method]) => method);
    for (const method of made) overrides.delete(method);
    return made.map((method) => method.replace("Emulation.set", ""));
  };
  for (const tab of resting.values()) forget(tab);
  await Promise.all([...sessions].map(async ([tabId, session]) => {
    const settings = forget(session);
    if (!settings.length) return;
    // Pausing detaches every tab and drops resting state; skip sending resets to a paused tab.
    if (await isPaused()) return;
    if (sessions.get(tabId) !== session) return;
    for (const setting of settings) {
      // Another session may have set this override again while isPaused() was checked.
      if (session.overrides.has(`Emulation.set${setting}`)) continue;
      const [method, params] = SETTING_RESETS.get(setting) ?? [];
      if (method) rawSend(tabId, method, params).catch(ignore("a tab that closed or detached has no settings left, and one behind a dialog takes the command later"));
    }
    const needsDetach = settings.some((setting) => !SETTING_RESETS.has(setting) && !session.overrides.has(`Emulation.set${setting}`));
    if (!needsDetach || sessions.get(tabId) !== session) return;
    // Defer leaving while a dialog is open or another session's command is running so neither is cut off.
    if (session.dialog || session.activeCommands > 0) {
      session.pendingLeave = true;
      return;
    }
    // The next command attaches again, with the settings of the other sessions.
    await leave(tabId, session);
  }));
}

/** @param {number} tabId @param {DebuggerSession} session */
function maybeLeaveDeferred(tabId, session) {
  if (!session.pendingLeave || session.dialog || session.activeCommands > 0 || sessions.get(tabId) !== session) return;
  session.pendingLeave = false;
  leave(tabId, session).catch(ignore("detach catches its own failures"));
}

// Detaches from a tab that keeps its records (see resting).
/** @param {number} tabId @param {DebuggerSession} session */
async function leave(tabId, session) {
  const detached = detach(tabId);
  resting.set(tabId, { console: session.console, requests: session.requests, overrides: session.overrides, loggedUntil: session.lastLogAt });
  await detached;
}

/** @type {Set<CdpEventListener>} */
const eventListeners = new Set();
const frameSessions = new FrameSessions();

/**
 * @param {CdpEventListener} listener
 * @returns {() => void}
 */
export function onCdpEvent(listener) {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

// The user's "Cancel" on the browser's debugging bar detaches every tab; it pauses agents until resumed.
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (tabId !== undefined) sessions.delete(tabId);
  if (reason === "canceled_by_user") setPaused(true).catch(logFailure("Pausing agents after the user canceled debugging"));
});

// Tabs being closed (see closeTab), each with whether a pause came since its close began.
/** @type {Set<{ paused: boolean }>} */
const closes = new Set();

onPausedChange((paused) => {
  if (!paused) return;
  for (const tabId of [...sessions.keys(), ...resting.keys()]) detach(tabId).catch(ignore("detach catches its own failures"));
  for (const close of closes) close.paused = true;
});

// Child frames in other processes (cross-origin iframes) are separate targets with their own session.
/** @param {number} tabId @param {string} sessionId */
function enableChildSession(tabId, sessionId) {
  /** @type {[string, CommandParams][]} */
  const commands = [
    ["Page.enable", {}],
    ["Runtime.enable", {}],
    ["Network.enable", {}],
    ["DOM.enable", {}],
    ["Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }],
  ];
  for (const [method, params] of commands) {
    rawSend(tabId, method, params, sessionId).catch(ignore("a frame that cannot be enabled is gone or reports less; its commands fail on their own"));
  }
  // A frame attached before its document came has no address yet, and may get it before its events are on.
  rawSend(tabId, "Page.getFrameTree", {}, sessionId).then((reply) => {
    const { frameTree } = /** @type {CdpResult<"Page.getFrameTree">} */ (reply); // the type the protocol defines
    const frame = sessions.get(tabId)?.frames.get(frameTree.frame.id);
    if (frame && !frame.url) frame.url = frameTree.frame.url;
  }, ignore("a frame that is gone needs no address"));
}

chrome.debugger.onEvent.addListener(({ tabId, sessionId: source }, name, data) => {
  // Events of targets other than tabs come without a tab ID; this module attaches to tabs only.
  if (tabId === undefined) return;
  const session = sessions.get(tabId);
  if (!session) return;
  // The browser sends each event with the parameters the protocol defines for its name.
  const event = /** @type {CdpEvent} */ ([tabId, name, data, source]);
  const [, method, params] = event;
  /** @param {string | number} id */
  const contextKey = (id) => `${source ?? "main"}:${id}`;
  if (method === "Target.attachedToTarget") {
    if (params.targetInfo.type === "iframe") {
      session.frames.set(params.targetInfo.targetId, { sessionId: params.sessionId, url: params.targetInfo.url, parentSessionId: source ?? null });
      frameSessions.remember(params.sessionId, params.targetInfo.targetId, tabId, isLiveFrameSession);
      enableChildSession(tabId, params.sessionId);
    } else if (params.targetInfo.type === "worker") {
      // A dedicated worker's script request starts in the page's session and reports no end there.
      // Request URLs come without the fragment, the target's URL keeps it.
      const scriptUrl = params.targetInfo.url.split("#")[0];
      dropRequests(session, (r) => r.url === scriptUrl);
    }
  } else if (method === "Target.detachedFromTarget") {
    for (const [frameId, frame] of session.frames) if (frame.sessionId === params.sessionId) session.frames.delete(frameId);
    for (const key of session.pageContexts.keys()) if (key.startsWith(`${params.sessionId}:`)) session.pageContexts.delete(key);
    // Requests of a frame that went away report no end. A cross-origin frame's target ID is its frame ID.
    dropRequests(session, (r) => r.session === params.sessionId || r.frameId === params.targetId);
  } else if (method === "Page.frameDetached") {
    // A frame that moves to another process ("swap") keeps loading there.
    if (params.reason !== "swap") dropRequests(session, (r) => r.frameId === params.frameId);
  } else if (method === "Page.frameNavigated") {
    // Requests of a document that was left report no end either. A new main document ends those of every
    // frame of the page before it; its own requests carry its loader.
    const { id, loaderId, parentId, url } = params.frame;
    const frame = session.frames.get(id);
    if (frame) frame.url = url;
    dropRequests(session, (r) => r.loaderId !== loaderId && ((!source && !parentId) || r.frameId === id));
  } else if (method === "Page.javascriptDialogOpening") {
    session.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url };
    for (const resolve of session.dialogWaiters.splice(0)) resolve();
  } else if (method === "Page.javascriptDialogClosed") {
    session.dialog = null;
    maybeLeaveDeferred(tabId, session);
  } else if (method === "Inspector.targetCrashed" && !source) {
    // The tab's renderer is gone: commands in flight end now, and the session, whose state described the
    // lost page, ends with it. The next command attaches anew once the tab has a page again.
    for (const fail of session.crashWaiters.splice(0)) fail();
    detach(tabId).catch(ignore("detach catches its own failures"));
  } else if (method === "Runtime.executionContextCreated") {
    // Only the page's own contexts count; extensions' content scripts run and log in isolated ones.
    // Both the numeric ID and the unique ID map to the unique ID, by which commands are sent.
    if (params.context.auxData?.isDefault) {
      session.pageContexts.set(contextKey(params.context.id), params.context.uniqueId);
      if (params.context.uniqueId) session.pageContexts.set(contextKey(params.context.uniqueId), params.context.uniqueId);
    }
  } else if (method === "Runtime.executionContextDestroyed") {
    // A later context (such as a content script's world) may get the same ID.
    session.pageContexts.delete(contextKey(params.executionContextId));
    session.pageContexts.delete(contextKey(params.executionContextUniqueId));
  } else if (method === "Runtime.executionContextsCleared") {
    for (const key of session.pageContexts.keys()) if (key.startsWith(`${source ?? "main"}:`)) session.pageContexts.delete(key);
  } else if (method === "Runtime.consoleAPICalled") {
    if (!session.pageContexts.has(contextKey(params.executionContextId))) return;
    const message = params.args.map((arg) => (arg.type === "undefined" || arg.value === null ? String(arg.value) : (arg.value ?? arg.description ?? arg.unserializableValue ?? ""))).join(" ");
    pushConsole(session, params.timestamp, params.type === "warning" ? "warn" : params.type, message, params.stackTrace?.callFrames?.[0]?.url);
  } else if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails;
    if (details.executionContextId && !session.pageContexts.has(contextKey(details.executionContextId))) return;
    pushConsole(session, params.timestamp, "error", details.exception?.description ?? details.text, details.url);
  } else if (method === "Network.requestWillBeSent") {
    // Keyed by request ID alone: a frame's document request can start in the parent's session and
    // finish in the session of the frame's new process.
    // The answer to a worker's own script goes to the worker, which nobody listens to here: waiting for it would
    // hold every read of a page with workers, and such a page would never be idle.
    const ofWorker = !params.loaderId && params.documentURL === params.request.url;
    if (!ofWorker) session.inflight.set(params.requestId, { session: source ?? null, frameId: params.frameId, loaderId: params.loaderId, url: params.request.url, type: params.type, startedAt: Date.now() });
    session.networkActivityAt = Date.now();
    // Each step of a redirect comes as a request of the same ID, with the answer to the one before it.
    const redirected = params.redirectResponse && session.requests.findLast((r) => r.id === params.requestId);
    if (redirected) redirected.status = params.redirectResponse?.status;
    session.requests.push({ id: params.requestId, method: params.request.method, url: params.request.url, type: params.type, timestamp: new Date().toISOString() });
    if (session.requests.length > MAX_REQUESTS) session.requests.shift();
  } else if (method === "Network.responseReceived") {
    const request = session.requests.findLast((r) => r.id === params.requestId);
    if (request) request.status = params.response.status;
  } else if (method === "Network.loadingFinished") {
    session.inflight.delete(params.requestId);
    session.networkActivityAt = Date.now();
  } else if (method === "Network.loadingFailed") {
    session.inflight.delete(params.requestId);
    session.networkActivityAt = Date.now();
    const request = session.requests.findLast((r) => r.id === params.requestId);
    if (request) request.error = params.errorText;
  } else if (method === "Log.entryAdded") {
    if (!isOwnMessage(params.entry.text)) pushConsole(session, params.entry.timestamp, params.entry.level === "verbose" ? "debug" : params.entry.level, params.entry.text, params.entry.url);
  }
  for (const listener of eventListeners) listener(...event);
});

// Dropping requests counts as network activity, so the quiet period starts over.
/** @param {DebuggerSession} session @param {(request: InflightRequest) => boolean} matches */
function dropRequests(session, matches) {
  for (const [requestId, request] of session.inflight) {
    if (!matches(request)) continue;
    session.inflight.delete(requestId);
    session.networkActivityAt = Date.now();
  }
}

// The page repeats its earlier messages to a debugger that attaches; those recorded before are left out.
/** @param {DebuggerSession} session @param {number} at @param {string} level @param {string} message @param {string | undefined} url */
function pushConsole(session, at, level, message, url) {
  if (at <= session.loggedUntil) return;
  session.lastLogAt = Math.max(session.lastLogAt, at);
  session.console.push({ level, message, url, timestamp: new Date(at).toISOString() });
  if (session.console.length > MAX_CONSOLE_ENTRIES) session.console.shift();
}

chrome.alarms.create("cdp-idle-detach", { periodInMinutes: 0.5 }).catch(logFailure("Creating the idle detach alarm"));
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name !== "cdp-idle-detach") return;
  (async () => {
    const now = Date.now();
    for (const [tabId, session] of sessions) {
      if (now - session.lastUsed <= IDLE_DETACH_MS || session.dialog || session.activeCommands > 0) continue;
      await leave(tabId, session);
    }
  })().catch(ignore("detach catches its own failures"));
});

/**
 * @param {number} tabId
 * @param {string} method
 * @param {CommandParams} [params]
 * @param {string | null} [sessionId]
 * @param {number} [timeoutMs]
 * @returns {Promise<unknown>}
 */
function rawSend(tabId, method, params = {}, sessionId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const limit = timeoutMs ?? (method.startsWith("Input.") ? INPUT_TIMEOUT_MS : COMMAND_TIMEOUT_MS);
    const timer = setTimeout(
      () => reject(new Error(limit < COMMAND_TIMEOUT_MS ? unresponsivePageError(method, limit / 1000) : `${method} timed out`)),
      limit,
    );
    const target = sessionId ? { tabId, sessionId } : { tabId };
    chrome.debugger.sendCommand(target, method, params, (result) => {
      clearTimeout(timer);
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result);
    });
  });
}

/** @type {Map<number, Promise<DebuggerSession>>} tabId -> the first attach while it is in flight */
const attaching = new Map();

chrome.tabs.onRemoved.addListener((tabId) => {
  frameSessions.forgetTab(tabId);
  resting.delete(tabId);
});
/** @param {string} sessionId */
function isLiveFrameSession(sessionId) {
  for (const session of sessions.values()) for (const frame of session.frames.values()) if (frame.sessionId === sessionId) return true;
  return false;
}

// The tabs the debugger is attached to.
export function attachedTabIds() {
  return [...sessions.keys()];
}

// The tabs it left for idleness, with what they keep (see resting).
export function restingTabIds() {
  return [...resting.keys()];
}

// Whether the agent session behind a command may use the tab now, or, for the extension's own work,
// whether any session may (see access.js); the service worker sets it. Every command names its caller:
// the agent's request ({ ...request, rearranges: true } for one that ends the tab's page, which only a
// session that may close the tab sends), or EXTENSION_WORK (download interception); a missing caller is
// a programming error, not a fallback. It is asked, together with the pause switch and whether the
// request was cancelled, before the debugger attaches, again once an attach completes, before every
// command and before each recovery step that changes the page, so a pause, a cancel, a share the user
// stops or an access setting the user changes while a command, an attach or a recovery is in flight
// ends it instead of letting it reach the tab. (The pause also detaches every tab, but its change event
// arrives a moment after the switch.)
/**
 * Who a debugger command is for: an agent session's request (see requests.js), or the extension's own work.
 * @typedef {import("./requests.js").AgentRequest & { rearranges?: boolean } | typeof EXTENSION_WORK} Caller
 */
/** @typedef {(tabId: number, caller: Caller) => Promise<boolean>} DebugGate */
/** @type {DebugGate} */
let mayDebug = async () => true;

export const EXTENSION_WORK = Object.freeze({ extension: true });
const NO_ACCESS = "No agent session may use this tab now (the user stopped sharing it or changed the access setting)";

/** @param {DebugGate} gate */
export function setDebugGate(gate) {
  mayDebug = gate;
}

/** @param {number} tabId @param {Caller} caller */
async function requireDebugAccess(tabId, caller) {
  if (caller !== EXTENSION_WORK && !(caller && "session" in caller)) throw new Error("A debugger command was sent without its caller");
  const [paused, allowed] = await Promise.all([isPaused(), mayDebug(tabId, caller)]);
  if (paused) throw new Error(PAUSED_ERROR);
  if ("session" in caller) requireNotCancelled(caller);
  if (!allowed) throw new Error(NO_ACCESS);
}

// Concurrent commands for a tab share one attach.
/** @param {number} tabId @returns {Promise<DebuggerSession>} */
function attach(tabId) {
  const existing = sessions.get(tabId);
  if (existing) {
    existing.lastUsed = Date.now();
    return Promise.resolve(existing);
  }
  let pending = attaching.get(tabId);
  if (!pending) {
    pending = attachNow(tabId).finally(() => attaching.delete(tabId));
    attaching.set(tabId, pending);
  }
  return pending;
}

// How long an attach waits for a page that does not answer.
const ATTACH_WAIT_MS = 3_000;

/** @param {number} tabId @returns {Promise<DebuggerSession>} */
async function attachNow(tabId) {
  // An attach is shared by concurrent callers, so it asks whether any session may use the tab; each
  // caller's own access is checked once it completes (withDebuggerAccess).
  await requireDebugAccess(tabId, EXTENSION_WORK);
  if (await hasNoPage(tabId)) throw new Error(NO_PAGE);
  let reattached = false;
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
  } catch (error) {
    // The service worker may have restarted while this extension's session stayed attached.
    if (!(error instanceof Error && /already attached/i.test(error.message))) throw error;
    // Chrome gives the same error when another debugger owns the tab.
    // Prove this extension can send commands before recording a session.
    try {
      await rawSend(tabId, "Page.getFrameTree", {}, undefined, 3000);
    } catch (cause) {
      throw new Error("Cannot access the attached debugger. Close DevTools or the other debugger and retry.", { cause });
    }
    reattached = true;
  }
  /** @type {DebuggerSession} */
  const session = { lastUsed: Date.now(), dialog: null, console: [], dialogWaiters: [], crashWaiters: [], pageContexts: new Map(), frames: new Map(), requests: [], inflight: new Map(), loggedUntil: 0, overrides: new Map(), ...resting.get(tabId), activeCommands: 0, pendingLeave: false, lastLogAt: resting.get(tabId)?.loggedUntil ?? 0, attachedAt: Date.now(), networkActivityAt: null, drawing: null };
  sessions.set(tabId, session);
  // A pause or a change of access that came while the attach was in flight found no session to detach;
  // one that comes from now on finds this one.
  try {
    await requireDebugAccess(tabId, EXTENSION_WORK);
  } catch (error) {
    await detach(tabId);
    throw error;
  }
  // A crash while the attach was in flight found no session to end; one that comes from now on does.
  if (await hasNoPage(tabId)) {
    await detach(tabId);
    throw new Error(NO_PAGE);
  }
  resting.delete(tabId);
  // After a service worker restart the session is still attached but its state is gone. Turning
  // auto-attach and Runtime off first makes the browser report frames and execution contexts again.
  if (reattached) {
    await rawSend(tabId, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(ignore("the reset only makes the browser report frames again; the next command turns auto-attach on"));
    await rawSend(tabId, "Runtime.disable").catch(ignore("the reset only makes the browser report contexts again; Runtime.enable follows"));
  }
  // First and without waiting: a dialog the page opens before this reaches the browser is reported to nobody
  // and leaves the page stuck. The waits below are bounded for such a page, whose commands then time out.
  const pageEnabled = rawSend(tabId, "Page.enable");
  pageEnabled.catch(ignore("handled with the other domains below"));
  await rawSend(tabId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, undefined, ATTACH_WAIT_MS).catch(ignore("without auto-attach the tab works, only its cross-origin frames get no session"));
  // Background tabs are throttled and may skip rendering; keep them live for input and screenshots.
  const enabled = Promise.all([
    pageEnabled,
    rawSend(tabId, "Runtime.enable"),
    rawSend(tabId, "Log.enable"),
    rawSend(tabId, "Network.enable"),
    rawSend(tabId, "DOM.enable"),
    rawSend(tabId, "Accessibility.enable"),
    rawSend(tabId, "Page.setWebLifecycleState", { state: "active" }),
    rawSend(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }),
    ...[...session.overrides].map(([method, { params }]) => rawSend(tabId, method, params)),
  ]).catch(ignore("a domain that cannot be enabled reports less; the commands that need it fail on their own"));
  // A page that opened a JavaScript dialog while no debugger was attached reports it now and completes
  // the other commands only once the dialog is answered; the session is ready for that answer.
  /** @type {(() => void) | undefined} */
  let waiter;
  await Promise.race([
    enabled,
    new Promise((resolve) => session.dialogWaiters.push((waiter = () => resolve(undefined)))),
    new Promise((resolve) => setTimeout(resolve, ATTACH_WAIT_MS)),
  ]);
  session.dialogWaiters = session.dialogWaiters.filter((w) => w !== waiter);
  return session;
}

/** @param {number} tabId */
export async function detach(tabId) {
  sessions.delete(tabId);
  resting.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(ignore("the debugger is detached already, or the tab is gone"));
}

// A pinned tab is the user's to close: closeTab refuses it on every route (an agent's close, a window's
// close, raw Page.close, a session's cleanup), checked with the pause right before the tab goes.
/** @param {number} tabId */
export const pinnedError = (tabId) => `Refused: tab ${tabId} is pinned by the user, so agents cannot close, crash, unpin, move, group or discard it. Leave it open; only the user can unpin it.`;

/** @param {number} tabId */
async function requireUnpinned(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.pinned) throw new Error(pinnedError(tabId));
}

// How long a tab gets to close before closeTab reports that it stayed open.
const CLOSE_TIMEOUT_MS = 10_000;
// How long closeTab waits for the tab to report its dialogs before it closes the tab.
const CLOSE_ENABLE_WAIT_MS = 1_000;
// How long a page about to close asks nothing (see leaveUnasked), and how long closeTab waits for its frames
// to take that in.
const UNASKED_MS = 3_000;
const UNASKED_WAIT_MS = 500;

// Runs in the page. Its beforeunload handlers still run, since they may save something, but for `ms` they
// cannot make the browser ask whether to leave: for that question the browser brings the tab and its
// window to the front, over what the user is doing.
/** @param {number} ms */
function leaveUnasked(ms) {
  const until = Date.now() + ms;
  const mayAsk = () => Date.now() >= until;
  const event = BeforeUnloadEvent.prototype;
  const { preventDefault } = event;
  const returnValue = Object.getOwnPropertyDescriptor(event, "returnValue");
  event.preventDefault = function () {
    if (mayAsk()) preventDefault.call(this);
  };
  if (returnValue) {
    Object.defineProperty(event, "returnValue", {
      ...returnValue,
      set(value) {
        if (mayAsk()) returnValue.set?.call(this, value);
      },
    });
  }
  const handler = window.onbeforeunload;
  if (handler) {
    window.onbeforeunload = function (leaving) {
      const question = handler.call(window, leaving);
      return mayAsk() ? question : undefined;
    };
  }
}

// Closes a tab and resolves once it is gone. After input, a page with a beforeunload handler asks
// whether to leave, and a page may have another JavaScript dialog open. With no debugger attached
// nothing can answer a dialog: the tab stays open, its page stops responding and the browser's own close
// call never settles. So the debugger is attached while the tab closes and accepts every dialog of the
// tab, also one that was open before. This is the extension's own work on a tab the caller may close,
// so it does not ask the access gate; it sends the page nothing but those answers.
// Every close, by an agent or by session cleanup, passes here. While agents are paused no tab closes, a
// tab the user pinned never closes, and `check` (which throws to refuse, for an agent's close whether
// the session may still close the tab) must hold too: both are asked before the debugger attaches, before each answer to a dialog and again
// right before the tab is removed, since preparing the close takes a while. `check` hears whether the removal
// has begun. A refused close leaves the tab open and rejects.
/** @param {number} tabId @param {{ check?: (removing: boolean) => Promise<void> }} [options] */
export async function closeTab(tabId, { check } = {}) {
  // A pause that comes while a check reads storage, which the reading may predate, refuses the close too.
  const close = { paused: false };
  let removing = false;
  const allowed = async () => {
    await Promise.all([isPaused().then((paused) => {
      if (paused) throw new Error(PAUSED_ERROR);
    }), check?.(removing)]);
    // After `check`, so that a refusal tells nothing of a tab the session may not see.
    await requireUnpinned(tabId);
    if (close.paused) throw new Error(PAUSED_ERROR);
  };
  closes.add(close);
  try {
    await allowed();
  } catch (error) {
    closes.delete(close);
    throw error;
  }
  const target = { tabId };
  /** @param {string} [sessionId] */
  const accept = (sessionId) => chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : target, "Page.handleJavaScriptDialog", { accept: true }).catch(ignore("no dialog is open, or the tab is gone"));
  const wasOpen = Boolean(sessions.get(tabId)?.dialog);
  // The tab's commands end here; its dialogs are this function's to answer, not an agent's.
  sessions.delete(tabId);
  // Each answer changes the page, so each is given only while the close is still allowed; a close that is
  // no longer allowed fails at its next check or its deadline, with the dialog left open.
  /** @param {chrome.debugger.DebuggerSession} source @param {string} method */
  const answer = (source, method) => {
    if (source.tabId !== tabId || method !== "Page.javascriptDialogOpening") return;
    allowed().then(() => accept(source.sessionId), ignore("a close no longer allowed answers no dialog"));
  };
  /** @type {((id: number) => void) | undefined} */
  let onRemoved;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    // Fails when the debugger is attached already or cannot attach (an internal page); both are fine.
    await chrome.debugger.attach(target, PROTOCOL_VERSION).catch(ignore("attached already, or the tab cannot be debugged; it closes either way"));
    // Answering a dialog changes the page, so the close must still be allowed before the first answer.
    await allowed();
    chrome.debugger.onEvent.addListener(answer);
    if (wasOpen) await accept();
    // Page.enable reports a dialog that opened while no debugger was attached, and completes only once
    // that dialog is answered, so it is not waited for longer than a page without one takes.
    const enabled = chrome.debugger.sendCommand(target, "Page.enable").catch(ignore("without the debugger the tab closes as it can"));
    await Promise.race([enabled, new Promise((resolve) => setTimeout(resolve, CLOSE_ENABLE_WAIT_MS))]);
    const unasked = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", injectImmediately: true, func: leaveUnasked, args: [UNASKED_MS] }).catch(ignore("a page that takes no script may ask, and is answered"));
    await Promise.race([unasked, new Promise((resolve) => setTimeout(resolve, UNASKED_WAIT_MS))]);
    // Nothing awaits between this check and the removal.
    await allowed();
    removing = true;
    await new Promise((resolve, reject) => {
      const removed = (/** @type {number} */ id) => {
        if (id === tabId) resolve(undefined);
      };
      onRemoved = removed;
      chrome.tabs.onRemoved.addListener(removed);
      timer = setTimeout(() => reject(new Error(`Tab ${tabId} did not close within ${CLOSE_TIMEOUT_MS / 1000} s`)), CLOSE_TIMEOUT_MS);
      chrome.tabs.remove(tabId).catch(reject);
    });
  } catch (error) {
    // The tab is still there, with no session that would detach the debugger later.
    await chrome.debugger.detach(target).catch(ignore("the debugger is detached already, or the tab is gone"));
    // A dialog left unanswered for a pause ends the close at its deadline: the pause is the cause, also
    // when the user has resumed since, so that a session's end waits for the resume (see closeTabs).
    throw close.paused ? new Error(PAUSED_ERROR) : error;
  } finally {
    clearTimeout(timer);
    if (onRemoved) chrome.tabs.onRemoved.removeListener(onRemoved);
    chrome.debugger.onEvent.removeListener(answer);
    closes.delete(close);
  }
}

// Removes frames that other extensions injected into the page (for example password manager menus).
// The browser refuses debugger access to a tab while such a frame is present; this runs only after it
// did, and removes no more than those frames and known password manager wrappers that hold frames. Each
// frame of the page is scripted on its own, so one that cannot be scripted does not stop the others.
// Returns { removed, remaining, errors }: the elements removed, how many other extensions' frames the
// page still holds a moment later, and why frames could not be scripted.
/** @typedef {{ removed: number, remaining: number, errors: string[] }} FrameRemoval */
/** @param {number} tabId @param {Caller} caller @returns {Promise<FrameRemoval>} */
async function removeForeignExtensionFrames(tabId, caller) {
  // The browser lists the page's own frames only, which are the ones that can hold such a frame.
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [{ frameId: 0, url: "" }];
  // The scripts change the page, so the caller must still reach the tab once the frames are known. Nothing
  // awaits between this check and the scripts' start.
  await requireDebugAccess(tabId, caller);
  /** @type {FrameRemoval} */
  const report = { removed: 0, remaining: 0, errors: [] };
  await Promise.all(
    frames
      .filter((frame) => !frame.url.startsWith("chrome-extension://"))
      .map(async ({ frameId }) => {
        try {
          const [injection] = await chrome.scripting.executeScript({
            target: { tabId, frameIds: [frameId] },
            func: removeFramesInDocument,
            args: [`chrome-extension://${chrome.runtime.id}/`, PASSWORD_MANAGER_ELEMENTS, FOREIGN_FRAME_SETTLE_MS],
          });
          report.removed += injection?.result?.removed ?? 0;
          report.remaining += injection?.result?.remaining ?? 0;
        } catch (error) {
          report.errors.push(errorMessage(error));
        }
      }),
  );
  return report;
}

// Runs as a content script in one frame of the page. Returns { removed, remaining }: the elements it
// removed, and the other extensions' frames found after `settleMs` (a wrapper may put its frame back).
/**
 * @param {string} ownOrigin
 * @param {string} passwordManagerElements
 * @param {number} settleMs
 * @returns {Promise<{ removed: number, remaining: number }>}
 */
async function removeFramesInDocument(ownOrigin, passwordManagerElements, settleMs) {
  const wrapper = new RegExp(passwordManagerElements, "i");
  // Only HTML elements can host a shadow root.
  /** @param {Element} el */
  const shadowOf = (el) => (el instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot?.(el) : null) ?? el.shadowRoot;
  /** @param {Element} el */
  const isForeignFrame = (el) => el.tagName === "IFRAME" && "src" in el && typeof el.src === "string" && el.src.startsWith("chrome-extension://") && !el.src.startsWith(ownOrigin);
  // Every element of the document and of the shadow roots below it, open or closed.
  /** @param {ParentNode} root */
  const allElements = (root) => {
    /** @type {Element[]} */
    const elements = [];
    const roots = [root];
    for (let i = 0; i < roots.length; i++) {
      for (const el of roots[i].querySelectorAll("*")) {
        elements.push(el);
        const shadow = shadowOf(el);
        if (shadow) roots.push(shadow);
      }
    }
    return elements;
  };
  /** @param {Element} el */
  const holdsFrame = (el) => {
    const shadow = shadowOf(el);
    return [...allElements(el), ...(shadow ? allElements(shadow) : [])].some((child) => child.tagName === "IFRAME");
  };
  /** @type {Set<Element>} */
  const doomed = new Set();
  for (const el of allElements(document)) {
    // A known password manager's wrapper, also inside the page's shadow roots, goes as a whole when it
    // holds a frame (whatever that frame's URL looks like from here): it would put the frame back.
    if (/^com-1password-(button|menu)$/.test(el.localName) || (wrapper.test(el.localName) && holdsFrame(el))) doomed.add(el);
    else if (isForeignFrame(el)) {
      // Otherwise only the frame goes, or the known password manager wrapper whose shadow root holds it.
      const root = el.getRootNode();
      const host = root instanceof ShadowRoot ? root.host : null;
      doomed.add(host && wrapper.test(host.localName) ? host : el);
    }
  }
  // Without focus the password manager does not bring its menu back right away.
  const active = document.activeElement;
  if (doomed.size && active && active !== document.body && "blur" in active && typeof active.blur === "function") active.blur();
  for (const el of doomed) el.remove();
  if (!doomed.size) return { removed: 0, remaining: 0 };
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  return { removed: doomed.size, remaining: allElements(document).filter(isForeignFrame).length };
}

const FOREIGN_FRAME_ERROR = /chrome-extension:\/\/ URL of different extension/;
// The browser detached the debugger before the command was sent, for example because such a frame appeared.
const NOT_ATTACHED_ERROR = /Debugger is not attached to the tab/;
// Attempts at restoring debugger access after the first failure, and how long after a removal the page
// is checked for frames that came back.
const FOREIGN_FRAME_RETRIES = 3;
const FOREIGN_FRAME_SETTLE_MS = 200;
// How long a command for a frame waits for the frame's new session after the debugger attached anew.
const FRAME_SESSION_WAIT_MS = 2_000;

// Attaches to the tab when needed and runs `task(session)`. When another extension's frame blocks
// debugger access, the frames are removed, the debugger attaches anew and the task runs again, a bounded
// number of times; the final error says what removal did. The block shows as an error of the attach or
// of a command, or as a command that found the debugger detached by the browser (it was not run); such a
// command is sent again once, and then counts as blocked if removal finds such frames in the page.
/**
 * @template T
 * @param {number} tabId
 * @param {(session: DebuggerSession) => Promise<T>} task
 * @param {Caller} caller
 * @returns {Promise<T>}
 */
async function withDebuggerAccess(tabId, task, caller) {
  /** @type {FrameRemoval[]} */
  const removals = [];
  let resent = false;
  for (;;) {
    /** @type {DebuggerSession | undefined} */
    let session;
    await requireDebugAccess(tabId, caller);
    try {
      session = await attach(tabId);
      // The attach may be shared with other callers and outlast the caller's access.
      await requireDebugAccess(tabId, caller);
      return await task(session);
    } catch (error) {
      const message = errorMessage(error);
      const detached = Boolean(session) && NOT_ATTACHED_ERROR.test(message);
      if (!detached && !FOREIGN_FRAME_ERROR.test(message)) throw error;
      if (detached && sessions.get(tabId) === session) await detach(tabId);
      if (detached && !resent) {
        resent = true;
        continue;
      }
      if (removals.length >= FOREIGN_FRAME_RETRIES) throw new Error(foreignFrameFailure(message, removals));
      const removal = await removeForeignExtensionFrames(tabId, caller);
      if (detached && !removal.removed) throw error;
      removals.push(removal);
      await detach(tabId);
    }
  }
}

/** @param {string} message @param {FrameRemoval[]} removals */
function foreignFrameFailure(message, removals) {
  const removed = removals.reduce((sum, removal) => sum + removal.removed, 0);
  const remaining = removals.at(-1)?.remaining ?? 0;
  const errors = [...new Set(removals.flatMap((removal) => removal.errors))];
  const details = [`${removed} elements removed`, `${remaining} of another extension's frames back in the page afterwards`];
  if (errors.length) details.push(`removal failed: ${errors.join("; ")}`);
  return (
    `${message}. Another extension's frame in the page (such as a password manager's menu) blocks debugger access to this tab, ` +
    `and removing such frames did not restore it after ${removals.length} attempts (${details.join("; ")}). ` +
    "Close that extension's menu or turn the extension off for this site, then retry."
  );
}

// A frame's session from an earlier attach ended with it: the command goes to the frame's new session,
// which the browser reports shortly after attaching.
/**
 * @param {number} tabId
 * @param {DebuggerSession} session
 * @param {string | null | undefined} sessionId
 */
async function currentFrameSession(tabId, session, sessionId) {
  if (!sessionId || [...session.frames.values()].some((frame) => frame.sessionId === sessionId)) return sessionId;
  const frameId = frameSessions.frameOf(sessionId);
  if (frameId === undefined) return sessionId;
  const deadline = Date.now() + FRAME_SESSION_WAIT_MS;
  for (;;) {
    const frame = session.frames.get(frameId);
    if (frame) return frame.sessionId;
    if (Date.now() > deadline || sessions.get(tabId) !== session) {
      throw new Error("The frame's debugger session ended when the debugger attached to the tab again, and the frame has no new session; call getAXState() again");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const FILE_CHOOSER_INTERCEPT_MS = 60_000;
/** @type {Map<number, ReturnType<typeof setTimeout>>} tab id -> timer that switches file chooser interception off */
const interceptTimers = new Map();

/** @type {Map<number, number>} tab id -> when the agent last pressed a button or key in it */
const agentInputAt = new Map();
/** @type {Map<number, number>} tab id -> when the agent last did so or navigated it */
const agentActedAt = new Map();

/** @typedef {(tabId: number, sessionId: string | null, newTab: boolean) => void} PressListener */
/** @type {Set<PressListener>} */
const pressListeners = new Set();

// Calls `listener(tabId, sessionId, newTab)` for each mouse button or key press the debugger sends for an
// agent; `newTab` tells whether it is a click that opens a link in a new tab.
/** @param {PressListener} listener */
export function onAgentPress(listener) {
  pressListeners.add(listener);
}

/** @param {Caller} caller */
const sessionOf = (caller) => ("session" in caller ? caller.session : null);

/** @param {number} tabId @param {Caller} caller @param {boolean} newTab */
function notePress(tabId, caller, newTab) {
  agentInputAt.set(tabId, Date.now());
  agentActedAt.set(tabId, Date.now());
  const sessionId = sessionOf(caller);
  for (const listener of pressListeners) listener(tabId, sessionId, newTab);
}

// A press that lasts longer counts again when it ends (see sendChecked).
const LONG_PRESS_MS = 500;
/** @type {Map<number, { sessionId: string | null, at: number }>} */
const held = new Map(); // tab id -> the latest press not released yet

// How long the caller has been holding down a button or key in the tab; 0 when it is not.
/** @param {number} tabId @param {Caller} caller */
function heldSince(tabId, caller) {
  const press = held.get(tabId);
  return press && press.sessionId === sessionOf(caller) ? Date.now() - press.at : 0;
}

// Milliseconds since the agent last pressed a mouse button or key in the tab (Infinity if never).
/** @param {number} tabId */
export function sinceAgentInput(tabId) {
  const at = agentInputAt.get(tabId);
  return at === undefined ? Infinity : Date.now() - at;
}

// Whether the agent pressed a button or key in the tab, or navigated it, since `time`.
/** @param {number} tabId @param {number} time */
export function agentActedSince(tabId, time) {
  return (agentActedAt.get(tabId) ?? -Infinity) >= time;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  agentInputAt.delete(tabId);
  held.delete(tabId);
  agentActedAt.delete(tabId);
});

// Runs a CDP command on a tab, attaching first when needed. When another extension's frame blocks
// debugger access, the frame is removed and the command retried (see withDebuggerAccess). `timeoutMs`
// shortens the wait for commands that should be quick, so a stuck page fails them early.
/**
 * The parameters of a CDP command by its name; a name the protocol package does not know takes any.
 * @template {string} M
 * @typedef {M extends keyof CdpCommands
 *   ? CdpCommands[M]["paramsType"] extends [] ? Record<string, never> | undefined
 *   : CdpCommands[M]["paramsType"] extends [infer P] ? P
 *   : CdpCommands[M]["paramsType"] extends [(infer P)?] ? P | undefined
 *   : never
 *   : CommandParams | undefined} CdpParams
 */
/**
 * The result of a CDP command by its name.
 * @template {string} M
 * @typedef {M extends keyof CdpCommands ? CdpCommands[M]["returnType"] : unknown} CdpResult
 */
/**
 * @template {string} M
 * @param {number} tabId
 * @param {M} method
 * @param {CdpParams<M>} commandParams
 * @param {string | null | undefined} sessionId
 * @param {number | undefined} timeoutMs
 * @param {Caller} caller
 * @returns {Promise<CdpResult<M>>}
 */
export async function cdp(tabId, method, commandParams, sessionId, timeoutMs, caller) {
  // Every object is a record of its fields; the checks below read them by name.
  const params = /** @type {CommandParams | undefined} */ (commandParams);
  // A frame session is used only with the tab it was attached in, so access to one tab never reaches
  // another. (After the debugger attached anew, currentFrameSession maps an old session to the frame's new one.)
  if (sessionId && frameSessions.tabOf(sessionId) !== tabId) {
    throw new Error("This frame does not belong to the tab; call getAXState() again");
  }
  // File chooser interception that nobody switches off (the agent's code was stopped) would leave the
  // tab's file inputs dead; it ends on its own after a while. The timer starts before interception may
  // and ends only once it did, so a refused or failed command leaves it running.
  const fileChooser = method === "Page.setInterceptFileChooserDialog" && !sessionId;
  // The timer a switch-off ends: the one running as it is sent, not one a later switch-on started.
  const runningTimer = interceptTimers.get(tabId);
  if (fileChooser && params?.enabled) {
    clearTimeout(interceptTimers.get(tabId));
    interceptTimers.set(tabId, setTimeout(() => {
      interceptTimers.delete(tabId);
      rawSend(tabId, method, { enabled: false }).catch(ignore("a tab that cannot take the command is gone or has no page that intercepts"));
    }, FILE_CHOOSER_INTERCEPT_MS));
  }
  const result = await withDebuggerAccess(tabId, async (session) => sendChecked(tabId, session, method, params, await currentFrameSession(tabId, session, sessionId), timeoutMs, caller), caller);
  if (method === "Page.printToPDF" || method === "Page.captureScreenshot" || method === "Page.captureSnapshot") {
    // A long capture may outlive access to the tab. Check before returning its contents.
    await requireDebugAccess(tabId, caller);
    if (method === "Page.printToPDF" && result && typeof result === "object" && "data" in result && typeof result.data === "string") checkPdfSize(result.data);
  }
  if (fileChooser && !params?.enabled && interceptTimers.get(tabId) === runningTimer) {
    clearTimeout(runningTimer);
    interceptTimers.delete(tabId);
  }
  // The browser replies to a command with the result the protocol defines for its name.
  return /** @type {CdpResult<M>} */ (result);
}

// Commands that can name their context by its unique ID instead of the numeric one given.
const UNIQUE_CONTEXT_OF = new Map([["Runtime.evaluate", "contextId"], ["Runtime.callFunctionOn", "executionContextId"]]);
// A remote object handle is "<isolate>.<context id>.<object id>"; the context is the one the object lives in.
const ZERO_ISOLATE_HANDLE = /^-?0+\./;
const OBJECT_HANDLE = /^-?\d+\.(-?\d+)\.-?\d+$/;

// The remote object handles a command uses: top-level `objectId` and keys such as `prototypeObjectId`,
// and the arguments of Runtime.callFunctionOn. Values passed by value are page data, not handles.
/** @param {string} method @param {CommandParams} params @returns {unknown[]} */
function objectHandles(method, params) {
  const handles = Object.entries(params).filter(([key]) => key === "objectId" || key.endsWith("ObjectId")).map(([, handle]) => handle);
  if (method === "Runtime.callFunctionOn" && Array.isArray(params.arguments)) {
    /** @type {unknown[]} */
    const args = params.arguments;
    for (const argument of args) if (argument && typeof argument === "object" && "objectId" in argument) handles.push(argument.objectId);
  }
  return handles;
}

// Commands that act on the DOM node of a handle. They run no JavaScript and refuse an object that is no node,
// so they may take a zero-isolate handle; other commands but Runtime.callFunctionOn may not.
const NODE_COMMANDS = new Set(["DOM.describeNode", "DOM.requestNode", "DOM.scrollIntoViewIfNeeded", "DOM.focus", "DOM.getBoxModel",
  "DOM.getContentQuads", "DOM.getOuterHTML", "DOM.setFileInputFiles", "DOM.setTextMarker",
  "Accessibility.getPartialAXTree", "Accessibility.getAXNodeAndAncestors", "Accessibility.queryAXTree",
  "Overlay.highlightNode", "Overlay.highlightSourceOrder"]);

// Raw commands run JavaScript and use objects only in the page's own (default) contexts of the target
// they go to, never in an isolated world where this or another extension's content script runs with
// extension APIs. The contexts are known from Runtime events, so commands that stop them are refused.
// Numeric context IDs start again in a new renderer process, and the browser delivers a command sent
// before a cross-process navigation to the new process, so a numeric ID could name an isolated world
// there. Commands are therefore sent with unique context IDs, which differ between processes; returns
// the parameters to send.
/**
 * @param {DebuggerSession} session
 * @param {string} method
 * @param {CommandParams | undefined} params
 * @param {string | null | undefined} sessionId
 * @returns {CommandParams}
 */
function requirePageContext(session, method, params = {}, sessionId) {
  if (method === "Runtime.disable") {
    throw new Error("Agents may not send Runtime.disable: the page's own contexts are told from isolated worlds by Runtime events");
  }
  if (method === "Runtime.addBinding") {
    throw new Error("Agents may not send Runtime.addBinding: it names its context only by numeric ID or by name, which can reach isolated worlds such as extensions' content scripts");
  }
  /** @param {unknown} id */
  const uniqueId = (id) => (id === undefined ? undefined : session.pageContexts.get(`${sessionId ?? "main"}:${id}`));
  const numericKey = UNIQUE_CONTEXT_OF.get(method);
  let sent = params;
  if (numericKey && params[numericKey] !== undefined && params.uniqueContextId === undefined && uniqueId(params[numericKey]) !== undefined) {
    const { [numericKey]: id, ...rest } = params;
    sent = { ...rest, uniqueContextId: uniqueId(id) };
  }
  const numeric = ["contextId", "executionContextId", "executionContextName"].some((key) => sent[key] !== undefined);
  const contextKnown = sent.uniqueContextId === undefined || uniqueId(sent.uniqueContextId) !== undefined;
  const handles = objectHandles(method, sent);
  /** @type {string[]} */
  const knownHandles = [];
  for (const handle of handles) if (typeof handle === "string" && uniqueId(OBJECT_HANDLE.exec(handle)?.[1]) !== undefined) knownHandles.push(handle);
  if (!numeric && contextKnown && knownHandles.length === handles.length) {
    if (method === "Runtime.callFunctionOn") {
      // Every handle is a known string here, the top-level objectId among them.
      const target = typeof sent.objectId === "string" ? sent.objectId : undefined;
      const context = target ? uniqueId(OBJECT_HANDLE.exec(target)?.[1]) : sent.uniqueContextId;
      if (handles.length && !context) throw new Error("Object arguments require an explicit page context");
      if (target) {
        const { objectId, functionDeclaration, arguments: args = [], ...rest } = sent;
        if (!Array.isArray(args)) throw new Error("Runtime.callFunctionOn takes its arguments as an array");
        /** @type {unknown[]} */
        const argumentList = args;
        // Arrow declarations can see this wrapper's arguments; avoiding that requires eval or another call.
        return { ...rest, uniqueContextId: context,
          functionDeclaration: `function () { return Reflect.apply((${functionDeclaration}), arguments[0], Array.prototype.slice.call(arguments, 1)); }`,
          arguments: [{ objectId }, ...argumentList] };
      }
      return sent;
    }
    if (knownHandles.some((handle) => ZERO_ISOLATE_HANDLE.test(handle)) && !NODE_COMMANDS.has(method)) {
      throw new Error(`${method} cannot safely use a zero-isolate object handle; use Runtime.callFunctionOn with a page context instead`);
    }
    return sent;
  }
  throw new Error(
    "Agents may run JavaScript only in the page's own contexts, not in isolated worlds such as extensions' content scripts, " +
      "and use only objects from those contexts; leave out the context parameter to use the page's main context, or name " +
      "one by uniqueContextId (Runtime.evaluate and Runtime.callFunctionOn also take its numeric ID)",
  );
}

/**
 * @param {number} tabId
 * @param {DebuggerSession} session
 * @param {string} method
 * @param {CommandParams | undefined} params
 * @param {string | null | undefined} sessionId
 * @param {number | undefined} timeoutMs
 * @param {Caller} caller
 * @returns {Promise<unknown>}
 */
async function sendChecked(tabId, session, method, params, sessionId, timeoutMs, caller) {
  // The click of a button held down comes with its release, when what the press prepared may be over.
  const endsLongPress = isClickRelease(method, params) && heldSince(tabId, caller) > LONG_PRESS_MS;
  if (!session.dialog && (endsLongPress || carriesGesture(method, params))) {
    await requireDebugAccess(tabId, caller);
    if (method.startsWith("Runtime.")) scriptGestures.set(tabId, { sessionId: sessionOf(caller), at: Date.now() });
    await keepWindowBack(tabId, method, params, "ownWindows" in caller ? caller.ownWindows : undefined);
  }
  await requireDebugAccess(tabId, caller);
  if (method === "Page.crash") await requireUnpinned(tabId);
  // The session may have been detached while access was checked; withDebuggerAccess then attaches anew,
  // which asks the gate again.
  if (sessions.get(tabId) !== session) throw new Error("Debugger is not attached to the tab");
  params = requirePageContext(session, method, params, sessionId);
  requireNoDialog(session, method);
  // A press counts as the agent's once it goes out: not when it was refused, nor when it is skipped
  // behind a dialog.
  if ((endsLongPress || isPressInput(method, params)) && !session.dialog) notePress(tabId, caller, isNewTabClick(method, params));
  if (isPressInput(method, params)) held.set(tabId, { sessionId: sessionOf(caller), at: Date.now() });
  else if (isClickRelease(method, params) || (method === "Input.dispatchKeyEvent" && params?.type === "keyUp")) held.delete(tabId);
  if (method === "Page.navigate" && caller !== EXTENSION_WORK) agentActedAt.set(tabId, Date.now());
  keepDrawing(tabId, session);
  session.activeCommands++;
  try {
    const result = await executeWithDialog(tabId, session, method, params, sessionId, timeoutMs);
    const [, action, setting] = /^Emulation\.(set|clear|reset)(\w+)$/.exec(method) ?? [];
    if (setting && !sessionId) {
      // Chrome keeps the scale after Emulation.resetPageScaleFactor, so what takes it back is remembered.
      const made = action === "set" ? params : action === "reset" ? SETTING_RESETS.get(setting)?.[1] : undefined;
      if (made) session.overrides.set(`Emulation.set${setting}`, { params: made, sessionId: "session" in caller ? caller.session : null });
      else session.overrides.delete(`Emulation.set${setting}`);
    }
    return result;
  } finally {
    session.activeCommands--;
    maybeLeaveDeferred(tabId, session);
  }
}

// The last script with a user gesture sent to each tab, and whose it was.
/** @type {Map<number, { sessionId: string | null, at: number }>} */
const scriptGestures = new Map();
chrome.tabs.onRemoved.addListener((tabId) => scriptGestures.delete(tabId));

/**
 * The latest script with a user gesture that an agent ran in the tab.
 * @param {number} tabId
 */
export const recentScriptGesture = (tabId) => scriptGestures.get(tabId) ?? null;

/** @param {DebuggerSession} session @param {string} method */
function requireNoDialog(session, method) {
  if (session.dialog && !DIALOG_SAFE_METHODS.has(method) && !method.startsWith("Input.")) {
    throw new Error(`A JavaScript ${session.dialog.type} dialog is open on this tab ("${session.dialog.message}"); handle it with getJsDialog() first`);
  }
}

// How long after the agent's last command its tab goes on drawing at full speed.
const DRAW_MS = 3_000;
// Chrome holds back a page whose frames nobody sees: after a few changes one in a hidden tab gets a single frame
// a second, and with it the pointer's moves, scrolling and whatever the page does with a frame, and screenshots
// may never come. A picture of the page of a few pixels makes the browser a viewer.
const SMALLEST_PICTURE = /** @type {const} */ ({ format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 1_000 });

/** @param {number} tabId @param {DebuggerSession} session */
function keepDrawing(tabId, session) {
  const failed = ignore("a page drawn slowly still works");
  if (session.drawing === null) rawSend(tabId, "Page.startScreencast", SMALLEST_PICTURE).catch(failed);
  else clearTimeout(session.drawing);
  session.drawing = setTimeout(() => {
    session.drawing = null;
    if (sessions.get(tabId) === session) rawSend(tabId, "Page.stopScreencast").catch(failed);
  }, DRAW_MS);
}

// Sends a command and rejects when the tab's renderer crashes before the reply, which then never comes.
/**
 * @param {number} tabId
 * @param {DebuggerSession} session
 * @param {string} method
 * @param {CommandParams | undefined} params
 * @param {string | null | undefined} sessionId
 * @param {number | undefined} timeoutMs
 */
function sendUnlessCrashed(tabId, session, method, params, sessionId, timeoutMs) {
  /** @type {(() => void) | undefined} */
  let waiter;
  const crashed = new Promise((_, reject) => session.crashWaiters.push((waiter = () => reject(new Error(`The page of this tab crashed while ${method} was running. ${LOAD_PAGE_HINT}`)))));
  return Promise.race([rawSend(tabId, method, params, sessionId, timeoutMs), crashed]).finally(() => {
    session.crashWaiters = session.crashWaiters.filter((w) => w !== waiter);
  });
}

/**
 * @param {number} tabId
 * @param {DebuggerSession} session
 * @param {string} method
 * @param {CommandParams | undefined} params
 * @param {string | null | undefined} sessionId
 * @param {number | undefined} timeoutMs
 * @returns {Promise<unknown>}
 */
async function executeWithDialog(tabId, session, method, params, sessionId, timeoutMs) {
  const isInput = method.startsWith("Input.");
  // While a dialog is open the page handles no input; further events of the same action are skipped.
  if (isInput && session.dialog) return {};
  if (DIALOG_SAFE_METHODS.has(method)) return sendUnlessCrashed(tabId, session, method, params, sessionId, timeoutMs);
  // A command that makes the page open a modal dialog does not complete until the dialog closes. Input
  // finishes when the dialog opens; other commands fail with a pointer to getJsDialog().
  /** @type {(() => void) | undefined} */
  let waiter;
  const dialogOpened = new Promise((resolve) => session.dialogWaiters.push((waiter = () => resolve(undefined))));
  try {
    return await Promise.race([
      sendUnlessCrashed(tabId, session, method, params, sessionId, timeoutMs),
      dialogOpened.then(() => {
        if (isInput) return {};
        throw new Error(`A JavaScript ${session.dialog?.type ?? ""} dialog opened while ${method} was running; handle it with getJsDialog()`);
      }),
    ]);
  } finally {
    session.dialogWaiters = session.dialogWaiters.filter((w) => w !== waiter);
  }
}

// Requests whose answer usually changes what the page shows.
const DATA_REQUESTS = new Set(["XHR", "Fetch", "Script"]);

/** @param {number} tabId @param {Caller} caller @returns {Promise<PageState>} */
export function tabState(tabId, caller) {
  return withDebuggerAccess(tabId, async (session) => {
    const frames = [...session.frames].map(([frameId, frame]) => ({ frameId, ...frame }));
    const quietMs = session.inflight.size ? 0 : Date.now() - (session.networkActivityAt ?? session.attachedAt);
    const dataRequestAges = [...session.inflight.values()].filter(({ type }) => type !== undefined && DATA_REQUESTS.has(type)).map(({ startedAt }) => Date.now() - startedAt);
    return { dialog: session.dialog, frames, inflightRequests: session.inflight.size, networkQuietMs: quietMs, dataRequestAges };
  }, caller);
}

// The JavaScript dialog open in the tab, as far as the attached debugger reported one, or null.
/** @param {number} tabId */
export function openDialog(tabId) {
  return sessions.get(tabId)?.dialog ?? null;
}

/** @param {number} tabId @returns {ConsoleEntry[]} */
export function consoleLogs(tabId) {
  return (sessions.get(tabId) ?? resting.get(tabId))?.console ?? [];
}

/** @param {number} tabId @returns {NetworkEntry[]} */
export function networkRequests(tabId) {
  return ((sessions.get(tabId) ?? resting.get(tabId))?.requests ?? []).map(({ id, ...request }) => request);
}
