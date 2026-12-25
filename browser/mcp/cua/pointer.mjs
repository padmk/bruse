// Mouse input as a person makes it. The pointer travels to a click along a short curved path, rests a
// moment, and the button is held briefly with the pressure a mouse reports. Some pages score how the
// pointer reached a click: in Gemini (December 2026) a click whose move, press and release arrived at
// once, with no movement before it, made the model answer every following message with a canned refusal,
// while the same click after a few moves and a short rest did not (also with pressure 0 and a 90 ms press).
// The last position per tab is kept so the next move starts where the pointer is.

import { modifierMask } from "./keys.mjs";

// Long presses are capped well below a call's timeout, so the button is always released.
const MAX_HOLD_MS = 5_000;
/** @typedef {"left" | "right" | "middle"} MouseButton */
/** @type {Record<string, MouseButton>} */
const BUTTONS = { left: "left", l: "left", right: "right", r: "right", middle: "middle", m: "middle" };
// The `buttons` bit of each button while it is down.
const BUTTON_BITS = { left: 1, right: 2, middle: 4 };
// A mouse that cannot measure pressure reports 0.5 while a button is down.
const PRESSED_FORCE = 0.5;
// Pixels per step of a move, and the bounds on steps; a person's move takes about 0.1 to 0.2 s.
const STEP_PX = 40;
const MIN_STEPS = 4;
const MAX_STEPS = 12;
const STEP_MS = [8, 16];
// The rest before a press, the hold of a click and the pause between the clicks of a double click.
const REST_MS = [60, 120];
const HOLD_MS = [50, 90];
const BETWEEN_CLICKS_MS = [60, 100];
// Where the first move in a tab starts, relative to the target, when the pointer's position is unknown.
const UNKNOWN_START_OFFSET = [[-200, -120], [80, 140]];

/** @type {WeakMap<PointerTab, [number, number]>} tab -> last pointer position in main-page CSS pixels */
const positions = new WeakMap();

/** @param {number[]} range */
const between = ([low, high]) => low + Math.random() * (high - low);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/**
 * A tab as this module uses it.
 * @typedef {{ tabId: number, cdpSender(sessionId?: string | null, options?: { ownWindows?: boolean }): import("../../extension/shared.js").CdpSender }} PointerTab
 */

// Moves the pointer to `target` in steps along a slight curve, from where the last move left it, or at
// once with `direct`. With `button` and `buttons`, the move happens with that button held (a drag).
/**
 * @param {PointerTab} tab
 * @param {number[]} target
 * @param {{ modifiers?: number, button?: MouseButton, buttons?: number, direct?: boolean }} [options]
 */
export async function moveTo(tab, [x, y], { modifiers = 0, button, buttons = 0, direct = false } = {}) {
  const cdp = tab.cdpSender();
  const [fromX, fromY] = positions.get(tab) ?? [
    Math.max(0, x + between(UNKNOWN_START_OFFSET[0])),
    Math.max(0, y + between(UNKNOWN_START_OFFSET[1])),
  ];
  const dx = x - fromX;
  const dy = y - fromY;
  const distance = Math.hypot(dx, dy);
  const steps = direct || distance < 2 ? 1 : Math.min(MAX_STEPS, Math.max(MIN_STEPS, Math.round(distance / STEP_PX)));
  // The curve bends to one side by up to a tenth of the distance.
  const bend = (Math.random() < 0.5 ? -1 : 1) * Math.min(30, distance * 0.1);
  const held = button ? { button, buttons } : {};
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const along = ease(t);
    const side = Math.sin(t * Math.PI) * bend;
    const point = i === steps ? [x, y] : [
      Math.max(0, fromX + dx * along - (dy / (distance || 1)) * side + between([-1, 1])),
      Math.max(0, fromY + dy * along + (dx / (distance || 1)) * side + between([-1, 1])),
    ];
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: point[0], y: point[1], modifiers, ...held });
    positions.set(tab, /** @type {[number, number]} */ (point));
    if (i < steps) await sleep(between(STEP_MS));
  }
}

/** @typedef {{ point: number[], verify?: () => Promise<void> }} PressTarget */

// A click as a person makes it, or with `fast` the pointer jumps to the point and the click comes at
// once (about 0.2 s quicker, but pages that score the pointer's path may take it for automation).
/**
 * @param {PointerTab} tab
 * @param {PressTarget} target
 * @param {{ mouseButton?: string, clickCount?: number, key?: string, durationMs?: number, fast?: boolean, trial?: boolean, allowPopup?: boolean }} [options]
 */
export async function clickAt(tab, { point: [x, y], verify }, { mouseButton = "left", clickCount = 1, key, durationMs = 0, fast = false, trial = false, allowPopup = false } = {}) {
  const button = BUTTONS[mouseButton];
  if (!button) throw new Error(`Unknown mouse button ${mouseButton}`);
  const modifiers = modifierMask(key);
  const cdp = tab.cdpSender(null, { ownWindows: allowPopup });
  /** @param {number[]} range */
  const pause = (range) => (fast ? undefined : sleep(between(range)));
  await moveTo(tab, [x, y], { modifiers, direct: fast });
  await pause(REST_MS);
  for (let count = 1; count <= clickCount; count++) {
    if (count > 1) await pause(BETWEEN_CLICKS_MS);
    await verify?.();
    if (trial) return;
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: BUTTON_BITS[button], force: PRESSED_FORCE, clickCount: count, modifiers });
    if (durationMs > 0) await sleep(Math.min(durationMs, MAX_HOLD_MS));
    else await pause(HOLD_MS);
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: count, modifiers });
  }
}

/** @param {PointerTab} tab @param {PressTarget} from @param {number[]} to */
export async function dragBetween(tab, { point: [x1, y1], verify }, [x2, y2]) {
  const cdp = tab.cdpSender();
  await moveTo(tab, [x1, y1]);
  await sleep(between(REST_MS));
  await verify?.();
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", buttons: 1, force: PRESSED_FORCE, clickCount: 1 });
  await sleep(between(HOLD_MS));
  await moveTo(tab, [x2, y2], { button: "left", buttons: 1 });
  await sleep(between(REST_MS));
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", buttons: 0, clickCount: 1 });
}

// Validate before resolving, scrolling or focusing. Each action opts in only to
// the options it implements. Both timeout spellings use milliseconds.
const milliseconds = value => Number.isFinite(value) && value >= 0;
const flag = value => typeof value === "boolean";
const buttonName = value => typeof value === "string" && Object.hasOwn(BUTTONS, value);
const modifier = value => {
  if (typeof value !== "string" || !value) return false;
  try { return Boolean(modifierMask(value)); }
  catch { return false; }
};
const validOption = {
  timeout: milliseconds, timeoutMs: milliseconds, delay: milliseconds, durationMs: milliseconds,
  force: flag, fast: flag, trial: flag, allowPopup: flag, noWaitAfter: flag,
  clickCount: value => Number.isSafeInteger(value) && value > 0,
  button: buttonName, mouseButton: buttonName, key: modifier,
  modifiers: value => Array.isArray(value) && value.every(modifier),
  position: value => value && Number.isFinite(value.x) && Number.isFinite(value.y) && Object.keys(value).every(k => k === "x" || k === "y"),
  format: value => ["text", "md", "html"].includes(value),
  prefix: value => typeof value === "string", suffix: value => typeof value === "string",
  selectionType: value => ["text", "cursor_before", "cursor_after"].includes(value),
};

export function inputOptions(options, names) {
  const supported = names ? names.split(" ") : [];
  const fail = name => { throw new Error(`Invalid or unknown input option ${name}. Supported options: ${supported.join(", ") || "none"}`); };
  if (!options || typeof options !== "object" || Array.isArray(options)) fail("(expected an object)");
  for (const [name, value] of Object.entries(options)) {
    if (!supported.includes(name) || (value !== undefined && !validOption[name](value))) fail(name);
  }
  if (options.timeout !== undefined && options.timeoutMs !== undefined) fail("timeout and timeoutMs together");
  return options;
}
