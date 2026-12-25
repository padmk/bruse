// Finds text in a page's element tree (see simplifyTree in ax-tree.mjs) and chooses how much of the
// surroundings to show with it.

import { clip } from "./ax-tree.mjs";
import { isRegExp } from "./locator.mjs";

// Elements that stand for one item of a list or table: a match inside is shown with all of it.
const ITEM_ROLES = new Set(["row", "listitem", "article", "option", "treeitem", "menuitem", "alert", "dialog", "alertdialog"]);
const MAX_ITEM_LINES = 40;
// Without such an item a match is shown with what surrounds it, up to this many lines.
const MAX_CONTEXT_LINES = 8;

const flat = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** @typedef {string | RegExp} TextPattern a string matches anywhere, ignoring case */

/** @param {TextPattern} pattern @returns {(text: string) => boolean} */
export function textMatcher(pattern) {
  if (isRegExp(pattern)) return (text) => text.search(pattern) !== -1;
  const wanted = flat(pattern).toLowerCase();
  if (typeof pattern !== "string" || !wanted) throw new Error("Pass the text to look for as a string or a regular expression");
  return (text) => text.toLowerCase().includes(wanted);
}

const ownTexts = ({ node, attrs }) => [node.name?.value, node.value?.value, node.description?.value, attrs.placeholder].map(flat).filter(Boolean);

// An element's running text: its own, for a text node, and that of its children, so that a match may span
// several elements.
const runningText = ({ node }, inner) => [node.role?.value === "StaticText" ? flat(node.name?.value) : "", ...inner].filter(Boolean).join(" ");

// Whether anything in an element tree matches, element by element as in pickText, so that an anchored
// pattern means the same here and there. The page's own title counts too.
/** @param {object | null} root @param {(text: string) => boolean} matches */
export function hasText(root, matches) {
  let found = false;
  const visit = (element) => {
    const text = runningText(element, element.children.map(visit));
    found ||= matches(text) || ownTexts(element).some(matches);
    return text;
  };
  if (root) visit(root);
  return found;
}

// All text of an element tree, not cut short, for noticing that any of it changed.
/** @param {object | null} root */
export function pageText(root) {
  const running = [];
  const own = [];
  const visit = (element) => {
    if (element.node.role?.value === "StaticText") running.push(flat(element.node.name?.value));
    else own.push(...ownTexts(element));
    for (const child of element.children) visit(child);
  };
  if (root) visit(root);
  return `${running.join(" ")}\n${own.join("\n")}`;
}

// The parts of the tree to show for a text: the smallest elements that contain it, each with its item or
// its close surroundings.
/** @param {TextPattern} pattern @param {number} limit */
export function pickText(pattern, limit) {
  const matches = textMatcher(pattern);
  return (root) => {
    const info = new Map(); // element -> { parent, size }
    const found = [];
    // Returns the element's running text and whether it or something inside it matched.
    const visit = (element, parent) => {
      const entry = { parent, size: 1 };
      info.set(element, entry);
      const inner = [];
      let matched = false;
      for (const child of element.children) {
        const part = visit(child, element);
        inner.push(part.text);
        matched ||= part.matched;
        entry.size += info.get(child).size;
      }
      const text = runningText(element, inner);
      if (!matched && parent && (ownTexts(element).some(matches) || matches(text))) {
        found.push(element);
        matched = true;
      }
      return { text, matched };
    };
    visit(root, null);
    const surroundings = (element) => {
      for (let at = element; at; at = info.get(at).parent) {
        if (info.get(at).size > MAX_ITEM_LINES) break;
        if (ITEM_ROLES.has(at.node.role?.value)) return at;
      }
      let best = element;
      for (let at = element; at && at !== root && info.get(at).size <= MAX_CONTEXT_LINES; at = info.get(at).parent) best = at;
      return best;
    };
    const within = (element, part) => {
      for (let at = element; at; at = info.get(at).parent) if (at === part) return true;
      return false;
    };
    let parts = [];
    let shown = 0;
    for (const element of found) {
      if (!parts.some((part) => within(element, part))) {
        if (parts.length >= limit) continue;
        const part = surroundings(element);
        parts = [...parts.filter((other) => !within(other, part)), part];
      }
      shown++;
    }
    const what = isRegExp(pattern) ? String(pattern) : JSON.stringify(clip(pattern));
    if (!found.length) return { parts, note: `Nothing on the page matches ${what}. Content that loads on scrolling, or a cross-origin frame that is not included, may still hold it.` };
    const rest = shown < found.length ? `; the first ${shown} are shown, pass { limit } or a longer text for others` : "";
    return { parts, note: `${found.length} match${found.length === 1 ? "" : "es"} for ${what}${rest}:` };
  };
}

// The part of the tree under an element number.
/** @param {number} index */
export function pickNumber(index) {
  return (root, indexOf) => {
    const search = (element) => {
      if (indexOf(element) === index) return element;
      for (const child of element.children) {
        const hit = search(child);
        if (hit) return hit;
      }
      return null;
    };
    const part = search(root);
    if (!part) throw new Error(`Element ${index} is not on the page anymore; call getAXState() or find() again`);
    return { parts: [part], note: "" };
  };
}
