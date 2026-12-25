// Accessibility snapshots of a page in an indented, numbered text form. Element numbers stay stable
// for the same DOM node across snapshots of one document, so later snapshots can be reported as a
// diff (~ changed, + added, removed ranges). Child frames that share the page's process are included.

import { PASSWORD_MANAGER_ELEMENTS } from "../../extension/shared.js";
import { rethrowGone } from "./elements.mjs";

const MAX_LINES = 3000;
// A transcript can be one large status region. Give feedback its own allowance
// so that it cannot displace a control in the compact view.
const MAX_MESSAGE_LINES = 40;
// Text fields and the focused element still listed after MAX_LINES; see keepPastLimit.
const MAX_KEPT_PAST_LIMIT = 20;
// A listing longer than SHORTEN_FROM characters shows only the ends of its long lists and tables: a chat's
// latest messages are at the end, a table's order shows at the start.
const SHORTEN_FROM = 6_000;
const LONG_LIST = 20;
const SHOWN_FIRST = 6;
const SHOWN_LAST = 4;
// A whole view still longer than SHORTEN_FROM is folded to about this length: every region keeps a share, so
// that the controls around an article stay in view, and what is left out is a find() or a read of its region
// away. Text new to the agent costs many times more than another short call does.
const VIEW_CHARS = 5_000;
const MANY_CHANGES = 100;
// The least an item gets of its region's share; when there are too many items for that, the middle ones go.
const LEAST_SHARE = 160;
const LEFT_OUT = "Not all is shown: find(text) shows what a part marked … holds, getAXState({ within: number }) all of it.";
// Runs of these are content of their own, not items of a list.
const MESSAGE_ROLES = new Set(["alert", "dialog", "alertdialog"]);
const NOT_ITEMS = new Set(["StaticText", "heading", "paragraph", "link", "button"]);
const MAX_TEXT = 300;
// A text is shown up to this length when the whole reply stays short, as an answer in a chat should be read in
// one go. Changes past MAX_TEXT count in any case.
const MAX_LONG_TEXT = 6_000;
const SHORT_REPLY = 10_000;
// The same where the agent asks for everything: what one call can return, with room for the rest of its output.
const FULL_REPLY = 28_000;
const MAX_HELP = 80;
const SKIPPED_ROLES = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
// Wrappers without their own meaning; unnamed ones are flattened unless they group several children.
const TRANSPARENT_ROLES = new Set(["generic", "none", "presentation", "group", "listitem", "paragraph", "section", "Section", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "Pre", "time", "Abbr", "emphasis", "strong", "code", "mark", "subscript", "superscript", "DescriptionListTerm", "DescriptionListDetail", "blockquote", "figure", "Ruby", "label", "LabelText"]);
// What reads as one line: a paragraph, an item, a table row. Its texts and links come together in it (see oneLine).
const CELL_ROLES = new Set(["cell", "columnheader", "rowheader", "LayoutTableCell"]);
const LINE_ROLES = new Set(["paragraph", "listitem", "article", "heading", "row", "LayoutTableRow", "blockquote", "Pre", "term", "definition", "DescriptionListTerm", "DescriptionListDetail", "Figcaption", "caption", ...CELL_ROLES]);
// Unnamed boxes side by side, at least this many, are items as well: a shop's products, a feed's posts.
const MIN_BOXES = 3;
// What a line may hold inside it besides texts and controls.
const INNER_ROLES = new Set([...TRANSPARENT_ROLES, ...CELL_ROLES, "heading", "form", "term", "definition"]);
// Of these only prose may make a longer line; an item or a row of more than this is a part of the page of its own.
const PROSE_ROLES = new Set(["paragraph", "blockquote", "Pre"]);
const MAX_ITEM_LINE = 600;
const CONTROL_CHARS = 12;
const MAX_OPTIONS_TEXT = 160;
const MIN_REPEATED = 150;
const REPEATED_ROLES = new Set(["navigation", "contentinfo", "banner"]);
// Characters of icon fonts, which say nothing without the font.
const ICON_GLYPHS = /[\u{E000}-\u{F8FF}]/gu;
const ROLE_LABELS = {
  StaticText: "text",
  textbox: "text field",
  searchbox: "search text field",
  combobox: "combo box",
  PopUpButton: "pop up button",
  ComboBoxMenuButton: "pop up button",
  ComboBoxGrouping: "combo box",
  radio: "radio button",
  spinbutton: "stepper",
  img: "image",
  list: "content list",
  listbox: "list",
  tablist: "tab group",
  tabpanel: "tab panel",
  menubar: "menu bar",
  menuitem: "menu item",
  menuitemcheckbox: "menu item checkbox",
  menuitemradio: "menu item radio",
  columnheader: "column header",
  rowheader: "row header",
  gridcell: "cell",
  contentinfo: "footer",
  alertdialog: "alert dialog",
  Iframe: "frame",
  IframePresentational: "frame",
  LabelText: "label",
  LayoutTable: "container",
  LayoutTableRow: "container",
  LayoutTableCell: "container",
  generic: "container",
  group: "container",
  none: "container",
  presentation: "container",
  listitem: "list item",
  paragraph: "text group",
  DisclosureTriangle: "disclosure triangle",
  progressbar: "progress indicator",
  scrollbar: "scroll bar",
  tree: "outline",
  treeitem: "row",
};
const EXTENSION_UI_TAGS = new RegExp(PASSWORD_MANAGER_ELEMENTS, "i");
const EXTENSION_UI_IDS = /^(1p-|op-button|__lpform|bit-notification|protonpass-)/i;
const STRUCTURAL_ROLES = new Set(["row", "cell", "gridcell", "generic", "group", "list", "listitem", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "paragraph", "section", "region", "rowgroup", "table"]);
const SETTABLE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider", "checkbox", "radio", "switch", "listbox", "ComboBoxMenuButton"]);
const CONTROL_ROLES = new Set([...SETTABLE_ROLES, "button", "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "DisclosureTriangle", "PopUpButton"]);

function interactive(node) {
  return CONTROL_ROLES.has(node.role?.value) || property(node, "focusable") || property(node, "focused") || property(node, "editable");
}
const STATE_NAMES = { disabled: "disabled", checked: "checked", selected: "selected", pressed: "pressed", required: "required", readonly: "read only", invalid: "invalid" };

export function clip(text, max = MAX_TEXT) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// The last path segment of a URL as a page name: "/wiki/Free_content" is "Free content".
function pageNameOf(url) {
  try {
    const segment = new URL(url).pathname.replace(/\/+$/, "").split("/").pop() ?? "";
    return clip(decodeURIComponent(segment).replaceAll("_", " "), MAX_HELP);
  } catch {
    return "";
  }
}

function shortUrl(url) {
  return String(url).replace(/^https?:\/\//, "").replace(/^www\./, "");
}

// Link targets on the page's own host are shown as a path, others as host and path.
/** @param {string} url @param {URL | null} pageUrl */
function linkTarget(url, pageUrl) {
  try {
    const { host, pathname, search, hash } = new URL(url);
    if (host === pageUrl?.host) return clip(readable(hash && pathname === pageUrl.pathname && search === pageUrl.search ? hash : `${pathname}${search}${hash}`), 80);
  } catch {
    // Not an absolute URL: it is shown as it is.
  }
  return clip(readable(shortUrl(url)), 100);
}

// Letters outside ASCII as themselves instead of percent codes, which are long and tell a reader nothing. The
// address stays valid: codes of ASCII characters, such as a space or a slash, stay.
/** @param {string} url */
function readable(url) {
  return url.replace(/(?:%[89a-f][0-9a-f])+/gi, (codes) => {
    try {
      return decodeURIComponent(codes);
    } catch {
      return codes; // not UTF-8
    }
  });
}

export function property(node, name) {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

const sessionKey = (sessionId) => sessionId ?? "main";

// Records DOM attributes of one document, keyed by session and backend node ID, and adds the key of every
// element, also hidden ones, to `domNodes` (see domNodeKey).
function collectAttributes(domRoot, sessionId, attributes, domNodes, frameKey) {
  const walk = (domNode) => {
    if (domNode.attributes) {
      domNodes.add(`${frameKey}:${domNode.backendNodeId}`);
      const attrs = {};
      for (let i = 0; i < domNode.attributes.length; i += 2) attrs[domNode.attributes[i]] = domNode.attributes[i + 1];
      attributes.set(`${sessionKey(sessionId)}:${domNode.backendNodeId}`, { id: attrs.id, placeholder: attrs.placeholder, tag: domNode.localName });
    }
    for (const child of domNode.children ?? []) walk(child);
    if (domNode.contentDocument) walk(domNode.contentDocument);
    for (const shadow of domNode.shadowRoots ?? []) walk(shadow);
  };
  walk(domRoot);
}

// The frames of a Page.getFrameTree result, parents before children; none without a tree.
/** @returns {{ id: string, url: string, loaderId?: string }[]} */
const framesOf = (tree) => (tree ? [tree.frame, ...(tree.childFrames ?? []).flatMap(framesOf)] : []);

// Collects the AX trees of the main frame, of same-process child frames, and of cross-origin frames
// that run in their own process (`outOfProcessFrames`: [{ frameId, sessionId, parentSessionId, url }]),
// plus DOM attributes. `cdpFor(sessionId)` returns a sender for that frame session (null: main).
export async function fetchPageTree(cdpFor, outOfProcessFrames = []) {
  const main = cdpFor(null);
  // Every frame's loader is read before its accessibility tree, and again afterwards (see
  // dropLoadersThatChanged), so a tree is never labeled with a loader of a later document.
  const { frameTree } = await main("Page.getFrameTree");
  const [{ root: domRoot }, { nodes: mainNodes }] = await Promise.all([
    main("DOM.getDocument", { depth: -1, pierce: true }),
    main("Accessibility.getFullAXTree"),
  ]);
  const attributes = new Map();
  const domNodes = new Set();
  collectAttributes(domRoot, null, attributes, domNodes, "main");

  const frames = framesOf(frameTree);
  const remote = new Map(outOfProcessFrames.map((frame) => [frame.frameId, frame]));
  for (const frame of outOfProcessFrames) if (!frames.some((f) => f.id === frame.frameId)) frames.push({ id: frame.frameId, url: frame.url });

  const trees = []; // { frameId, loaderId, sessionId, nodes, ownerKey, main }
  const unavailableFrames = [];
  // Reads a frame that shares its process with the main frame (`sessionId` null) or a cross-origin one.
  const readLocal = async (frame, sessionId) => {
    const cdp = cdpFor(sessionId);
    try {
      const [{ nodes }, { backendNodeId }] = await Promise.all([cdp("Accessibility.getFullAXTree", { frameId: frame.id }), cdp("DOM.getFrameOwner", { frameId: frame.id })]);
      trees.push({ frameId: frame.id, loaderId: frame.loaderId, sessionId, nodes, ownerKey: `${sessionKey(sessionId)}:${backendNodeId}` });
    } catch {
      unavailableFrames.push(frame);
    }
  };
  await Promise.all(
    frames.map(async (frame, index) => {
      if (index === 0) {
        trees.push({ frameId: frame.id, loaderId: frame.loaderId, sessionId: null, nodes: mainNodes, ownerKey: null, main: true });
        return;
      }
      const remoteFrame = remote.get(frame.id);
      if (!remoteFrame) return readLocal(frame, null);
      try {
        const child = cdpFor(remoteFrame.sessionId);
        const parent = cdpFor(remoteFrame.parentSessionId);
        const { frameTree: own } = await child("Page.getFrameTree");
        const [{ nodes }, { root }, { backendNodeId }] = await Promise.all([
          child("Accessibility.getFullAXTree"),
          child("DOM.getDocument", { depth: -1, pierce: true }),
          parent("DOM.getFrameOwner", { frameId: frame.id }),
        ]);
        collectAttributes(root, remoteFrame.sessionId, attributes, domNodes, frame.id);
        trees.push({ frameId: frame.id, loaderId: own.frame.loaderId, sessionId: remoteFrame.sessionId, nodes, ownerKey: `${sessionKey(remoteFrame.parentSessionId)}:${backendNodeId}` });
      } catch {
        unavailableFrames.push(frame);
      }
    }),
  );

  // Frames inside a cross-origin frame that share its process are reached through that frame's session.
  await Promise.all(
    outOfProcessFrames.map(async ({ sessionId }) => {
      const { frameTree: remoteTree } = await cdpFor(sessionId)("Page.getFrameTree").catch(() => ({ frameTree: null }));
      const nested = framesOf(remoteTree).slice(1).filter((frame) => !remote.has(frame.id));
      await Promise.all(nested.map((frame) => readLocal(frame, sessionId)));
    }),
  );
  await dropLoadersThatChanged(cdpFor, outOfProcessFrames, trees);
  const included = new Set(trees.map((tree) => tree.frameId));
  return {
    loaderId: frameTree.frame.loaderId,
    url: frameTree.frame.url,
    // A frame session's ID changes when the debugger attaches again; its frame ID does not.
    sessionFrames: new Map(outOfProcessFrames.map((frame) => [frame.sessionId, frame.frameId])),
    trees,
    attributes,
    domNodes,
    unavailableFrames: [...new Map(unavailableFrames.filter((f) => !included.has(f.id)).map((f) => [f.id, f.url])).values()],
  };
}

// A frame's loader is read before its accessibility tree; a frame that navigated meanwhile would label
// nodes of its new document with the old loader. The loaders are read again afterwards, and a tree whose
// frame changed loader, or whose loader cannot be read, keeps none: its elements are then never matched
// as replacements (see findReplacement).
async function dropLoadersThatChanged(cdpFor, outOfProcessFrames, trees) {
  const loaders = new Map(); // session key -> Map frameId -> loaderId
  const read = async (sessionId) => {
    const { frameTree } = await cdpFor(sessionId)("Page.getFrameTree").catch(() => ({ frameTree: null }));
    loaders.set(sessionKey(sessionId), new Map(framesOf(frameTree).map((frame) => [frame.id, frame.loaderId])));
  };
  await Promise.all([read(null), ...outOfProcessFrames.map((frame) => read(frame.sessionId))]);
  for (const tree of trees) {
    const now = loaders.get(sessionKey(tree.sessionId))?.get(tree.frameId);
    if (!now || now !== tree.loaderId) tree.loaderId = null;
  }
}

// Builds the simplified element tree: { key, node, sessionId, attrs, children }.
export function simplifyTree(page) {
  const frameRoots = new Map(); // owner key -> [AX roots of child frames]
  const frameInfo = new Map(); // frameId -> { byId, sessionId }
  let mainRoot = null;
  for (const tree of page.trees) {
    frameInfo.set(tree.frameId, { byId: new Map(tree.nodes.map((node) => [node.nodeId, node])), sessionId: tree.sessionId, loaderId: tree.loaderId });
    const root = tree.nodes.find((node) => !node.parentId) ?? tree.nodes[0];
    if (tree.main) mainRoot = { root, frameId: tree.frameId };
    else if (root) frameRoots.set(tree.ownerKey, [...(frameRoots.get(tree.ownerKey) ?? []), { root, frameId: tree.frameId }]);
  }
  if (!mainRoot?.root) return null;

  const simplify = (node, frameId) => {
    if (!node) return [];
    const role = node.role?.value ?? "";
    if (SKIPPED_ROLES.has(role)) return [];
    const { byId, sessionId } = frameInfo.get(frameId);
    // An editable field shows its text as its value; its inner nodes only repeat it.
    const fieldRoot = !node.ignored && property(node, "editable");
    const gaps = []; // where in a table's row an empty cell was
    let children = fieldRoot ? [] : (node.childIds ?? []).flatMap((id, _, ids) => {
      const inner = simplify(byId.get(id), frameId);
      if (role === "row" && !inner.length && (CELL_ROLES.has(byId.get(id)?.role?.value) || byId.get(id)?.role?.value === "gridcell")) gaps.push(ids.indexOf(id));
      return inner;
    });
    for (const frame of frameRoots.get(`${sessionKey(sessionId)}:${node.backendDOMNodeId}`) ?? []) children = children.concat(simplify(frame.root, frame.frameId));
    if (node.ignored) return children;
    // Password manager buttons and live regions injected into the page are not part of it.
    const attrs = page.attributes.get(`${sessionKey(sessionId)}:${node.backendDOMNodeId}`);
    if (attrs && (EXTENSION_UI_TAGS.test(attrs.tag ?? "") || EXTENSION_UI_IDS.test(attrs.id ?? ""))) return [];
    const name = clip(node.name?.value ?? "");
    if (TRANSPARENT_ROLES.has(role) && !name && !property(node, "focusable")) return children.length >= 2 ? [entry(node, frameId, children)] : children;
    if (role === "StaticText" && !name) return [];
    // Empty structural cells, rows and wrappers carry nothing.
    if (!name && !children.length && STRUCTURAL_ROLES.has(role) && !property(node, "focusable")) return [];
    // Unlabeled images carry nothing a reader can use.
    if ((role === "image" || role === "img") && !name && !children.length) return [];
    // Text leaves that repeat part of this element's name, or the value of an editable field, add nothing.
    const editable = property(node, "editable") || SETTABLE_ROLES.has(role);
    children = children.filter((child) => {
      if (editable && child.node.role?.value === "StaticText" && !child.children.length) return false;
      return !(name && repeats(child, wording(node)));
    });
    return [{ ...entry(node, frameId, children), gaps }];
  };
  // Element keys name a frame session by its frame, so element numbers survive a new debugger session.
  const frameKey = (sessionId) => (sessionId ? (page.sessionFrames.get(sessionId) ?? sessionId) : "main");
  const entry = (node, frameId, children) => {
    const { sessionId, loaderId } = frameInfo.get(frameId);
    return {
      // The document the element belongs to: its own frame (also for frames that share the page's
      // process) and the load of that frame.
      documentFrameId: frameId,
      loaderId,
      // Nodes without a DOM node get a key from their position when the tree is rendered.
      key: node.backendDOMNodeId !== undefined ? `b${frameKey(sessionId)}:${node.backendDOMNodeId}` : null,
      node,
      sessionId,
      frameId: sessionId ? page.sessionFrames.get(sessionId) : null,
      attrs: page.attributes.get(`${sessionKey(sessionId)}:${node.backendDOMNodeId}`) ?? {},
      children,
    };
  };
  const [root] = simplify(mainRoot.root, mainRoot.frameId);
  return root ?? null;
}

// Whether an element only repeats parts of a name: a text or picture of it, or a plain wrapper of such.
function repeats({ node, children }, name) {
  const role = node.role?.value ?? "";
  if ((role === "StaticText" || role === "image" || role === "img") && !children.length) return name.includes(wording(node));
  return TRANSPARENT_ROLES.has(role) && !wording(node) && !property(node, "focusable") && children.length > 0 && children.every((child) => repeats(child, name));
}

const wording = (node) => clip(node.name?.value ?? "", MAX_LONG_TEXT);
const fieldText = (node) => clip(node.value?.value ?? "", MAX_LONG_TEXT);

// The line of an element whose full wording or value says more than `describe` shows by itself, or null.
function longText(element, pageUrl, brief = false) {
  const { node } = element;
  return Math.max(wording(node).length, fieldText(node).length) > MAX_TEXT + 1 ? describe(element, pageUrl, MAX_LONG_TEXT, brief) : null;
}

// What even the long line leaves out: never shown, but a change there is a change.
const unshown = ({ name, value }) => [name, value].map((text) => String(text?.value ?? "").slice(MAX_LONG_TEXT)).join("\n");

// What an element is and the state it is in, such as `button (disabled)`.
function roleAndStates(node) {
  const role = node.role?.value ?? "unknown";
  const states = [];
  if ((SETTABLE_ROLES.has(role) || property(node, "editable")) && !property(node, "disabled") && !property(node, "readonly")) states.push("settable");
  for (const [name, text] of Object.entries(STATE_NAMES)) {
    const value = property(node, name);
    if (value === true || value === "true") states.push(text);
    else if (value === "mixed") states.push(`${text}: mixed`);
  }
  const expanded = property(node, "expanded");
  if (expanded === true) states.push("expanded");
  else if (expanded === false) states.push("collapsed");
  return `${ROLE_LABELS[role] ?? role}${states.length ? ` (${states.join(", ")})` : ""}`;
}

// `brief` leaves out the address of a link that has a name.
function describe(element, pageUrl, maxText = MAX_TEXT, brief = false) {
  const { node, attrs } = element;
  const role = node.role?.value ?? "unknown";
  if (role === "RootWebArea" || role === "WebArea") return `AXWebArea ${clip(node.name?.value ?? "")}, URL: ${shortUrl(property(node, "url") ?? "")}`;
  const editable = property(node, "editable");
  const parts = [];
  const name = clip(node.name?.value ?? "", maxText);
  const value = clip(node.value?.value ?? "", maxText);
  const url = property(node, "url");
  const level = property(node, "level");
  if (name) parts.push(name);
  if (role === "heading" && level) parts.push(`Value: ${level}`);
  // An image's URL is its source file, which a reader of the tree does not act on.
  else if (url && !(brief && name) && role !== "image" && role !== "img") parts.push(`Value: ${linkTarget(url, pageUrl)}`);
  else if (value && value !== name) parts.push(`Value: ${value}`);
  if (!value && attrs.placeholder && attrs.placeholder !== name) parts.push(`Placeholder: ${clip(attrs.placeholder)}`);
  // A description (usually a title tooltip) is cut short, and left out when it only repeats the name or
  // the page a link leads to, as Wikipedia's link titles do. The shortcut some titles end with is for the user's keyboard.
  const description = clip(String(node.description?.value ?? "").replace(/\s*\[(?:\w+-)*\S\]$/, ""), MAX_HELP + (name.endsWith("…") ? name.length : 0));
  // Of one that goes on where a name was cut short, only the rest.
  const cut = name.endsWith("…") && description.startsWith(name.slice(0, -1)) ? `…${description.slice(name.length - 1)}` : description;
  if (cut.length > 1 && description !== name && !(url && description === pageNameOf(url))) parts.push(`Help: ${cut}`);
  if (attrs.id && !name && (SETTABLE_ROLES.has(role) || role === "button" || editable)) parts.push(`ID: ${attrs.id}`);

  return `${roleAndStates(node)}${parts.length ? ` ${parts.join(", ")}` : ""}`;
}

/** @typedef {{ line: (whole: boolean) => string, covered: string[] }} Line */

// The elements that a whole view shows in one line with all they hold: `67 row: [69 link notes.txt] | 2 KB`. A
// number in brackets is an element to act on; plain texts and cells go without theirs. Returns the line and
// the elements it covers, by the key of the element it stands for.
/** @param {any} root @param {Map<string, any>} current @param {URL | null} pageUrl @returns {Map<string, Line>} */
function oneLine(root, current, pageUrl) {
  const lines = new Map();
  // The element within a line, or null when it needs lines of its own: a text field, a group with a state or more.
  /** @param {any} element @param {boolean} whole @param {Map<string, string>} links the names of the links before it in the line, by address and state */
  const within = (element, whole, links) => {
    const { node, children } = element;
    const role = node.role?.value ?? "";
    const now = current.get(element.key);
    if (!now || now.stays) return null;
    if (role === "StaticText") return children.length ? null : clip(String(node.name?.value ?? "").replace(ICON_GLYPHS, ""), whole ? MAX_LONG_TEXT : MAX_TEXT);
    const name = wording(node);
    const wrapper = INNER_ROLES.has(role) && !property(node, "focusable") && (role === "heading" || isPlain(element, pageUrl));
    if (!wrapper) {
      if (children.length) return null;
      // A card often links to its page twice, by its picture and by its title, one of them perhaps cut short. A
      // link that only runs a script of the page, such as "#", may do another thing under the same name.
      const url = role === "link" && leadsAway(property(node, "url"), pageUrl) ? `${roleAndStates(node)} ${property(node, "url")}` : null;
      const start = name.replace(/\s*(?:…|\.\.\.)$/, "");
      const earlier = url && name ? links.get(url) : undefined;
      if (earlier !== undefined && (earlier === name || (start !== name && earlier.startsWith(start)))) return "";
      if (url) links.set(url, name);
      return `[${now.brief ?? now.line}]`;
    }
    if (!children.length) return name;
    const parts = children.map((child) => within(child, whole, links)).filter((part) => part !== "");
    if (parts.includes(null)) return null;
    return name && !children.map(words).join(" ").includes(name) ? `(${name}) ${parts.join(" ")}` : parts.join(" ");
  };
  // The line of an element whose name is given before it.
  const withoutName = ({ key, node }) => {
    const { index, brief, line } = current.get(key);
    const start = `${index} ${roleAndStates(node)}`;
    return start + (brief ?? line).slice(start.length + 1 + clip(node.name?.value ?? "").length);
  };
  const lineOf = (element, whole, isBox = false) => {
    const { node, children } = element;
    const role = node.role?.value ?? "";
    const { index, brief, line, stays } = current.get(element.key);
    if (role === "combobox" || role === "PopUpButton" || role === "ComboBoxMenuButton") {
      const options = property(node, "expanded") === true ? null : optionsOf(children);
      return options && `${brief ?? line}, Options: ${options}`;
    }
    if (!(LINE_ROLES.has(role) || isBox) || stays) return null;
    const links = new Map();
    const parts = children.map((child) => within(child, whole, links));
    if (parts.includes(null)) return null;
    const isRow = role === "row" || role === "LayoutTableRow";
    // The text beside a control that only repeats its name, as a label does.
    children.forEach((child, i) => {
      const beside = [children[i - 1], children[i + 1]].filter((other) => other && !other.children.length && other.node.role?.value !== "StaticText");
      if (child.node.role?.value === "StaticText" && beside.some((other) => wording(other.node) === wording(child.node))) parts[i] = "";
    });
    // The empty cells keep their places, so that a value stays under its column.
    for (const at of element.gaps ?? []) parts.splice(at, 0, "");
    const text = isRow ? parts.join(" | ").replace(/[ |]+$/, "") : parts.filter(Boolean).join(" ");
    if (!text) return null;
    const own = wording(node);
    // A heading that is a link, a cell that holds one: the name comes once.
    const only = children.length === 1 && own && words(children[0]) === own ? children[0] : null;
    if (role === "heading") return only && text.startsWith("[") ? `${brief ?? line} [${withoutName(only)}]` : null;
    if (!PROSE_ROLES.has(role) && text.length > MAX_ITEM_LINE) return null;
    if (!isPlain(element, pageUrl) && !isRow) return null;
    // The name comes once, the states stay.
    const unnamed = { ...node, name: undefined, description: node.description?.value === node.name?.value ? undefined : node.description };
    const label = own && children.map(words).join(" ").includes(own) ? `${index} ${describe({ ...element, node: unnamed }, pageUrl, MAX_TEXT, true)}` : (brief ?? line);
    return `${label}: ${text}`;
  };
  // A menu given again, as many pages do at their end, is named by the number of the first one.
  const menus = new Map();
  const again = (element) => {
    const { index, brief, line } = current.get(element.key);
    // Equal links lead to one place, but equal buttons and links to a script may act on different things, as the
    // pages of two tables.
    const own = (one) => one.node.role?.value === "button" || (one.node.role?.value === "link" && !leadsAway(property(one.node, "url"), pageUrl)) || property(one.node, "focused") || one.children.some(own);
    const content = (one) => `${describe(one, pageUrl)}(${one.children.map(content).join()})`;
    if (!REPEATED_ROLES.has(element.node.role?.value ?? "") || !element.children.length || own(element)) return null;
    const all = content(element);
    const first = menus.get(all);
    if (first === undefined) menus.set(all, index);
    return first === undefined || all.length < MIN_REPEATED ? null : `${brief ?? line}: the same as ${first}`;
  };
  const isUnnamedBox = ({ node, children }) => TRANSPARENT_ROLES.has(node.role?.value ?? "") && !wording(node) && children.length > 1;
  const visit = (element, isBox) => {
    if (!current.has(element.key)) return;
    const copy = again(element);
    if (copy || (element.children.length && lineOf(element, false, isBox))) {
      const covered = [];
      const cover = (child) => {
        covered.push(child.key);
        child.children.forEach(cover);
      };
      element.children.forEach(cover);
      if (covered.every((key) => current.has(key))) {
        lines.set(element.key, { line: (whole) => copy ?? lineOf(element, whole, isBox), covered });
        return;
      }
    }
    const boxes = element.children.filter(isUnnamedBox);
    for (const child of element.children) visit(child, boxes.length >= MIN_BOXES && boxes.includes(child));
  };
  visit(root, false);
  return lines;
}

// Whether a view shows an element with all it holds in one line, by its roles and the length of its text.
/** @param {any} element @param {number} length */
export function isOneLine({ node, children }, length) {
  const controls = (child) => (child.children.length ? child.children.reduce((sum, one) => sum + controls(one), 0) : child.node.role?.value === "StaticText" ? 0 : 1);
  // Each control brings its number and role along.
  if (!PROSE_ROLES.has(node.role?.value) && length + CONTROL_CHARS * controls({ node, children }) > MAX_ITEM_LINE) return false;
  const inline = (child) => (child.children.length ? INNER_ROLES.has(child.node.role?.value) : !keepPastLimit(child)) && child.children.every(inline);
  return LINE_ROLES.has(node.role?.value) && children.length > 0 && children.every(inline);
}

// Whether a link leads to another page, and not only to a part of this one or to a script.
function leadsAway(url, pageUrl) {
  return /^https?:/i.test(url ?? "") && url.split("#")[0] !== pageUrl?.href.split("#")[0];
}

// Whether an element's line would hold no more than its role and name.
function isPlain(element, pageUrl) {
  const role = element.node.role?.value ?? "";
  const name = clip(element.node.name?.value ?? "");
  return describe(element, pageUrl) === `${ROLE_LABELS[role] ?? role}${name ? ` ${name}` : ""}`;
}

// The names in an element, in order.
const words = ({ node, children }) => (children.length && !(node.role?.value === "link") ? children.map(words).join(" ") : wording(node));

// The options of a closed list, or null when it holds anything else.
function optionsOf(children) {
  const options = children.length === 1 && children[0].node.role?.value === "MenuListPopup" ? children[0].children : children;
  if (!options.length || options.some(({ node, children: inner }) => !["option", "menuitem", "MenuListOption"].includes(node.role?.value ?? "") || inner.length)) return null;
  const names = options.map(({ node }) => `${clip(node.name?.value ?? "", 60)}${property(node, "disabled") ? " (disabled)" : ""}`);
  let shown = names.length;
  while (shown > 1 && names.slice(0, shown).join(" | ").length > MAX_OPTIONS_TEXT) shown--;
  return `${names.slice(0, shown).join(" | ")}${shown < names.length ? ` | … ${names.length - shown} more` : ""}`;
}

// Lines with their long texts in full when that stays a short reply.
/** @param {(full: boolean) => string[]} lines @param {number} [most] */
function shortReply(lines, most = SHORT_REPLY) {
  const full = lines(true).join("\n");
  return full.length <= most ? full : lines(false).join("\n");
}

// The lines of a whole view. With `shorten`, a large view leaves out all but the first and last items of long runs
// of the same kind, and one that is still long is folded (see fold); the elements left out keep their numbers.
function listing(order, current, format, shorten) {
  const full = shortReply((long) => order.map((key) => format(current.get(key), long)), shorten ? SHORT_REPLY : FULL_REPLY);
  if (!shorten || full.length < SHORTEN_FROM) return full;
  const childrenOf = new Map();
  for (const key of order) {
    const { parent } = current.get(key);
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent).push(key);
  }
  const notes = new Map(); // key of the first item left out -> the line in place of the run
  const hidden = new Set();
  // The focused element, the first text fields, and alerts and dialogs with what they begin with stay in view.
  const fields = order.slice(1).filter((key) => current.get(key).stays);
  const focused = fields.filter((key) => current.get(key).focused);
  const stays = new Set([...focused, ...fields].slice(0, MAX_KEPT_PAST_LIMIT));
  const keepMessage = (key, room) => {
    stays.add(key);
    for (const child of childrenOf.get(key) ?? []) if (room.left-- > 0) keepMessage(child, room);
  };
  order.filter((key) => MESSAGE_ROLES.has(current.get(key).role)).slice(0, MAX_KEPT_PAST_LIMIT).forEach((key) => keepMessage(key, { left: MAX_MESSAGE_LINES }));
  const hide = (key) => {
    notes.delete(key);
    if (!stays.has(key)) hidden.add(key);
    for (const child of childrenOf.get(key) ?? []) hide(child);
  };
  for (const [parent, keys] of childrenOf) {
    for (let from = 0, to; from < keys.length; from = to) {
      const { role, depth } = current.get(keys[from]);
      to = from + 1;
      while (to < keys.length && current.get(keys[to]).role === role) to++;
      if (to - from <= LONG_LIST || NOT_ITEMS.has(role)) continue;
      const left = keys.slice(from + SHOWN_FIRST, to - SHOWN_LAST);
      left.forEach(hide);
      const container = current.get(parent)?.index;
      notes.set(left[0], `${"\t".repeat(depth)}… ${left.length} more of ${to - from} items within ${container}`);
    }
  }
  const shown = (long) => order.flatMap((key) => [
    ...(notes.has(key) && !hidden.has(current.get(key).parent) ? [notes.get(key)] : []),
    ...(hidden.has(key) ? [] : [format(current.get(key), long)]),
  ]);
  if (shown(false).join("\n").length >= SHORTEN_FROM) fold(order, current, childrenOf, hidden, notes, hide, format);
  return `${shortReply(shown)}${notes.size ? `\n${LEFT_OUT}` : ""}`;
}

// Very many changes, shortened like a whole view: each under its parent, which tells where it is.
/** @param {Map<string, string>} signs the changed elements, with the sign of each @param {string} title */
function changeListing(order, view, signs, format, title) {
  const parents = new Set([...signs.keys()].map((key) => view.get(key).parent));
  const [top] = order;
  const shown = order.filter((key) => key !== top && (signs.has(key) || parents.has(key)));
  const within = new Set(shown);
  const items = new Map([[top, { ...view.get(top), title }]]);
  for (const key of shown) {
    const item = view.get(key);
    items.set(key, { ...item, parent: within.has(item.parent) ? item.parent : top, sign: signs.get(key) ?? "" });
  }
  return listing([top, ...shown], items, (item, long) => item.title ?? item.sign + format(item, long), true);
}

// Leaves out of a view what does not fit VIEW_CHARS: `hidden` and `notes` get the elements left out and the
// lines in their place. A region gives its small items their whole length and shares the rest equally among
// the large ones, down the tree.
function fold(order, current, childrenOf, hidden, notes, hide, lineOf) {
  const lengths = new Map(); // key -> characters of the element with all it holds, as shown so far
  for (const key of order.toReversed()) {
    const own = hidden.has(key) ? 0 : lineOf(current.get(key)).length + 1;
    const note = notes.has(key) ? notes.get(key).length + 1 : 0;
    lengths.set(key, own + note + (childrenOf.get(key) ?? []).reduce((sum, child) => sum + lengths.get(child), 0));
  }
  const holds = (key) => 1 + (childrenOf.get(key) ?? []).reduce((sum, child) => sum + holds(child), 0);
  const leaveOut = (keys, container) => {
    const count = keys.reduce((sum, key) => sum + holds(key), 0);
    const { depth } = current.get(keys[0]);
    keys.forEach(hide);
    notes.set(keys[0], `${"\t".repeat(depth)}… ${count} more within ${container}`);
  };
  const share = (key, budget) => {
    const items = (childrenOf.get(key) ?? []).filter((child) => lengths.get(child) > 0);
    if (lengths.get(key) <= budget || !items.length) return;
    let left = budget - lineOf(current.get(key)).length - 1;
    const room = Math.max(0, Math.floor(left / Math.min(LEAST_SHARE, (lengths.get(key) - budget + left) / items.length)));
    let kept = items;
    if (room < items.length) {
      const first = Math.ceil(room * 0.7);
      const last = room - first;
      const middle = items.slice(first, items.length - last);
      // A few short items cost no more than the line that would stand for them.
      if (middle.reduce((sum, child) => sum + lengths.get(child), 0) > LEAST_SHARE) {
        kept = [...items.slice(0, first), ...items.slice(items.length - last)];
        // With them go the items between them that are hidden already.
        const all = childrenOf.get(key);
        leaveOut(all.slice(all.indexOf(middle[0]), last ? all.indexOf(items[items.length - last]) : all.length), current.get(key).index);
      }
    }
    // The smallest first: what they do not need goes to the larger ones.
    kept.toSorted((a, b) => lengths.get(a) - lengths.get(b)).forEach((child, index) => {
      const part = Math.floor(left / (kept.length - index));
      share(child, part);
      left -= Math.min(part, lengths.get(child));
    });
  };
  share(order[0], VIEW_CHARS);
}

function urlOf(page) {
  try {
    return new URL(page.url);
  } catch {
    return null; // a page without a URL of its own (about:blank) shortens no link
  }
}

// Gives the elements visited in document order their keys: AX node IDs change between snapshots, so one
// without a DOM node is keyed by parent, role, name and order.
function keySetter() {
  const counts = new Map();
  return (element, parentKey) => {
    if (element.key !== null) return;
    const base = `${parentKey}>${element.node.role?.value}:${element.node.name?.value ?? ""}`;
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    element.key = `${base}#${count}`;
  };
}

// Per-tab snapshot state: stable element numbers and the previous snapshot for diffs.
export class AXTracker {
  constructor(loaderId = null) {
    this.loaderId = loaderId;
    this.indexByKey = new Map();
    this.nextIndex = 1;
    this.previous = null; // Map key -> { index, depth, text }
    this.backendByIndex = new Map();
    // Elements of earlier snapshots of this document that later ones no longer have, such as a field a
    // page script replaced between two reads; their numbers can only lead to a replacement.
    this.departedByIndex = new Map();
    this.snapshot = 0;
    // DOM element key (see domNodeKey) -> number of the first snapshot of this document whose DOM had it.
    this.firstSnapshotOf = new Map();
  }

  // Starts over for a new document.
  reset(loaderId) {
    Object.assign(this, new AXTracker(loaderId));
  }

  indexFor(key, isRoot) {
    if (isRoot) {
      this.indexByKey.set(key, 0);
      return 0;
    }
    if (!this.indexByKey.has(key)) this.indexByKey.set(key, this.nextIndex++);
    return this.indexByKey.get(key);
  }

  // An unchanged poll returns null before recording a snapshot. In particular, hidden nodes
  // that appeared since the last state the agent read still count as new for findReplacement.
  render(page, { disableDiffing = false, interactiveOnly = false, changesOnly = false } = {}) {
    if (page.loaderId !== this.loaderId) this.reset(page.loaderId);
    const root = simplifyTree(page);
    const pageUrl = urlOf(page);
    if (!root) return { text: "The page has no accessibility tree yet.", focusedLine: null };
    const current = new Map();
    const order = [];
    const indexed = new Map();
    const lastChildOf = new Map(); // parent key -> key of the previous sibling seen
    let focusedLine = null;
    let overflowFocus = null;
    let truncated = false;
    const overflow = [];
    const setKey = keySetter();
    let filtered = 0;
    let messageLines = 0;
    let messagesClipped = false;
    const visit = (element, depth, parentKey = null, inMessage = false) => {
      setKey(element, parentKey);
      // Form errors and confirmations often have no accessible name of their own.
      // Keep their text descendants even in a compact snapshot.
      const role = element.node.role?.value;
      const message = inMessage || role === "alert" || role === "status";
      const extra = interactiveOnly && depth > 0 && !interactive(element.node);
      if (extra) {
        if (!message || messageLines >= MAX_MESSAGE_LINES) {
          filtered++;
          messagesClipped ||= message;
          for (const child of element.children) visit(child, depth, parentKey, message);
          return;
        }
        messageLines++;
      }
      if (!extra && order.length - messageLines >= MAX_LINES) {
        truncated = true;
        // A chat's composer comes after its whole history in document order; keep text fields and the
        // focused element reachable past the limit so the page can still be typed into.
        // Compare the same extra rows the agent saw. Otherwise moving focus alone can add a
        // button past the cutoff or displace the last field from the extra allowance.
        const focused = property(element.node, "focused");
        if (focused) overflowFocus = element.key;
        const priority = changesOnly && this.previous ? this.overflowFocus === element.key : focused;
        if (priority || keepPastLimit(element)) {
          if (overflow.length < MAX_KEPT_PAST_LIMIT) overflow.push({ element, depth, parentKey });
          else if (priority) overflow[MAX_KEPT_PAST_LIMIT - 1] = { element, depth, parentKey };
        }
      } else {
        record(element, depth, parentKey);
      }
      for (const child of element.children) visit(child, depth + 1, element.key, message);
    };
    const record = (element, depth, parentKey) => {
      const index = this.indexFor(element.key, depth === 0);
      // The header above names the page and its address.
      const line = depth === 0 ? `${index} AXWebArea` : `${index} ${describe(element, pageUrl)}`;
      const brief = depth === 0 ? line : `${index} ${describe(element, pageUrl, MAX_TEXT, true)}`;
      if (element.node.backendDOMNodeId !== undefined) indexed.set(index, element);
      const previousSibling = lastChildOf.get(parentKey) ?? null;
      lastChildOf.set(parentKey, element.key);
      const long = longText(element, pageUrl);
      const focused = Boolean(property(element.node, "focused"));
      current.set(element.key, { index, depth, line, brief: brief === line ? null : brief, long: long && `${index} ${long}`, unshown: unshown(element.node), gaps: (element.gaps ?? []).join(), parent: parentKey, previousSibling, role: element.node.role?.value, stays: keepPastLimit(element) || focused, focused });
      order.push(element.key);
      if (depth > 0 && focused) focusedLine = brief;
    };
    visit(root, 0);
    for (const { element, depth, parentKey } of overflow) record(element, depth, parentKey);

    // Addresses of links that have a name show only when everything is asked for: a click needs the number.
    const format = ({ depth, line, brief, long }, full = false) => `${"\t".repeat(depth)}${(full && long) || (disableDiffing ? line : (brief ?? line))}`;
    const joined = disableDiffing || interactiveOnly ? new Map() : oneLine(root, current, pageUrl);
    const covered = new Set([...joined.values()].flatMap((line) => line.covered));
    const view = new Map(current);
    for (const [key, { line }] of joined) view.set(key, { ...current.get(key), brief: line(false), long: line(true) });
    const viewOrder = order.filter((key) => !covered.has(key));
    let text;
    if (!this.previous || disableDiffing || this.previousInteractive !== interactiveOnly) {
      text = listing(viewOrder, view, format, !disableDiffing && !interactiveOnly);
    } else {
      const changes = [];
      // Where a row's empty cells are tells the column of each value; a row shown in one line shows it.
      const { previous } = this;
      const shifted = (key) => !interactiveOnly && previous.has(key) && previous.get(key).gaps !== current.get(key).gaps;
      for (const key of order) {
        const now = current.get(key);
        const before = this.previous.get(key);
        if (!before) changes.push({ sign: "+", now });
        // A node that moved to another parent or position counts as changed. A new previous sibling that
        // was only inserted or removed next to it is not a move.
        else if (before.line !== now.line || before.long !== now.long || before.unshown !== now.unshown || before.parent !== now.parent || shifted(key) || this.reordered(before, now, current)) changes.push({ sign: "~", now });
      }
      const removed = [...this.previous.entries()].filter(([key]) => !current.has(key)).map(([, value]) => value.index).sort((a, b) => a - b);
      // An outline may leave out what changed, so it says that much did.
      const afterMany = (view) => (view.endsWith(LEFT_OUT) ? `The page changed: ${changes.length} elements are new or different, ${removed.length} are gone. Its outline now:\n${view}` : view);
      if (!changes.length && !removed.length) {
        if (changesOnly) return null;
        text = interactiveOnly ? "There has been no change in the listed elements." : "There has been no change in the accessibility tree.";
      } else if (changes.length > order.length * 0.6) text = afterMany(listing(viewOrder, view, format, !interactiveOnly));
      else {
        // What came as a whole is shown as in a whole view.
        const added = new Set(changes.filter(({ sign }) => sign === "+").map(({ now }) => now));
        const isNew = (key) => added.has(current.get(key));
        const came = [...joined].filter(([key, line]) => shifted(key) || (isNew(key) && line.covered.every(isNew)));
        const lines = new Map(came.map(([key]) => [current.get(key), view.get(key)]));
        const inLines = new Set(came.flatMap(([, line]) => line.covered.map((key) => current.get(key))));
        text = `Changes since the last state (~ changed, + added):\n${shortReply((full) => changes.filter(({ now }) => !inLines.has(now)).map(({ sign, now }) => sign + format(lines.get(now) ?? now, full)))}`;
        if (removed.length) text += `\nRemoved: ${summarizeRanges(removed)}`;
        if (changes.length > MANY_CHANGES && text.length >= SHORTEN_FROM && !interactiveOnly) {
          const keyOf = new Map([...current].map(([key, now]) => [now, key]));
          const signs = new Map(changes.filter(({ now }) => !inLines.has(now)).map(({ sign, now }) => [keyOf.get(now), sign]));
          const whole = new Map([...current].map(([key, now]) => [key, lines.get(now) ?? now]));
          text = changeListing(order, whole, signs, format, `${changes.length} changes since the last state (~ changed, + added), each under what holds it:`);
          if (removed.length) text += `\nRemoved: ${summarizeRanges(removed)}`;
        }
      }
    }
    // A real change should include the new focus, even when it moved beyond the cutoff.
    if (changesOnly && this.previous && this.overflowFocus !== overflowFocus) return this.render(page, { interactiveOnly });
    this.overflowFocus = overflowFocus;
    if (messagesClipped) text += `\nAlerts and status messages limited to ${MAX_MESSAGE_LINES} extra elements.`;
    if (filtered) text += `\nFiltered out ${filtered} element${filtered === 1 ? "" : "s"} in the compact view. Use getAXState() for the full view.`;
    if (truncated) text += `\n… truncated after ${MAX_LINES} elements (up to ${MAX_KEPT_PAST_LIMIT} extra fields, prioritizing focus). ${interactiveOnly ? "Use playwright locators for the rest." : "Use find(text) for a part or getAXState({ interactiveOnly: true }) for controls."}`;
    if (page.unavailableFrames.length) text += `\nCross-origin frames not included: ${page.unavailableFrames.map(shortUrl).join(", ")}`;
    // Only elements in this snapshot can be acted on directly.
    const identities = this.recordSnapshot(root, page.domNodes);
    const before = this.backendByIndex;
    this.backendByIndex = new Map();
    for (const [index, element] of indexed) {
      const unique = Boolean(element.node.name?.value) && identities.get(identityOf(element)) === 1;
      this.backendByIndex.set(index, { ...nodeRefOf(element), snapshot: this.snapshot, unique });
    }
    this.previous = current;
    this.previousInteractive = interactiveOnly;
    for (const [index, ref] of before) if (!this.backendByIndex.has(index)) this.departedByIndex.set(index, ref);
    for (const index of this.backendByIndex.keys()) this.departedByIndex.delete(index);
    return { text, focusedLine };
  }

  // The parts of the page that `pick` chooses from the element tree, as numbered lines. The state later
  // reads are compared with stays, since the agent has not seen the rest of this one.
  /** @param {object} page @param {(root: object, indexOf: (element: object) => number | undefined) => { parts: object[], note: string }} pick @param {number} maxLines per part @param {boolean} [inFull] every element on a line of its own, with addresses */
  renderParts(page, pick, maxLines, inFull = false) {
    if (page.loaderId !== this.loaderId) this.reset(page.loaderId);
    const root = simplifyTree(page);
    if (!root) return "The page has no accessibility tree yet.";
    const setKey = keySetter();
    const setKeys = (element, parentKey) => {
      setKey(element, parentKey);
      for (const child of element.children) setKeys(child, element.key);
    };
    setKeys(root, null);
    const { parts, note } = pick(root, (element) => this.indexByKey.get(element.key));
    const identities = this.recordSnapshot(root, page.domNodes);
    const pageUrl = urlOf(page);
    const blocks = parts.map((part) => {
      const current = new Map();
      const record = (element, depth) => {
        const index = this.indexFor(element.key, element === root);
        const long = longText(element, pageUrl, !inFull);
        current.set(element.key, { index, depth, line: `${index} ${describe(element, pageUrl, MAX_TEXT, !inFull)}`, long: long && `${index} ${long}`, stays: keepPastLimit(element) });
        if (element.node.backendDOMNodeId !== undefined) {
          const unique = Boolean(element.node.name?.value) && identities.get(identityOf(element)) === 1;
          this.backendByIndex.set(index, { ...nodeRefOf(element), snapshot: this.snapshot, unique });
          this.departedByIndex.delete(index);
        }
        for (const child of element.children) record(child, depth + 1);
      };
      record(part, 0);
      const joined = inFull ? new Map() : oneLine(part, current, pageUrl);
      const covered = new Set([...joined.values()].flatMap((line) => line.covered));
      return (/** @type {boolean} */ whole) => {
        const lines = [...current].filter(([key]) => !covered.has(key)).map(([key, { depth, line, long }]) => `${"\t".repeat(depth)}${joined.get(key)?.line(whole) ?? ((whole && long) || line)}`);
        if (lines.length > maxLines) lines.push(`… ${lines.splice(maxLines).length} more lines in this part.`);
        return lines.join("\n");
      };
    });
    return [note, shortReply((whole) => blocks.map((block) => block(whole)), inFull ? FULL_REPLY : SHORT_REPLY)].filter(Boolean).join("\n");
  }

  // Numbers a new snapshot, notes the DOM elements it is the first to have, and returns how many of its
  // elements, also those past the rendered lines, share each identity (see identityOf). The DOM and the
  // accessibility tree are read at the same time, so elements of the tree count as present too.
  recordSnapshot(root, domNodes) {
    this.snapshot += 1;
    const note = (key) => {
      if (!this.firstSnapshotOf.has(key)) this.firstSnapshotOf.set(key, this.snapshot);
    };
    for (const key of domNodes) note(key);
    const identities = new Map();
    const visit = (element) => {
      if (element.node.backendDOMNodeId !== undefined) note(domNodeKey(element));
      const identity = identityOf(element);
      if (identity !== null) identities.set(identity, (identities.get(identity) ?? 0) + 1);
      for (const child of element.children) visit(child);
    };
    visit(root);
    return identities;
  }

  reordered(before, now, current) {
    if (before.previousSibling === now.previousSibling) return false;
    const newNeighbourExisted = now.previousSibling === null || Boolean(this.previous?.has(now.previousSibling));
    const oldNeighbourRemains = before.previousSibling === null || current.has(before.previousSibling);
    return newNeighbourExisted && oldNeighbourRemains;
  }

  // Returns { backendNodeId, sessionId, frameId, role, name } for an element number of the latest
  // snapshot, or of an earlier snapshot of this document with `departed: true` when it is gone since.
  nodeRef(index) {
    const ref = this.backendByIndex.get(index);
    if (ref !== undefined) return ref;
    const departed = this.departedByIndex.get(index);
    if (departed !== undefined) return { ...departed, departed: true };
    throw new Error(`Element ${index} is not in the latest accessibility state of this tab; call getAXState() again`);
  }

  // Whether a page script added the element after the snapshot `ref` comes from: its DOM node was not in
  // the document then, not even hidden.
  addedSince(element, ref) {
    const first = this.firstSnapshotOf.get(domNodeKey(element));
    return first === undefined || first > ref.snapshot;
  }

  // Points an element number at the element that replaced its node (see findReplacement). The number
  // can lead to a further replacement only by an element added after this one took its place.
  replaceNode(index, ref) {
    this.backendByIndex.set(index, { ...ref, snapshot: this.snapshot, unique: true });
  }
}

// The key of an element's DOM node in fetchPageTree's `domNodes`: backend node IDs are unique within a
// renderer process, which is the main frame's or that of a cross-origin frame session.
function domNodeKey(element) {
  return `${element.frameId ?? "main"}:${element.node.backendDOMNodeId}`;
}

function nodeRefOf({ node, sessionId, frameId, documentFrameId, loaderId }) {
  return { backendNodeId: node.backendDOMNodeId, sessionId, frameId, documentFrameId, loaderId, role: node.role?.value ?? "", name: node.name?.value ?? "" };
}

// Compare Chromium's own computed name with the snapshot. Do not strip arbitrary
// digits (Delete invoice 12 and Delete invoice 13 are different actions).
export async function verifyIdentity(cdp, backendNodeId, expected) {
  const { nodes } = await cdp("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false }).catch(rethrowGone);
  const node = nodes.find(n => n.backendDOMNodeId === backendNodeId);
  const role = node?.role?.value;
  const normalize = text => String(text ?? "").replace(/\s+/g, " ").trim();
  const name = normalize(node?.name?.value);
  if (expected && role === expected.role) {
    const before = normalize(expected.name);
    if (name === before) return;
    if (role === "button" && [before, name].every(label => /^(play|pause)$/i.test(label))) return;
    if (role === "button" && [before, name].every(label => /^like \d+$/i.test(label))) return;
  }
  const now = role ? `${role} ${JSON.stringify(clip(name))}` : "missing from the accessibility tree";
  throw new Error(`The target no longer matches. It is now ${now}. Read the page again before pressing; if its name keeps changing, click it with a locator for the part that stays.`);
}

// Text entry roles a page switches between when its script replaces a plain field with a widget, such
// as a search field that becomes a combo box with suggestions.
const TEXT_ENTRY_ROLES = new Set(["textbox", "searchbox", "combobox"]);
const roleFamily = (role) => (TEXT_ENTRY_ROLES.has(role) ? "text entry" : role);

// Elements listed even past MAX_LINES: the focused one and fields that take typed text (a chat's composer).
function keepPastLimit(element) {
  const { node } = element;
  return !property(node, "disabled") && (property(node, "editable") || TEXT_ENTRY_ROLES.has(node.role?.value ?? ""));
}

// What tells an element apart from the others of its document: the document (its frame and that frame's
// load), accessible name and role. Elements without a DOM node or a known load have none.
function identityOf(element) {
  const { node } = element;
  if (node.backendDOMNodeId === undefined || !element.loaderId) return null;
  return JSON.stringify([element.documentFrameId, element.loaderId, node.name?.value ?? "", roleFamily(node.role?.value ?? "")]);
}

/** Whether a simplified tree has the element of `ref`. @param {object | null} root @param {{ backendNodeId: number, frameId: string | null }} ref @returns {boolean} */
export function holdsNode(root, ref) {
  if (!root) return false;
  return (root.node.backendDOMNodeId === ref.backendNodeId && root.frameId === ref.frameId) || root.children.some((child) => holdsNode(child, ref));
}

// The element of a simplified tree that took the place of `ref`, whose node a page script removed or
// hid: the only element in the same document (the same frame, not navigated since) with the same
// accessible name and role, when `ref` was the only one in its snapshot and `addedSince(element)`
// says the page added this element after that snapshot. An element that was already in the document
// then, even hidden, is another element, not a replacement. Null when there is no such element, when
// the old element had no name to recognize it by, or when either is ambiguous.
export function findReplacement(root, ref, addedSince) {
  if (!root || !ref.name || !ref.unique || !ref.loaderId) return null;
  const identity = JSON.stringify([ref.documentFrameId, ref.loaderId, ref.name, roleFamily(ref.role)]);
  const matches = [];
  const visit = (element) => {
    if (identityOf(element) === identity) matches.push(element);
    for (const child of element.children) visit(child);
  };
  visit(root);
  return matches.length === 1 && addedSince(matches[0]) ? nodeRefOf(matches[0]) : null;
}

function summarizeRanges(numbers) {
  const ranges = [];
  let start = numbers[0];
  let end = numbers[0];
  for (const n of numbers.slice(1)) {
    if (n === end + 1) end = n;
    else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = end = n;
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(", ");
}
