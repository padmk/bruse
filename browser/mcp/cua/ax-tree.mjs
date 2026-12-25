// Accessibility snapshots of a page in an indented, numbered text form. Element numbers stay stable
// for the same DOM node across snapshots of one document, so later snapshots can be reported as a
// diff (~ changed, + added, removed ranges). Child frames that share the page's process are included.

import { PASSWORD_MANAGER_ELEMENTS } from "../../extension/shared.js";

const MAX_LINES = 3000;
// A transcript can be one large status region. Give feedback its own allowance
// so that it cannot displace a control in the compact view.
const MAX_MESSAGE_LINES = 40;
// Text fields and the focused element still listed after MAX_LINES; see keepPastLimit.
const MAX_KEPT_PAST_LIMIT = 20;
// A listing longer than SHORTEN_FROM characters shows only the ends of its long lists and tables: a chat's
// latest messages are at the end, a table's order shows at the start.
const SHORTEN_FROM = 10_000;
const LONG_LIST = 20;
const SHOWN_FIRST = 6;
const SHOWN_LAST = 4;
// Runs of these are content of their own, not items of a list.
const NOT_ITEMS = new Set(["StaticText", "heading", "paragraph", "link", "button"]);
const MAX_TEXT = 300;
// A text is shown up to this length when the whole reply stays short, as an answer in a chat should be read in
// one go. Changes past MAX_TEXT count in any case.
const MAX_LONG_TEXT = 6_000;
const SHORT_REPLY = 10_000;
const MAX_HELP = 80;
const SKIPPED_ROLES = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
// Wrappers without their own meaning; unnamed ones are flattened unless they group several children.
const TRANSPARENT_ROLES = new Set(["generic", "none", "presentation", "group", "listitem", "paragraph", "section", "Section", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "Pre", "time", "Abbr", "emphasis", "strong", "code", "mark", "subscript", "superscript", "DescriptionListTerm", "DescriptionListDetail", "blockquote", "figure", "Ruby", "label", "LabelText"]);
const ROLE_LABELS = {
  RootWebArea: "AXWebArea",
  WebArea: "AXWebArea",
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
  separator: "separator",
  toolbar: "toolbar",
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
function linkTarget(url, pageHost) {
  try {
    const parsed = new URL(url);
    if (parsed.host === pageHost) return clip(`${parsed.pathname}${parsed.search}${parsed.hash}`, 80);
  } catch {
    // Not an absolute URL: it is shown as it is.
  }
  return clip(shortUrl(url), 100);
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

  /** @type {{ id: string, url: string, loaderId?: string }[]} */
  const frames = [];
  const collect = (tree) => {
    frames.push(tree.frame);
    for (const child of tree.childFrames ?? []) collect(child);
  };
  collect(frameTree);
  const remote = new Map(outOfProcessFrames.map((frame) => [frame.frameId, frame]));
  for (const frame of outOfProcessFrames) if (!frames.some((f) => f.id === frame.frameId)) frames.push({ id: frame.frameId, url: frame.url });

  const trees = []; // { frameId, loaderId, sessionId, nodes, ownerKey, main }
  const unavailableFrames = [];
  await Promise.all(
    frames.map(async (frame, index) => {
      if (index === 0) {
        trees.push({ frameId: frame.id, loaderId: frame.loaderId, sessionId: null, nodes: mainNodes, ownerKey: null, main: true });
        return;
      }
      const remoteFrame = remote.get(frame.id);
      try {
        if (remoteFrame) {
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
        } else {
          const [{ nodes }, { backendNodeId }] = await Promise.all([main("Accessibility.getFullAXTree", { frameId: frame.id }), main("DOM.getFrameOwner", { frameId: frame.id })]);
          trees.push({ frameId: frame.id, loaderId: frame.loaderId, sessionId: null, nodes, ownerKey: `main:${backendNodeId}` });
        }
      } catch {
        unavailableFrames.push(frame);
      }
    }),
  );

  // Frames inside a cross-origin frame that share its process are reached through that frame's session.
  await Promise.all(
    outOfProcessFrames.map(async (remoteFrame) => {
      const child = cdpFor(remoteFrame.sessionId);
      const { frameTree: remoteTree } = await child("Page.getFrameTree").catch(() => ({ frameTree: null }));
      const nested = [];
      const walkTree = (tree) => {
        for (const sub of tree?.childFrames ?? []) {
          if (!remote.has(sub.frame.id)) nested.push(sub.frame);
          walkTree(sub);
        }
      };
      walkTree(remoteTree);
      await Promise.all(
        nested.map(async (frame) => {
          try {
            const [{ nodes }, { backendNodeId }] = await Promise.all([
              child("Accessibility.getFullAXTree", { frameId: frame.id }),
              child("DOM.getFrameOwner", { frameId: frame.id }),
            ]);
            trees.push({ frameId: frame.id, loaderId: frame.loaderId, sessionId: remoteFrame.sessionId, nodes, ownerKey: `${sessionKey(remoteFrame.sessionId)}:${backendNodeId}` });
          } catch {
            unavailableFrames.push(frame);
          }
        }),
      );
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
    const map = new Map();
    const walk = (tree) => {
      if (!tree) return;
      map.set(tree.frame.id, tree.frame.loaderId);
      for (const child of tree.childFrames ?? []) walk(child);
    };
    walk((await cdpFor(sessionId)("Page.getFrameTree").catch(() => ({ frameTree: null }))).frameTree);
    loaders.set(sessionKey(sessionId), map);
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
    let children = fieldRoot ? [] : (node.childIds ?? []).flatMap((id) => simplify(byId.get(id), frameId));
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
      if (child.node.role?.value !== "StaticText" || child.children.length) return true;
      if (editable) return false;
      return !(name && wording(node).includes(wording(child.node)));
    });
    return [entry(node, frameId, children)];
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

const wording = (node) => clip(node.name?.value ?? "", MAX_LONG_TEXT);

// The line of an element whose full wording says more than `describe` shows by itself, or null.
function longText(element, pageHost) {
  return wording(element.node).length > MAX_TEXT + 1 ? describe(element, pageHost, MAX_LONG_TEXT) : null;
}

function describe(element, pageHost, maxName = MAX_TEXT) {
  const { node, attrs } = element;
  const role = node.role?.value ?? "unknown";
  if (role === "RootWebArea" || role === "WebArea") return `AXWebArea ${clip(node.name?.value ?? "")}, URL: ${shortUrl(property(node, "url") ?? "")}`;
  const label = ROLE_LABELS[role] ?? role;
  const states = [];
  const editable = property(node, "editable");
  if ((SETTABLE_ROLES.has(role) || editable) && !property(node, "disabled") && !property(node, "readonly")) states.push("settable");
  for (const [name, text] of Object.entries(STATE_NAMES)) {
    const value = property(node, name);
    if (value === true || value === "true") states.push(text);
    else if (value === "mixed") states.push(`${text}: mixed`);
  }
  const expanded = property(node, "expanded");
  if (expanded === true) states.push("expanded");
  else if (expanded === false) states.push("collapsed");

  const parts = [];
  const name = clip(node.name?.value ?? "", maxName);
  const value = clip(node.value?.value ?? "");
  const url = property(node, "url");
  const level = property(node, "level");
  if (name) parts.push(name);
  if (role === "heading" && level) parts.push(`Value: ${level}`);
  // An image's URL is its source file, which a reader of the tree does not act on.
  else if (url && role !== "image" && role !== "img") parts.push(`Value: ${linkTarget(url, pageHost)}`);
  else if (value && value !== name) parts.push(`Value: ${value}`);
  if (!value && attrs.placeholder && attrs.placeholder !== name) parts.push(`Placeholder: ${clip(attrs.placeholder)}`);
  // A description (usually a title tooltip) is cut short, and left out when it only repeats the name or
  // the page a link leads to, as Wikipedia's link titles do.
  const description = clip(node.description?.value ?? "", MAX_HELP);
  if (description && description !== name && !(url && description === pageNameOf(url))) parts.push(`Help: ${description}`);
  if (attrs.id && (SETTABLE_ROLES.has(role) || role === "button" || editable)) parts.push(`ID: ${attrs.id}`);

  return `${label}${states.length ? ` (${states.join(", ")})` : ""}${parts.length ? ` ${parts.join(", ")}` : ""}`;
}

// Lines with their long texts in full when that stays a short reply.
/** @param {(full: boolean) => string[]} lines */
function shortReply(lines) {
  const full = lines(true).join("\n");
  return full.length <= SHORT_REPLY ? full : lines(false).join("\n");
}

// The lines of a whole view. With `shorten`, long runs of the same kind of item in a large view show their
// first and last items; the elements left out keep their numbers.
function listing(order, current, format, shorten) {
  const full = shortReply((long) => order.map((key) => format(current.get(key), long)));
  if (!shorten || full.length < SHORTEN_FROM) return full;
  const childrenOf = new Map();
  for (const key of order) {
    const { parent } = current.get(key);
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent).push(key);
  }
  const notes = new Map(); // key of the first item left out -> the line in place of the run
  const hidden = new Set();
  const hide = (key) => {
    hidden.add(key);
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
      notes.set(left[0], `${"\t".repeat(depth)}… ${left.length} more of ${to - from} items: find(text) shows the one you need, getAXState({ within: ${container} }) all of them`);
    }
  }
  return shortReply((long) =>
    order.flatMap((key) => [...(notes.has(key) && !hidden.has(current.get(key).parent) ? [notes.get(key)] : []), ...(hidden.has(key) ? [] : [format(current.get(key), long)])]),
  );
}

function hostOf(page) {
  try {
    return new URL(page.url).host;
  } catch {
    return ""; // a page without a URL of its own (about:blank) shortens no link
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
  constructor() {
    // The fields, as reset() sets them for a new document.
    this.loaderId = null;
    this.indexByKey = new Map();
    this.nextIndex = 1;
    this.previous = null;
    this.backendByIndex = new Map();
    this.departedByIndex = new Map();
    this.snapshot = 0;
    this.firstSnapshotOf = new Map();
  }

  reset(loaderId) {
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
    const pageHost = hostOf(page);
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
      const line = `${index} ${describe(element, pageHost)}`;
      if (element.node.backendDOMNodeId !== undefined) indexed.set(index, element);
      const previousSibling = lastChildOf.get(parentKey) ?? null;
      lastChildOf.set(parentKey, element.key);
      const long = longText(element, pageHost);
      current.set(element.key, { index, depth, line, long: long && `${index} ${long}`, parent: parentKey, previousSibling, role: element.node.role?.value });
      order.push(element.key);
      if (property(element.node, "focused")) focusedLine = line;
    };
    visit(root, 0);
    for (const { element, depth, parentKey } of overflow) record(element, depth, parentKey);

    const format = ({ depth, line, long }, full = false) => `${"\t".repeat(depth)}${(full && long) || line}`;
    let text;
    if (!this.previous || disableDiffing || this.previousInteractive !== interactiveOnly) {
      text = listing(order, current, format, !disableDiffing && !interactiveOnly);
    } else {
      const changes = [];
      for (const key of order) {
        const now = current.get(key);
        const before = this.previous.get(key);
        if (!before) changes.push({ sign: "+", now });
        // A node that moved to another parent or position counts as changed. A new previous sibling that
        // was only inserted or removed next to it is not a move.
        else if (before.line !== now.line || before.long !== now.long || before.parent !== now.parent || this.reordered(before, now, current)) changes.push({ sign: "~", now });
      }
      const removed = [...this.previous.entries()].filter(([key]) => !current.has(key)).map(([, value]) => value.index).sort((a, b) => a - b);
      if (!changes.length && !removed.length) {
        if (changesOnly) return null;
        text = interactiveOnly ? "There has been no change in the listed elements." : "There has been no change in the accessibility tree.";
      } else if (changes.length > order.length * 0.6) text = listing(order, current, format, !interactiveOnly);
      else {
        text = "The following is a diff from the previous accessibility tree with ~ and + representing changed and added elements, respectively. Removed elements are summarized by ID range.\n" + shortReply((full) => changes.map(({ sign, now }) => sign + format(now, full)));
        if (removed.length) text += `\nRemoved: ${summarizeRanges(removed)}`;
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
  /** @param {object} page @param {(root: object, indexOf: (element: object) => number | undefined) => { parts: object[], note: string }} pick @param {number} maxLines per part */
  renderParts(page, pick, maxLines) {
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
    const pageHost = hostOf(page);
    const blocks = parts.map((part) => {
      const lines = [];
      let more = 0;
      const visit = (element, depth) => {
        if (lines.length >= maxLines) more++;
        else {
          const index = this.indexFor(element.key, element === root);
          lines.push(`${"\t".repeat(depth)}${index} ${longText(element, pageHost) ?? describe(element, pageHost)}`);
          if (element.node.backendDOMNodeId !== undefined) {
            const unique = Boolean(element.node.name?.value) && identities.get(identityOf(element)) === 1;
            this.backendByIndex.set(index, { ...nodeRefOf(element), snapshot: this.snapshot, unique });
            this.departedByIndex.delete(index);
          }
        }
        for (const child of element.children) visit(child, depth + 1);
      };
      visit(part, 0);
      if (more) lines.push(`… ${more} more elements in this part.`);
      return lines.join("\n");
    });
    return [note, ...blocks].filter(Boolean).join("\n");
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
  const { nodes } = await cdp("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false });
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
