// Element-level operations shared by accessibility indexes and locators: resolving nodes, finding
// a clickable point. `cdp` is a tab-bound CDP sender. Mouse input is in pointer.mjs.

import { emitText } from "./output.mjs";
import { ignore, isUnresponsivePageError } from "../../extension/shared.js";
import { quadToSquare, squareToQuad } from "./geometry.mjs";
import { pressChord } from "./keys.mjs";
import { EDITOR_TEXT, FIELD_STATE, FOCUSED_TARGET, OPT_OUT_OF_PASSWORD_MANAGERS, SET_VALUE } from "./page-scripts.mjs";

// Commands that read whole pages or run the agent's code in them may take this long.
export const PAGE_CODE_MS = 30_000;

// The error a page threw in Runtime.evaluate or Runtime.callFunctionOn, without its stack.
export function pageException(exceptionDetails) {
  return new Error(exceptionDetails.exception?.description?.split("\n")[0] ?? exceptionDetails.text);
}

export const STALE_ELEMENT_MESSAGE = "The element is no longer on the page (it was removed or replaced); call getAXState() for current element numbers";

// Tells the document of a node from any other: when its window's page began to load. Backend node IDs start
// over in a new page, so an ID found just before a navigation may name an unrelated element after it. 0 in a
// page that put something else in place of `performance`: its nodes are used without this check.
export const DOCUMENT_ID = "((node) => (node.ownerDocument ?? node).defaultView?.performance?.timeOrigin ?? 0)";
const LEFT_MESSAGE = "The page was left for another one before this step reached the element, so the step was not done. Read the page again.";
const HANDLE_GONE = /only in the page's own contexts|uniqueContextId not found|Cannot find context|Could not find object/;

// Calls a function with `this` = the node. A node that left the document fails instead of being
// changed without any effect on the page, and so does one of another document than the sender is bound to
// (see Tab.cdpSender); page code cannot be overtaken by a navigation between that check and its effect.
export async function callOn(cdp, backendNodeId, functionDeclaration, args = []) {
  const objectGroup = `element-${Math.random().toString(36).slice(2)}`;
  const { object } = await cdp("DOM.resolveNode", { backendNodeId, objectGroup });
  try {
    // The handle's page may be gone by now; the extension and the browser say so in several ways.
    const { result, exceptionDetails } = await cdp("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function (...args) {
        ${cdp.document ? `if (${DOCUMENT_ID}(this) !== ${JSON.stringify(cdp.document)}) throw new Error(${JSON.stringify(LEFT_MESSAGE)});` : ""}
        if (!this.isConnected) throw new Error(${JSON.stringify(STALE_ELEMENT_MESSAGE)});
        return (${functionDeclaration}).apply(this, args);
      }`,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    }).catch((error) => {
      throw HANDLE_GONE.test(error.message) ? new Error(LEFT_MESSAGE) : error;
    });
    if (exceptionDetails) throw pageException(exceptionDetails);
    return result.value;
  } finally {
    // Remote handles pin their DOM nodes until released.
    cdp("Runtime.releaseObjectGroup", { objectGroup }).catch(ignore("the group goes with its page when the page is gone"));
  }
}

// Chrome's ways to say that the document of a node went away, also while it was at the command.
const isGone = (error) => error.message.includes(STALE_ELEMENT_MESSAGE) || /No node with given id|does not belong to the document|Frame is detached/i.test(error.message);

/** For the `catch` of a command about a node: says in the agent's terms that it is gone. @returns {never} */
export function rethrowGone(error) {
  throw isGone(error) ? new Error(STALE_ELEMENT_MESSAGE) : error;
}

// The document of a node from an earlier snapshot (see DOCUMENT_ID), null when the node is gone from it.
/** @returns {Promise<number | null>} */
export async function documentOf(cdp, backendNodeId) {
  try {
    return await callOn(cdp, backendNodeId, `function () { return ${DOCUMENT_ID}(this); }`);
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

// Center of the element's visible part: the part of its box inside the viewport of its frame session.
/** @param {{x: number, y: number}} [position] */
export async function elementCenter(cdp, backendNodeId, position = undefined) {
  await cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch((error) => {
    if (isUnresponsive(error)) throw error;
  });
  if (position) {
    const [{ model }, [width, height]] = await Promise.all([
      cdp("DOM.getBoxModel", { backendNodeId }),
      callOn(cdp, backendNodeId, "function () { return [this.clientWidth, this.clientHeight]; }"),
    ]);
    if (!width || !height) throw new Error("Cannot determine the padding box for position");
    return squareToQuad(model.padding)(position.x / width, position.y / height);
  }
  // Only a missing layout box means "not visible"; other failures (e.g. a lost debugger session) surface as they are.
  const [{ quads }, metrics] = await Promise.all([
    cdp("DOM.getContentQuads", { backendNodeId }).catch((error) => {
      if (/Could not compute content quads/i.test(error.message)) return { quads: [] };
      throw error;
    }),
    cdp("Page.getLayoutMetrics").catch(() => null),
  ]);
  const quad = quads?.find((q) => q.length === 8 && Math.abs((q[2] - q[0]) * (q[5] - q[1])) > 0) ?? quads?.[0];
  if (!quad) throw new Error("The element is not visible on the page (it has no layout box)");
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const viewport = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport;
  const left = Math.max(Math.min(...xs), 0);
  const top = Math.max(Math.min(...ys), 0);
  const right = Math.min(Math.max(...xs), viewport?.clientWidth ?? Infinity);
  const bottom = Math.min(Math.max(...ys), viewport?.clientHeight ?? Infinity);
  if (right <= left || bottom <= top) throw new Error("The element is outside the visible area of the page and could not be scrolled into view");
  return [(left + right) / 2, (top + bottom) / 2];
}

// An editor may update its document a moment after the input event.
const EDITOR_CHECKS = 6;
const EDITOR_CHECK_MS = 50;

// Sets a field's value. `send` is the tab's own sender: the browser routes its input to the focused frame.
export async function fillNode(cdp, send, id, value) {
  if (value === undefined || value === null) throw new Error(`The value to fill in is ${value}; nothing was changed. To empty a field, pass ""`);
  const result = await callOn(cdp, id, SET_VALUE, [value]);
  if (typeof result === "string") emitText(result);
  if (typeof result?.before !== "string") return;
  const text = String(value);
  await keepsFocus(cdp, id);
  if (text) await send("Input.insertText", { text });
  else await pressChord(send, "BackSpace");
  // Editors lay out paragraphs with line breaks of their own, so only the rest of the text is compared.
  const words = (shown) => shown.replace(/\s+/g, " ").trim();
  let shown = "";
  for (let check = 0; check < EDITOR_CHECKS; check++) {
    if (check) await new Promise((resolve) => setTimeout(resolve, EDITOR_CHECK_MS));
    shown = await callOn(cdp, id, EDITOR_TEXT);
    if (words(shown) === words(text)) return;
  }
  if (shown === result.before) throw new Error("The editor did not take the text");
  emitText(`The editor now shows ${JSON.stringify(shown.length > 200 ? `${shown.slice(0, 200)}…` : shown)}`);
}

// Verification between characters never refocuses. The page may have advanced to
// a different field and the remaining characters must not follow it.
const FOCUS_ELEMENT = `async function (verifyOnly) {
  const { el } = (${FIELD_STATE})(this);
  const focused = () => (${FOCUSED_TARGET})(el);
  const focus = function () {${OPT_OUT_OF_PASSWORD_MANAGERS}
    this.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.focus({ preventScroll: true });
  };
  if (!verifyOnly) {
    focus.call(el);
    if (!focused()) {
      const fields = el.querySelectorAll('input:not([type="hidden"]), textarea, select, [contenteditable=""], [contenteditable="true"]');
      if (fields.length === 1) focus.call(fields[0]);
    }
    await Promise.resolve();
  }
  return Boolean(focused());
}`;
// Run before a click that may focus a field.
const PREPARE_CLICK = `function () {${OPT_OUT_OF_PASSWORD_MANAGERS}
}`;

export async function focusNode(cdp, backendNodeId, verifyOnly = false) {
  if (!await callOn(cdp, backendNodeId, FOCUS_ELEMENT, [verifyOnly]))
    throw new Error("The element does not have keyboard focus. Input would go elsewhere. Use the field itself or click it first.");
}

// A page may pass the focus on a moment after the element got it.
const FOCUS_SETTLE_MS = 5;
/** Focuses the element and checks, right before input goes to it, that it kept the focus. */
export async function takeFocus(cdp, backendNodeId) {
  await focusNode(cdp, backendNodeId);
  await keepsFocus(cdp, backendNodeId);
}
async function keepsFocus(cdp, backendNodeId) {
  await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS));
  await focusNode(cdp, backendNodeId, true);
}

// A page that does not respond (the extension's error for a timed-out quick command).
const isUnresponsive = (error) => isUnresponsivePageError(error?.message);

export async function prepareClick(cdp, backendNodeId) {
  await callOn(cdp, backendNodeId, PREPARE_CLICK).catch((error) => {
    if (error.message.includes(STALE_ELEMENT_MESSAGE) || error.message.includes(LEFT_MESSAGE) || isUnresponsive(error)) throw error;
  });
}

// DOM hit testing can see an out-of-process document before the browser routes pointer input to it.
// Probe with moves only: retrying a press could perform a page action twice.
export async function watchFramePointer(cdp, backendNodeId) {
  const objectGroup = `pointer-${Math.random().toString(36).slice(2)}`;
  const { object } = await cdp("DOM.resolveNode", { backendNodeId, objectGroup });
  try {
    const { result, exceptionDetails } = await cdp("Runtime.callFunctionOn", {
      objectId: object.objectId, objectGroup,
      functionDeclaration: `function () {
        const doc = this.ownerDocument;
        const state = { received: false };
        const listener = event => { if (event.isTrusted) state.received = true; };
        doc.addEventListener('mousemove', listener, true);
        state.dispose = () => doc.removeEventListener('mousemove', listener, true);
        return state;
      }`,
    });
    if (exceptionDetails) throw pageException(exceptionDetails);
    const call = async (functionDeclaration) => {
      const reply = await cdp("Runtime.callFunctionOn", { objectId: result.objectId, functionDeclaration, returnByValue: true });
      if (reply.exceptionDetails) throw pageException(reply.exceptionDetails);
      return reply.result.value;
    };
    return {
      reset: () => call("function () { this.received = false; }"),
      received: () => call("function () { return this.received; }"),
      async dispose() {
        try { await call("function () { this.dispose(); }"); }
        finally { await cdp("Runtime.releaseObjectGroup", { objectGroup }); }
      },
    };
  } catch (error) {
    await cdp("Runtime.releaseObjectGroup", { objectGroup }).catch(ignore("the group goes with its page when the page is gone"));
    throw error;
  }
}

// What the hit test reports when no element is at the click point.
export const OFF_PAGE = "off-page";
// What it reports for a control that takes no clicks now, whatever is at the point.
export const DISABLED = "disabled";

// A point is meaningful only in the target document. Ask for a mapping first in a
// subframe, even when the parent is inaccessible to page JavaScript.
const HIT_TEST = `function ([x, y], mapped, mainSession) {
  // Text can stand directly in a shadow root, whose host then takes the click.
  const target = this.nodeType === 1 ? this : this.parentElement ?? this.parentNode?.host;
  if (!target?.isConnected) throw new Error(${JSON.stringify(STALE_ELEMENT_MESSAGE)});
  // A direct child in its own session is already using its own viewport.
  if (!mapped && window !== top && (mainSession || parent !== top)) return { width: innerWidth, height: innerHeight };
  if (target.closest("button:disabled") || target.matches(":disabled, [aria-disabled=true i]")) return ${JSON.stringify(DISABLED)};
  const deepHit = (doc) => {
    let hit = doc.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  // Follow content through slots and shadow hosts. An icon or label can stand for its
  // control, but a button in a card or a link in a label has its own action.
  const actionRole = /^(button|link|checkbox|radio|switch|textbox|searchbox|combobox|listbox|option|menuitem|menuitemcheckbox|menuitemradio|tab|treeitem|slider|spinbutton)(?:\\s|$)/i;
  const reaches = (hit, el) => {
    if (!hit) return false; // the point is outside the document
    for (let node = hit; node; node = node.assignedSlot ?? node.parentNode ?? node.host) {
      if (node === el || (node.localName === "label" && node.control === el) || (el.localName === "label" && el.control === node)) return true;
      if (node.matches?.("button, input, select, textarea, a[href], area[href], summary, iframe, video[controls], audio[controls], [contenteditable]:not([contenteditable=false])")
        || (node.localName === "label" && node.control) || actionRole.test(node.getAttribute?.("role")?.trim())) break;
    }
    // A closed or built-in shadow tree may expose only the host at the click point.
    let crossed = false;
    for (let node = el; node; ) {
      if (node === hit && crossed) return true;
      if (node.parentNode instanceof ShadowRoot) crossed = true;
      node = node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentNode;
    }
    return false;
  };
  const describe = (hit) => {
    const classes = typeof hit.className === "string" ? hit.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
    return "<" + hit.localName + (hit.id ? "#" + hit.id : "") + classes.map((c) => "." + c).join("") + ">";
  };
  const hit = deepHit(target.ownerDocument);
  if (!hit) return ${JSON.stringify(OFF_PAGE)};
  return reaches(hit, target) ? null : describe(hit);
}`;

// null confirms delivery, a string names the obstruction. Missing geometry or frame
// identity is an error, never permission to press. All quads use session coordinates.
// `cdp` may be bound to the target node's document; `parentCdp` stays unbound for same-process parent frames.
export async function coveringElement(cdp, backendNodeId, point, mainSession, depth = 0, parentCdp = cdp) {
  const test = (at, mapped) => callOn(cdp, backendNodeId, HIT_TEST, [at, mapped, mainSession]);
  const result = await test(point, false);
  if (result === null || typeof result === "string") return result;
  // Unlike getAXNodeAndAncestors, this works without enabling AX events in a child session.
  const { nodes } = await parentCdp("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true });
  const frameId = nodes.find(node => node.frameId)?.frameId;
  if (!frameId || depth >= 32) throw new Error("Cannot verify the frame under the pointer");
  // An out-of-process session starts in a subframe. Tab.coveringAt checks its parent.
  if (!mainSession && (await parentCdp("Page.getFrameTree")).frameTree.frame.id === frameId) return test(point, true);
  const owner = await parentCdp("DOM.getFrameOwner", { frameId });
  const obstruction = await coveringElement(parentCdp, owner.backendNodeId, point, mainSession, depth + 1, parentCdp);
  if (obstruction) return obstruction;
  const { model } = await parentCdp("DOM.getBoxModel", { backendNodeId: owner.backendNodeId });
  const [u, v] = quadToSquare(model.content)(point[0], point[1]);
  if (!Number.isFinite(u + v)) throw new Error("Cannot verify the frame geometry under the pointer");
  return test([u * result.width, v * result.height], true);
}
