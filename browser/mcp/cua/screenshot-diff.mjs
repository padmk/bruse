import { PAGE_CODE_MS } from "./elements.mjs";
import { isUnresponsivePageError } from "../../extension/shared.js";
import { checkSize, decodeScreenshot } from "./screenshot-png.mjs";

/** @typedef {import("./tab.mjs").Tab} Tab */
/** @typedef {{ fullPage?: boolean, clip?: { x: number, y: number, width: number, height: number } }} CaptureOptions */

// Both paths use CSS pixels relative to the visual viewport, so a change rectangle can
// be passed straight to screenshot({clip}) even after scrolling and on high-DPI screens.
/** @param {Tab} tab @param {CaptureOptions} options @param {boolean} compare */
async function capture(tab, { fullPage = false, clip }, compare) {
  const { dialog } = await tab.pageState();
  if (dialog) throw new Error(`A JavaScript ${dialog.type} dialog is open on this tab (${JSON.stringify(dialog.message)}), and the page cannot be captured behind it; handle it with getJsDialog() first`);
  const cdp = tab.cdpSender(null, { timeoutMs: PAGE_CODE_MS });
  const [metrics, ratio] = await Promise.all([cdp("Page.getLayoutMetrics"), tab.evaluateInPage("devicePixelRatio").catch(() => 1)]);
  const viewport = metrics.cssVisualViewport;
  const size = metrics.cssContentSize ?? metrics.contentSize;
  const scale = 1 / (ratio || 1);
  let region;
  if (clip) region = { x: viewport.pageX + clip.x, y: viewport.pageY + clip.y, width: clip.width, height: clip.height };
  else if (fullPage) region = { x: 0, y: 0, width: size.width, height: size.height };
  else region = { x: viewport.pageX, y: viewport.pageY, width: viewport.clientWidth, height: viewport.clientHeight };
  if (compare) {
    if (!Number.isFinite(ratio) || ratio < 0.25 || ratio > 8) throw new Error("Unsupported device pixel ratio for screenshot comparison");
    checkSize(Math.round(region.width), Math.round(region.height));
  }
  /** @type {{format: "jpeg" | "png", quality?: number}} */
  const encoding = compare ? { format: "png" } : { format: "jpeg", quality: 80 };
  // Headless Chromium on Linux sometimes waited over 30 s for another frame of
  // a background tab. End the capture before the REPL loses its state.
  const captureFrame = fullPage ? cdp : tab.cdpSender(null, { timeoutMs: 10_000 });
  const { data } = await captureFrame("Page.captureScreenshot", { ...encoding, captureBeyondViewport: fullPage, clip: { ...region, scale } }).catch((error) => {
    if (fullPage || !isUnresponsivePageError(error.message)) throw error;
    throw new Error("No screenshot frame arrived in time. Retry after the page changes or use getAXState().", { cause: error });
  });
  return { data, width: Math.round(region.width), height: Math.round(region.height) };
}

/** @param {Tab} tab @param {CaptureOptions} [options] */
export async function captureScreenshot(tab, options = {}) {
  const { data } = await capture(tab, options, false);
  return new Uint8Array(Buffer.from(data, "base64"));
}

/** @param {Tab} tab */
async function frame(tab) {
  await tab.settle();
  const { data, width, height } = await capture(tab, {}, true);
  return decodeScreenshot(data, width, height);
}

// A handle has no serializable pixels and keeps no tab alive. Discarding either
// the handle or the tab releases the reference frame.
/** @type {WeakMap<Tab, WeakMap<object, ReturnType<typeof decodeScreenshot>>>} */
const baselines = new WeakMap();

/** @param {Tab} tab */
export function forgetScreenshots(tab) {
  baselines.delete(tab);
}

/** @param {Tab} tab */
export async function screenshotBaseline(tab) {
  let handles = baselines.get(tab);
  if (!handles) {
    handles = new WeakMap();
    baselines.set(tab, handles);
  }
  const image = await frame(tab);
  if (baselines.get(tab) !== handles) throw new Error("The tab closed while capturing the screenshot");
  const handle = Object.freeze({ width: image.width, height: image.height });
  handles.set(handle, image);
  return handle;
}

/** @param {Tab} tab @param {object} baseline @param {{threshold?: number}} [options] */
export async function compareScreenshot(tab, baseline, { threshold = 0 } = {}) {
  const saved = baselines.get(tab)?.get(baseline);
  if (!saved) throw new Error("Use a baseline returned by screenshotBaseline() on this tab");
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 255) throw new Error("threshold must be an integer from 0 to 255");
  const { width, height, channels, pixels } = await frame(tab);
  if (width !== saved.width || height !== saved.height || channels !== saved.channels) {
    throw new Error("Viewport dimensions or pixel format changed. Capture a new screenshotBaseline()");
  }

  let left = width, top = height, right = -1, bottom = -1, changedPixels = 0;
  for (let y = 0; y < height; y++) {
    // The filter byte remains at the start of each decoded row.
    let start = y * (width * channels + 1) + 1;
    for (let x = 0; x < width; x++, start += channels) {
      for (let i = start; i < start + channels; i++) {
        if (Math.abs(saved.pixels[i] - pixels[i]) <= threshold) continue;
        changedPixels++;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = y;
        break;
      }
    }
  }
  const bounds = changedPixels ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null;
  return { width, height, changedPixels, ratio: changedPixels / (width * height), bounds };
}
