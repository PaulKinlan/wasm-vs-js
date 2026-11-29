// Strict in-memory DOM mock for Node 25 validation of all 11 real-DOM benchmarks.
// Faithfully enforces real browser DOM invariants that naive mocks miss:
// - Setting `textContent` clears all existing `childNodes`.
// - `append`/`insertBefore` detach a node from any prior parent before inserting.
// - `children` returns element children only; `nextSibling` reflects live childNodes order.
// - `getBoundingClientRect()` increments `document.layoutReads` so tests can verify layout commits.

function camelToKebab(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(attr: string): string {
  return attr.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

export class MockTextNode {
  readonly nodeType = 3;
  parentNode: MockElement | null = null;
  data: string;

  constructor(text: string) {
    this.data = String(text);
  }

  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
  get isConnected(): boolean {
    let cur: MockElement | null = this.parentNode;
    while (cur) {
      if (cur.tagName === "BODY" || cur.tagName === "HTML" || cur.__isRoot) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

export type MockNode = MockElement | MockTextNode;

export class MockElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly ownerDocument: MockDocument;
  parentNode: MockElement | null = null;
  childNodes: MockNode[] = [];
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  value = "";
  checked = false;
  hidden = false;
  tabIndex = 0;
  scrollTop = 0;
  __isRoot = false;

  readonly classList: {
    add: (...cls: string[]) => void;
    remove: (...cls: string[]) => void;
    contains: (cls: string) => boolean;
    toggle: (cls: string, force?: boolean) => boolean;
  };
  readonly dataset: Record<string, string>;

  constructor(tag: string, ownerDocument: MockDocument) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;

    const getClasses = () => (this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    const setClasses = (list: string[]) => {
      if (list.length === 0) this.attrs.delete("class");
      else this.attrs.set("class", list.join(" "));
    };

    this.classList = {
      add: (...cls: string[]) => {
        const set = new Set(getClasses());
        for (const c of cls) if (c) set.add(c);
        setClasses([...set]);
      },
      remove: (...cls: string[]) => {
        const removeSet = new Set(cls);
        setClasses(getClasses().filter((c) => !removeSet.has(c)));
      },
      contains: (cls: string) => getClasses().includes(cls),
      toggle: (cls: string, force?: boolean) => {
        const has = getClasses().includes(cls);
        const shouldHave = force !== undefined ? Boolean(force) : !has;
        if (shouldHave) this.classList.add(cls);
        else this.classList.remove(cls);
        return shouldHave;
      },
    };

    this.dataset = new Proxy({} as Record<string, string>, {
      get: (_t, prop) => {
        if (typeof prop !== "string") return undefined;
        return this.attrs.get(`data-${camelToKebab(prop)}`);
      },
      set: (_t, prop, val) => {
        if (typeof prop === "string") {
          this.attrs.set(`data-${camelToKebab(prop)}`, String(val));
        }
        return true;
      },
      deleteProperty: (_t, prop) => {
        if (typeof prop === "string") {
          this.attrs.delete(`data-${camelToKebab(prop)}`);
        }
        return true;
      },
      ownKeys: () =>
        [...this.attrs.keys()]
          .filter((k) => k.startsWith("data-"))
          .map((k) => kebabToCamel(k.slice(5))),
      getOwnPropertyDescriptor: (_t, prop) => {
        if (typeof prop === "string" && this.attrs.has(`data-${camelToKebab(prop)}`)) {
          return {
            enumerable: true,
            configurable: true,
            value: this.attrs.get(`data-${camelToKebab(prop)}`),
          };
        }
        return undefined;
      },
    });
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.attrs.set("id", String(v));
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    if (v) this.attrs.set("class", String(v));
    else this.attrs.delete("class");
  }
  get href(): string {
    return this.attrs.get("href") ?? "";
  }
  set href(v: string) {
    this.attrs.set("href", String(v));
  }
  get type(): string {
    return this.attrs.get("type") ?? "";
  }
  set type(v: string) {
    this.attrs.set("type", String(v));
  }

  get children(): MockElement[] {
    return this.childNodes.filter((n): n is MockElement => n.nodeType === 1);
  }
  get firstChild(): MockNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  get isConnected(): boolean {
    if (this.__isRoot || this.tagName === "BODY" || this.tagName === "HTML") return true;
    let cur = this.parentNode;
    while (cur) {
      if (cur.__isRoot || cur.tagName === "BODY" || cur.tagName === "HTML") return true;
      cur = cur.parentNode;
    }
    return false;
  }

  // Real DOM semantics: setting textContent wipes ALL existing childNodes!
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    const s = String(v ?? "");
    if (s.length > 0) {
      const text = new MockTextNode(s);
      text.parentNode = this;
      this.childNodes.push(text);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }
  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  appendChild<T extends MockNode>(node: T): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  append(...nodes: Array<MockNode | string>): void {
    for (const n of nodes) {
      this.appendChild(typeof n === "string" ? new MockTextNode(n) : n);
    }
  }
  prepend(...nodes: Array<MockNode | string>): void {
    const ref = this.childNodes[0] ?? null;
    for (const n of nodes) {
      this.insertBefore(typeof n === "string" ? new MockTextNode(n) : n, ref);
    }
  }
  insertBefore<T extends MockNode>(node: T, ref: MockNode | null): T {
    if (node === ref) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    if (!ref) {
      this.childNodes.push(node);
      return node;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) {
      this.childNodes.push(node);
    } else {
      this.childNodes.splice(idx, 0, node);
    }
    return node;
  }
  removeChild<T extends MockNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx === -1) throw new Error("NotFoundError: child not in parent");
    this.childNodes.splice(idx, 1);
    node.parentNode = null;
    return node;
  }
  replaceChild<T extends MockNode>(newNode: MockNode, oldNode: T): T {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx === -1) throw new Error("NotFoundError: oldNode not in parent");
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    newNode.parentNode = this;
    oldNode.parentNode = null;
    this.childNodes[idx] = newNode;
    return oldNode;
  }
  replaceChildren(...nodes: Array<MockNode | string>): void {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  getBoundingClientRect(): { top: number; left: number; width: number; height: number } {
    this.ownerDocument.layoutReads += 1;
    return { top: 0, left: 0, width: 800, height: 400 };
  }

  private matchesSimple(selector: string): boolean {
    const s = selector.trim();
    if (!s) return false;
    // tag[attr="val"] or tag[attr] or [attr="val"] or [attr] or .class or #id or tag
    if (s.startsWith("#")) return this.id === s.slice(1);
    if (s.startsWith(".")) return this.classList.contains(s.slice(1));
    const bracketMatch = /^([a-z0-9-]*)(\[([^\]=]+)(?:="([^"]*)")?\])$/i.exec(s);
    if (bracketMatch) {
      const [, tag, , attrName, attrVal] = bracketMatch;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (attrVal !== undefined) return this.getAttribute(attrName) === attrVal;
      return this.hasAttribute(attrName);
    }
    return this.tagName === s.toUpperCase();
  }

  querySelectorAll(selector: string): MockElement[] {
    const trimmed = selector.trim();
    if (trimmed.startsWith(":scope >")) {
      const childSel = trimmed.slice(":scope >".length).trim();
      return this.children.filter((c) => c.matchesSimple(childSel));
    }
    const out: MockElement[] = [];
    const walk = (el: MockElement) => {
      for (const child of el.children) {
        if (child.matchesSimple(trimmed)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

export class MockDocument {
  readonly body: MockElement;
  readonly main: MockElement;
  activeElement: MockElement | null = null;
  layoutReads = 0;

  constructor() {
    this.body = new MockElement("body", this);
    this.body.__isRoot = true;
    this.main = new MockElement("main", this);
    this.main.id = "main";
    this.body.append(this.main);
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }
  createTextNode(text: string): MockTextNode {
    return new MockTextNode(text);
  }
  querySelector(selector: string): MockElement | null {
    if (selector === "#main") return this.main;
    return this.body.querySelector(selector);
  }
  querySelectorAll(selector: string): MockElement[] {
    return this.body.querySelectorAll(selector);
  }
}
