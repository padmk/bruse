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

// this = target element. Sets an input, textarea, select, contenteditable or checkable value and fires
// the events frameworks listen for.
export const SET_VALUE = `function (value) {${OPT_OUT_OF_PASSWORD_MANAGERS}
  let el = this;
  // A part of a built-in field, such as the day, month or year of a date input, stands for the field.
  const host = el.getRootNode().host;
  if (!(el instanceof HTMLInputElement) && host instanceof HTMLInputElement) el = host;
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
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    // Date, time, number and similar fields drop a value not in their format.
    if (value !== "" && el.value === "") {
      const formats = { date: "2026-11-03", time: "14:30", "datetime-local": "2026-11-03T14:30", month: "2026-11", week: "2026-W45", number: "12" };
      throw new Error("The " + el.type + " field rejected " + JSON.stringify(value) + (formats[el.type] ? "; it takes a value like " + JSON.stringify(formats[el.type]) : ""));
    }
    fire("input"); fire("change");
    return;
  }
  if (el.isContentEditable) {
    el.focus();
    document.execCommand("selectAll", false);
    document.execCommand("insertText", false, value);
    return;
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
export const PASTE_INTO_FOCUSED = `function (mimeType, data) {
  let doc = this.nodeType === 9 ? this : this.ownerDocument;
  let target = doc.activeElement ?? doc.body;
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
  const matches = (text, matcher, exact) => {
    text = norm(text);
    if (matcher && typeof matcher === "object" && "regex" in matcher) return new RegExp(matcher.regex, matcher.flags).test(text);
    const want = norm(String(matcher));
    return exact ? text === want : text.toLowerCase().includes(want.toLowerCase());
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
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(" ")[0];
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
  const textOf = (el) => norm(el instanceof HTMLElement ? el.innerText : el.textContent);
  const labelText = (el) => {
    const ids = el.getAttribute("aria-labelledby");
    if (ids) return ids.split(/\\s+/).map((id) => { const ref = el.getRootNode().getElementById?.(id) ?? el.ownerDocument.getElementById(id); return ref ? textOf(ref) : ""; }).join(" ");
    if (el.getAttribute("aria-label")) return el.getAttribute("aria-label");
    const labels = el.labels ? [...el.labels].map(textOf).join(" ") : "";
    return labels;
  };
  // An icon-only control (an image or a labeled SVG and no text) is named by its icons' text alternatives.
  const iconName = (el) =>
    norm([...el.querySelectorAll("img[alt], [role=img][aria-label], svg[aria-label]")].filter((icon) => !icon.closest("[aria-hidden=true]")).map((icon) => icon.getAttribute("alt") ?? icon.getAttribute("aria-label")).join(" "));
  const accessibleName = (el) => {
    const label = labelText(el);
    if (norm(label)) return label;
    if (el.localName === "img") return el.getAttribute("alt") ?? "";
    if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return el.value || el.type;
    const role = implicitRole(el);
    if (["button", "link", "heading", "tab", "menuitem", "option", "checkbox", "radio", "cell", "columnheader", "listitem", "treeitem", "switch"].includes(role)) return textOf(el) || iconName(el) || el.getAttribute("title") || "";
    return el.getAttribute("title") ?? el.getAttribute("placeholder") ?? "";
  };
  const textMatches = (roots, matcher, exact) => {
    const found = [];
    for (const root of roots) {
      for (const el of allElements(root)) {
        if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(el.tagName) || el.ownerDocument.head?.contains(el)) continue;
        if (!matches(textOf(el), matcher, exact)) continue;
        // Prefer the innermost element whose text matches.
        const childMatches = [...el.children].some((child) => matches(textOf(child), matcher, exact));
        if (!childMatches) found.push(el);
      }
    }
    return found;
  };
  const run = (stepList, startRoots) => {
    let current = startRoots;
    let scopedToRoots = true;
    for (const step of stepList) {
      const roots = scopedToRoots ? current : current;
      let next = [];
      if (step.kind === "css") {
        for (const root of roots) {
          if (step.selector.startsWith("text=")) next.push(...textMatches([root], step.selector.slice(5).replace(/^"|"$/g, ""), step.selector.slice(5).startsWith('"')));
          else if (step.selector.startsWith("xpath=") || step.selector.startsWith("//")) {
            const xp = step.selector.replace(/^xpath=/, "");
            const result = (root.ownerDocument ?? root).evaluate(xp, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            for (let i = 0; i < result.snapshotLength; i++) next.push(result.snapshotItem(i));
          } else next.push(...cssDeep(root, step.selector));
        }
      } else if (step.kind === "role") {
        for (const root of roots) for (const el of allElements(root)) {
          if (implicitRole(el) !== step.role) continue;
          if (step.name !== undefined && !matches(accessibleName(el), step.name, step.exact)) continue;
          if (!step.includeHidden && !visible(el)) continue;
          next.push(el);
        }
      } else if (step.kind === "text") next = textMatches(roots, step.text, step.exact);
      else if (step.kind === "label") {
        for (const root of roots) for (const el of allElements(root)) if (["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName) || el.getAttribute("role") || el.isContentEditable) {
          if (matches(labelText(el), step.text, step.exact)) next.push(el);
        }
      } else if (step.kind === "placeholder") {
        for (const root of roots) for (const el of cssDeep(root, "[placeholder]")) if (matches(el.getAttribute("placeholder"), step.text, step.exact)) next.push(el);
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
        next = current.filter((el) => {
          if (step.hasText !== undefined && !matches(textOf(el), step.hasText, false)) return false;
          if (step.hasNotText !== undefined && matches(textOf(el), step.hasNotText, false)) return false;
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
