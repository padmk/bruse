// Functions evaluated inside the page with Runtime.callFunctionOn / Runtime.evaluate. They are kept as
// source text because they run in the page, not in Node.

// Statement block run with `this` = an element the agent is about to focus. It adds the attributes
// password managers honor to skip a field: their inline menus are frames of another extension, which
// make the browser cut off debugger access to the tab.
export const OPT_OUT_OF_PASSWORD_MANAGERS = `
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement || this.isContentEditable) {
    for (const [name, value] of [["data-1p-ignore", ""], ["data-lpignore", "true"], ["data-bwignore", "true"], ["data-form-type", "other"]]) {
      if (!this.hasAttribute(name)) this.setAttribute(name, value);
    }
  }`;

// Read the state before and after a click. A mixed state matches neither true nor false.
// When a change is needed, reject impossible transitions before any click handler can run.
export const CHECKED_STATE = `function (want, optional = false) {
  const native = this instanceof HTMLInputElement && (this.type === "checkbox" || this.type === "radio");
  const role = native ? this.type : this.getAttribute?.("role")?.trim().split(/\\s+/)[0];
  if (!["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) {
    if (optional) return undefined;
    throw new Error("Expected a checkable element such as a checkbox, radio button or switch");
  }
  const aria = this.getAttribute("aria-checked");
  const mixed = native ? role === "checkbox" && this.indeterminate : aria === "mixed";
  const checked = mixed ? null : native ? this.checked : aria === "true";
  if (want !== undefined && checked !== want) {
    if (this.matches(":disabled") || this.getAttribute("aria-disabled") === "true") throw new Error("The control is disabled");
    if (native && role === "radio" && !want) throw new Error("Select another radio button to clear this one");
    // A native click clears indeterminate and toggles checked. Never click into the opposite state.
    if (native && mixed && this.checked === want) throw new Error("One click on this mixed checkbox would set the opposite state");
  }
  return checked;
}`;

// Resolve the entire request before mutating a select. Use the actual option, since values can repeat.
export const SELECT_OPTIONS = `function (items) {
  if (!(this instanceof HTMLSelectElement)) throw new Error("selectOption needs a <select> element");
  if (this.matches(":disabled")) throw new Error("The select is disabled");
  if (!this.multiple && items.length > 1) throw new Error("Only a multiple select can take several options");
  const options = [...this.options];
  const resolve = item => {
    if (typeof item === "string") {
      return options.find(o => o.value === item) ?? options.find(o => o.label.trim() === item);
    }
    if (!item || !["index", "value", "label"].some(key => item[key] !== undefined)) throw new Error("Expected an option index, value or label");
    return options.find((o, i) => (item.index === undefined || i === item.index)
      && (item.value === undefined || o.value === item.value) && (item.label === undefined || o.label.trim() === item.label));
  };
  const picked = new Map();
  for (const item of items) {
    const option = resolve(item);
    if (!option) throw new Error("Some options were not found in the select");
    if (option.matches(":disabled")) throw new Error("The requested option is disabled");
    picked.set(option, { value: option.value, label: option.label.trim(), index: item.index ?? picked.get(option)?.index });
  }
  this.selectedIndex = -1;
  for (const o of picked.keys()) o.selected = true;
  for (const type of ["input", "change"]) {
    this.dispatchEvent(new Event(type, { bubbles: true }));
    if (!this.isConnected) throw new Error("The select was removed or replaced. Read its current state before retrying.");
    // Frameworks can reuse an option node for another choice in either handler.
    if (this.selectedOptions.length !== picked.size || [...this.selectedOptions].some(o => {
      const expected = picked.get(o);
      return !expected || expected.value !== o.value || expected.label !== o.label.trim()
        || (expected.index !== undefined && expected.index !== o.index);
    })) throw new Error("The select did not keep the requested options");
  }
}`;

// A descendant inherits editability, but only its editing host owns focus and selection.
export const FIELD_STATE = `function (node) {
  let el = node.nodeType === 1 ? node : node.parentElement ?? node.parentNode.host;
  const host = el.getRootNode().host;
  if (!(el instanceof HTMLInputElement) && host instanceof HTMLInputElement) el = host;
  if (!el.matches("input,textarea,select,button")) {
    while (el.isContentEditable && el.parentElement?.isContentEditable) el = el.parentElement;
  }
  const disabled = el.matches(":disabled, [aria-disabled=true i]");
  const readonly = el.readOnly || el.matches("[aria-readonly=true i]");
  const editable = !disabled && !readonly && (el.isContentEditable || el.matches("input,textarea,select"));
  return { el, disabled, readonly, editable };
}`;

// A named target must own keyboard focus. Follow delegated focus, including closed
// trees when starting inside them, and explicit ARIA active-descendant relationships.
export const FOCUSED_TARGET = `function (el) {
  const root = el.getRootNode();
  let active = root.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (!active || !el.isConnected) return null;
  for (let node = active; node; node = node.assignedSlot ?? node.parentNode ?? node.host) {
    if (node === el) return active;
  }
  if (active.getRootNode() === root) {
    if (el.id && active.getAttribute("aria-activedescendant") === el.id && root.getElementById(el.id) === el) return active;
    if (active.matches('[role=combobox], input[list]') && el.matches('[role=option],option,[role=listbox]')) {
      const popup = root.getElementById(active.getAttribute("aria-controls") || active.getAttribute("list") || "");
      if (popup?.contains(el)) return active;
    }
  }
  return null;
}`;

// What an editing host shows, for comparing it before and after a fill.
export const EDITOR_TEXT = `function () { return (${FIELD_STATE})(this).el.innerText; }`;

// Sets a field, firing the events frameworks listen for. In an editing host it only selects everything and
// returns { before }: the caller enters the text as real input, since editors with a model of their own
// (Slate, Lexical) lose or garble text put in with execCommand. Otherwise returns a notice when the field
// normalized the value, leaving ordinary fills silent and password values out of the output.
export const SET_VALUE = `async function (value) {
  const { el, disabled, readonly } = (${FIELD_STATE})(this);
  if (disabled) throw new Error("The control is disabled");
  if (readonly) throw new Error("The field is read only");
  (function () {${OPT_OUT_OF_PASSWORD_MANAGERS}
  }).call(el);
  const fire = (type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  if (el instanceof HTMLSelectElement) return (${SELECT_OPTIONS}).call(el, [value]);
  const checkedState = (${CHECKED_STATE}).bind(el);
  const want = [true, "true", "on", "1", 1].includes(value);
  const checked = checkedState(want, true);
  if (checked !== undefined) {
    if (!want && ![false, "false", "off", "0", 0, ""].includes(value)) throw new Error("A checkable control takes true or false");
    if (checked !== want) el.click();
    if (!el.isConnected) throw new Error("The control was removed or replaced. Read its current state before retrying.");
    if (checkedState() !== want) throw new Error("The click did not set the requested checked state");
    return;
  }
  const requested = String(value);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const old = el.value;
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const text = el.maxLength < 0 ? requested : requested.slice(0, el.maxLength);
    const write = Object.getOwnPropertyDescriptor(proto, "value").set;
    write.call(el, text);
    // Date, time, number and similar fields drop a value not in their format.
    if (text !== "" && el.value === "" && !["text", "search", "url", "email", "tel", "password"].includes(el.type)) {
      write.call(el, old);
      const formats = { date: "2026-11-03", time: "14:30", "datetime-local": "2026-11-03T14:30", month: "2026-11", week: "2026-W45", number: "12" };
      throw new Error("The " + el.type + " field rejected " + JSON.stringify(value) + (formats[el.type] ? "; it takes a value like " + JSON.stringify(formats[el.type]) : ""));
    }
    fire("input"); fire("change");
    await Promise.resolve();
    if (!el.isConnected) throw new Error("The field was removed or replaced. Read its current state before retrying.");
    if (el.value === requested) return;
    if (el.value === old) throw new Error("The field did not keep the requested value");
    const shown = el.value.length > 200 ? el.value.slice(0, 200) + "…" : el.value;
    return el.type === "password" ? "The password field normalized the value" : "The field now contains " + JSON.stringify(shown);
  }
  if (el.isContentEditable) {
    const before = el.innerText;
    el.focus();
    if (el.getRootNode().activeElement !== el) throw new Error("The editing host lost focus");
    const selection = el.getRootNode().getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    if (el.getRootNode().activeElement !== el || !el.contains(selection.anchorNode) || !el.contains(selection.focusNode))
      throw new Error("Cannot verify focus and selection in the editing host");
    return { before };
  }
  throw new Error("Element " + el.tagName.toLowerCase() + " has no settable value");
}`;

// this = editable element. Selects the matching text, or places the caret before or after it.
export const SELECT_TEXT = `function (text, prefix, suffix, selectionType) {${OPT_OUT_OF_PASSWORD_MANAGERS}
  const el = this;
  const source = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.textContent;
  const needle = (prefix ?? "") + text + (suffix ?? "");
  const at = source.indexOf(needle);
  if (at < 0) throw new Error("Text " + JSON.stringify(needle) + " not found in the element");
  let start = at + (prefix ?? "").length;
  let end = start + text.length;
  if (selectionType === "cursor_before") end = start;
  else if (selectionType === "cursor_after") start = end;
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.setSelectionRange(start, end);
    return;
  }
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0, startSet = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + node.data.length;
    if (!startSet && start <= next) { range.setStart(node, start - offset); startSet = true; }
    if (startSet && end <= next) { range.setEnd(node, end - offset); break; }
    offset = next;
  }
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}`;

// this = a node or document. Pastes into the element that has focus in its document, followed through
// shadow roots and frames of the same process: dispatches a paste event carrying the data and, when the
// page does not handle it, inserts HTML itself. Returns whether the data was handled either way; plain
// text that was not is left to the caller to insert as typed text.
export const PASTE_INTO_FOCUSED = `async function (mimeType, data) {
  let doc = this.nodeType === 9 ? this : this.ownerDocument;
  const el = this.nodeType === 9 ? null : (${FIELD_STATE})(this).el;
  const focused = () => el ? (${FOCUSED_TARGET})(el) : doc.activeElement ?? doc.body;
  let target = focused();
  if (!target) throw new Error("The paste target lost focus");
  for (;;) {
    const inner = target.shadowRoot?.activeElement ?? target.contentDocument?.activeElement;
    if (!inner) break;
    target = inner;
  }
  doc = target.ownerDocument;
  (function () {${OPT_OUT_OF_PASSWORD_MANAGERS}
  }).call(target);
  const transfer = new DataTransfer();
  transfer.setData(mimeType, data);
  if (mimeType !== "text/plain") transfer.setData("text/plain", data);
  const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
  if (!target.dispatchEvent(event)) return true;
  await Promise.resolve();
  if (!target.isConnected || target.getRootNode().activeElement !== target || (el && focused() !== target))
    throw new Error("The paste target lost focus. Check the page before retrying.");
  if (mimeType !== "text/html") return false;
  doc.execCommand("insertHTML", false, data);
  return true;
}`;

// this = a document. Returns the frame element that holds the focus when its document cannot be reached
// from this one (a frame of another origin), followed through shadow roots and frames this document can
// reach; null when the focus is in a document reachable from here.
export const FOCUSED_FRAME = `function () {
  let target = this.activeElement;
  for (;;) {
    const inner = target?.shadowRoot?.activeElement ?? target?.contentDocument?.activeElement;
    if (!inner) break;
    target = inner;
  }
  return target && (target.localName === "iframe" || target.localName === "frame") && !target.contentDocument ? target : null;
}`;

// Finds elements for a chain of locator steps. Returns an array of elements.
export const LOCATOR_ENGINE = `function (steps, startRoot) {
  const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
  const compileMatcher = (matcher, exact) => {
    if (matcher && typeof matcher === "object" && "regex" in matcher) {
      const re = new RegExp(matcher.regex, matcher.flags);
      return (text) => {
        re.lastIndex = 0;
        return re.test(norm(text));
      };
    }
    const want = norm(String(matcher));
    const lower = want.toLowerCase();
    return exact ? (text) => norm(text) === want : (text) => norm(text).toLowerCase().includes(lower);
  };
  const visible = (el) => {
    if (!el.isConnected) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const allElements = (root) => {
    const out = [];
    const walk = (node) => {
      for (const el of node.querySelectorAll("*")) {
        out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    if (root.shadowRoot) walk(root.shadowRoot);
    walk(root);
    return out;
  };
  // CSS selectors reach into open shadow roots as in Playwright: a selector of descendant parts
  // ("#host button") matches when its parts match along the composed ancestor chain.
  const splitDescendants = (selector) => {
    const parts = [];
    let depth = 0, quote = null, part = "";
    for (const ch of selector.trim()) {
      if (quote) { if (ch === quote) quote = null; part += ch; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "[" || ch === "(") depth++;
      else if (ch === "]" || ch === ")") depth--;
      else if (depth === 0 && /[>+~,]/.test(ch)) return null;
      if (depth === 0 && /\\s/.test(ch)) { if (part) parts.push(part); part = ""; continue; }
      part += ch;
    }
    if (part) parts.push(part);
    return parts;
  };
  const composedParent = (node) => node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentElement;
  const accessible = (el) => {
    if (!visible(el)) return false;
    for (let node = el; node; node = node.assignedSlot ?? composedParent(node)) {
      if (node.matches("[inert], [aria-hidden=true i]")) return false;
    }
    return true;
  };
  const cssDeep = (root, selector) => {
    const found = [...root.querySelectorAll(selector)];
    const elements = allElements(root);
    const shadowRoots = elements.filter((el) => el.shadowRoot).map((el) => el.shadowRoot);
    if (root.shadowRoot) shadowRoots.unshift(root.shadowRoot);
    if (!shadowRoots.length) return found;
    const parts = splitDescendants(selector);
    const inside = new Set(found);
    for (const shadow of shadowRoots) {
      if (!parts) { for (const el of shadow.querySelectorAll(selector)) inside.add(el); continue; }
      for (const el of shadow.querySelectorAll(parts[parts.length - 1])) {
        let i = parts.length - 2;
        for (let node = composedParent(el); node && i >= 0; node = composedParent(node)) {
          if (node === root) break;
          if (node.matches(parts[i])) i--;
        }
        if (i < 0) inside.add(el);
      }
    }
    // In tree order across shadow roots, so first() and nth() pick what Playwright would.
    return elements.filter(el => inside.has(el));
  };
  const implicitRole = (el) => {
    const explicit = el.getAttribute("role")?.trim().split(/\\s+/)[0];
    if (explicit) return explicit;
    const tag = el.localName;
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    if (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : null;
    if (tag === "button") return "button";
    if (tag === "input") {
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return el.hasAttribute("list") ? "combobox" : "searchbox";
      if (type === "hidden") return null;
      return el.hasAttribute("list") ? "combobox" : "textbox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "select") return el.multiple || el.size > 1 ? "listbox" : "combobox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return el.getAttribute("alt") === "" ? "presentation" : "img";
    const map = { ul: "list", ol: "list", li: "listitem", nav: "navigation", main: "main", header: "banner", footer: "contentinfo", aside: "complementary", form: "form", table: "table", tr: "row", td: "cell", th: "columnheader", option: "option", dialog: "dialog", article: "article", section: "region", progress: "progressbar", details: "group", summary: "button", fieldset: "group", menu: "list" };
    if (map[tag]) return map[tag];
    if (el.isContentEditable && el.parentElement && !el.parentElement.isContentEditable) return "textbox";
    return null;
  };
  const textCache = new WeakMap();
  const textOf = (el) => {
    let cached = textCache.get(el);
    if (cached === undefined) {
      cached = norm(el instanceof HTMLElement ? el.innerText : el.textContent);
      textCache.set(el, cached);
    }
    return cached;
  };
  const labelText = (el) => {
    const ids = el.getAttribute("aria-labelledby");
    if (ids) return ids.split(/\\s+/).map((id) => { const ref = el.getRootNode().getElementById?.(id) ?? el.ownerDocument.getElementById(id); return ref ? textOf(ref) : ""; }).join(" ");
    if (el.getAttribute("aria-label")) return el.getAttribute("aria-label");
    return el.labels ? [...el.labels].map(textOf).join(" ") : "";
  };
  // An icon-only control (an image or a labeled SVG and no text) is named by its icons' text alternatives.
  const iconName = (el) =>
    norm([...el.querySelectorAll("img[alt], [role=img][aria-label], svg[aria-label]")].filter((icon) => !icon.closest("[aria-hidden=true]")).map((icon) => icon.getAttribute("alt") ?? icon.getAttribute("aria-label")).join(" "));
  const accessibleName = (el) => {
    const label = labelText(el);
    if (norm(label)) return label;
    if (el.localName === "img") return el.getAttribute("alt") ?? "";
    if (el instanceof HTMLInputElement && el.type === "image") return el.alt || el.title || "Submit";
    if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return el.value || el.type;
    const role = implicitRole(el);
    if (["button", "link", "heading", "tab", "menuitem", "option", "checkbox", "radio", "cell", "columnheader", "listitem", "treeitem", "switch"].includes(role)) return textOf(el) || iconName(el) || el.getAttribute("title") || "";
    return el.getAttribute("title") ?? el.getAttribute("placeholder") ?? "";
  };
  const textMatches = (roots, matcher, exact) => {
    const test = compileMatcher(matcher, exact);
    const found = [];
    for (const root of roots) {
      for (const el of allElements(root)) {
        if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(el.tagName) || el.ownerDocument.head?.contains(el)) continue;
        if (!test(textOf(el))) continue;
        // Prefer the innermost element whose text matches.
        const childMatches = [...el.children].some((child) => test(textOf(child)));
        if (!childMatches) found.push(el);
      }
    }
    return found;
  };
  const run = (stepList, startRoots) => {
    let current = startRoots;
    for (const step of stepList) {
      const roots = current;
      let next = [];
      if (step.kind === "css") {
        for (const root of roots) {
          if (step.selector.startsWith("text=")) next.push(...textMatches([root], step.selector.slice(5).replace(/^"|"$/g, ""), step.selector.slice(5).startsWith('"')));
          else if (step.selector.startsWith("xpath=") || step.selector.startsWith("//")) {
            const path = step.selector.replace(/^xpath=/, "").trim();
            const xp = root.nodeType !== 9 && path.startsWith("/") ? "." + path : path;
            const result = (root.ownerDocument ?? root).evaluate(xp, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            for (let i = 0; i < result.snapshotLength; i++) {
              const item = result.snapshotItem(i);
              if (item.nodeType === 1 && root.contains(item)) next.push(item);
            }
          } else next.push(...cssDeep(root, step.selector));
        }
      } else if (step.kind === "role") {
        const matchName = step.name === undefined ? null : compileMatcher(step.name, step.exact);
        for (const root of roots) for (const el of allElements(root)) {
          if (implicitRole(el) !== step.role) continue;
          if (matchName && !matchName(accessibleName(el))) continue;
          if (!step.includeHidden && !accessible(el)) continue;
          next.push(el);
        }
      } else if (step.kind === "text") next = textMatches(roots, step.text, step.exact);
      else if (step.kind === "label") {
        const matchLabel = compileMatcher(step.text, step.exact);
        for (const root of roots) for (const el of allElements(root)) if (["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName) || el.getAttribute("role") || el.isContentEditable) {
          if (matchLabel(labelText(el))) next.push(el);
        }
      } else if (step.kind === "placeholder") {
        const matchPlaceholder = compileMatcher(step.text, step.exact);
        for (const root of roots) for (const el of cssDeep(root, "[placeholder]")) if (matchPlaceholder(el.getAttribute("placeholder"))) next.push(el);
      } else if (step.kind === "testid") {
        for (const root of roots) next.push(...cssDeep(root, '[data-testid="' + CSS.escape(step.id) + '"]'));
      } else if (step.kind === "frame") {
        for (const root of roots) for (const frame of cssDeep(root, step.selector)) {
          if (frame.contentDocument) next.push(frame.contentDocument);
        }
      } else if (step.kind === "nth") {
        const i = step.index < 0 ? current.length + step.index : step.index;
        next = current[i] ? [current[i]] : [];
      } else if (step.kind === "filter") {
        const matchHas = step.hasText === undefined ? null : compileMatcher(step.hasText, false);
        const matchNot = step.hasNotText === undefined ? null : compileMatcher(step.hasNotText, false);
        next = current.filter((el) => {
          if (matchHas && !matchHas(textOf(el))) return false;
          if (matchNot && matchNot(textOf(el))) return false;
          if (step.visible !== undefined && visible(el) !== step.visible) return false;
          if (step.has && !run(step.has, [el]).length) return false;
          if (step.hasNot && run(step.hasNot, [el]).length) return false;
          return true;
        });
      } else if (step.kind === "and") {
        const other = new Set(run(step.steps, startRoots));
        next = current.filter((el) => other.has(el));
      } else if (step.kind === "or") {
        const other = run(step.steps, startRoots);
        next = [...new Set([...current, ...other])];
      }
      current = [...new Set(next)];
    }
    return current;
  };
  return run(steps, [startRoot ?? document]);
}`;
