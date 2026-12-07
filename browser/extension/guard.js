// Checks every agent request before the service worker runs it. Agents open and drive web pages (and
// blank, data and file pages, and blob pages of such pages) only: never the extension's own pages, which
// hold the user's switches, nor the browser's internal pages, also not by going back or forward in a tab's
// history or by a blob address that belongs to them. Raw DevTools commands are limited to domains that act on the page
// in the tab they are sent to. In Network and Page, which also hold commands that reach the browser's
// cookie store or cache, register scripts for whatever page the tab loads next (also Page.reload's
// scriptToEvaluateOnLoad), choose where downloads go or bring the window to the front, only the listed
// commands pass, so a command added in a later browser version is refused until it is listed. Domains that reach other targets (Target, Browser),
// storage of any origin (Storage, DOMStorage, IndexedDB, CacheStorage), certificate checks (Security)
// or the machine (SystemInfo) are not on the list.

import { isRecord } from "./record.js";
import { actsOn } from "./shared.js";

/** @typedef {import("./shared.js").Method} Method */

const name = chrome.runtime.getManifest().name;

const AGENT_SCHEMES = new Set(["http:", "https:", "about:", "data:", "file:", "blob:"]);
const ABOUT_PAGES = new Set(["blank", "srcdoc"]);

const ALLOWED_CDP_DOMAINS = new Set(["Accessibility", "Animation", "CSS", "DOM", "DOMSnapshot", "Emulation", "Input", "Log", "Overlay", "Performance", "Runtime"]);
const ALLOWED_CDP_METHODS = new Set([
  ...["enable", "disable", "getResponseBody", "getRequestPostData", "searchInResponseBody", "streamResourceContent", "replayXHR", "setAttachDebugStack", "setExtraHTTPHeaders", "setUserAgentOverride", "setCacheDisabled", "setBypassServiceWorker", "setBlockedURLs", "canEmulateNetworkConditions", "emulateNetworkConditions", "emulateNetworkConditionsByRule", "overrideNetworkState"].map((m) => `Network.${m}`),
  ...["enable", "disable", "navigate", "reload", "stopLoading", "getNavigationHistory", "navigateToHistoryEntry", "getFrameTree", "getResourceTree", "getResourceContent", "searchInResource", "getLayoutMetrics", "captureScreenshot", "captureSnapshot", "printToPDF", "startScreencast", "stopScreencast", "screencastFrameAck", "handleJavaScriptDialog", "setInterceptFileChooserDialog", "setLifecycleEventsEnabled", "setBypassCSP", "setDocumentContent", "getAppManifest", "removeScriptToEvaluateOnNewDocument", "close", "crash"].map((m) => `Page.${m}`),
]);

/** @param {unknown} method */
function cdpAllowed(method) {
  return typeof method === "string" && (ALLOWED_CDP_DOMAINS.has(method.split(".")[0]) || ALLOWED_CDP_METHODS.has(method));
}

// Blob addresses carry the origin of the page that made them: blob:https://site/… or blob:null/… for a
// page without an origin, such as a data: page. One made by an extension page runs with that extension's
// powers, so the origin inside must be a web or file page.
const BLOB_ORIGIN_SCHEMES = new Set(["http:", "https:", "file:"]);

// Whether a page at `url` is one agents may open and use. A relative address would open inside the
// extension, so only absolute ones pass.
/** @param {string} url */
export function checkPageUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${name} lets agents open only absolute web addresses, not ${JSON.stringify(url)}`);
  }
  const scheme = parsed.protocol;
  if (!AGENT_SCHEMES.has(scheme)) throw new Error(`${name} does not let agents open or use ${scheme} pages`);
  // The browser turns other about: addresses, such as about:settings, into its internal pages.
  if (scheme === "about:" && !ABOUT_PAGES.has(parsed.pathname)) throw new Error(`${name} lets agents open only about:blank and about:srcdoc, not ${JSON.stringify(url)}`);
  if (scheme === "blob:") {
    // The parsed path, without the whitespace and tabs the browser drops too.
    const inner = parsed.pathname;
    if (inner.startsWith("null/")) return;
    let innerScheme = null;
    try {
      innerScheme = new URL(inner).protocol;
    } catch {
      // Not an origin the browser makes; refused below.
    }
    if (!innerScheme || !BLOB_ORIGIN_SCHEMES.has(innerScheme)) throw new Error(`${name} lets agents open only blob addresses of web and file pages, not ${JSON.stringify(url)}`);
  }
}

// An address the agent gives: absent means the call's default, anything else must be a page agents may
// open. An empty address would open the extension's own folder.
/** @param {unknown} url */
function checkUrl(url) {
  if (url === undefined || url === null) return;
  if (typeof url !== "string" || url === "") throw new Error(`${name} lets agents open only absolute web addresses, not ${JSON.stringify(url)}`);
  checkPageUrl(url);
}

// The page a tab shows or is loading. A tab the browser just opened may have no address yet. Asked only
// once the session's access to the tab was checked, so a hidden tab's page stays unknown.
/** @param {unknown} tabId */
export async function checkTab(tabId) {
  if (typeof tabId !== "number") throw new Error(`${name} needs the ID of the tab, not ${JSON.stringify(tabId)}`);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  if (tab.url) checkPageUrl(tab.url);
  if (tab.pendingUrl) checkPageUrl(tab.pendingUrl);
}

// Management methods that take addresses: windows.create({ url }) opens them, and a bookmark's address
// opens when the user clicks it. (Duplicating and reloading a tab check its page after access, in the
// service worker.)
/** @param {Record<string, unknown>} params */
function checkManagement({ namespace, method, args = [] }) {
  if (!Array.isArray(args)) throw new Error("browser.manage takes the method's arguments as an array");
  /** @type {unknown[]} */
  const list = args;
  const [first, second] = list.map((arg) => (isRecord(arg) ? arg.url : undefined));
  if (namespace === "windows" && method === "create") for (const url of Array.isArray(first) ? first : [first]) checkUrl(url);
  if (namespace === "bookmarks" && method === "create") checkUrl(first);
  if (namespace === "bookmarks" && method === "update") checkUrl(second);
}

// Throws when the request must not run. It reads `params` as the hub sent them, each field unknown.
/** @param {Method} method @param {Record<string, unknown>} params */
export async function checkRequest(method, params) {
  if (method === "tabs.create" || method === "tabs.navigate") checkUrl(params.url);
  if (method === "cdp") {
    if (!cdpAllowed(params.method)) throw new Error(`${name} does not let agents send ${String(params.method)}`);
    const commandParams = isRecord(params.params) ? params.params : {};
    if (params.method === "Page.navigate") checkUrl(commandParams.url ?? "");
    if (params.method === "Page.reload" && commandParams.scriptToEvaluateOnLoad !== undefined) throw new Error(`${name} does not let agents register scripts for the next page with Page.reload's scriptToEvaluateOnLoad`);
  }
  // Requests that read or act on the page of params.tabId.
  if (actsOn(method, "page")) await checkTab(params.tabId);
  if (method === "browser.manage") checkManagement(params);
}
