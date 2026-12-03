import { readFile } from "node:fs/promises";

export async function loadActor(name) {
  const file = new URL(`../bridge/zen-agent/ZenAgent${name}.sys.mjs`, import.meta.url);
  const source = (await readFile(file, "utf8"))
    .replace(/import \{ HttpServer \}[^;]+;/, "const HttpServer = globalThis.gecko.HttpServer;")
    .replace(/import \{ capture \}[^;]+;/, "const capture = globalThis.gecko.capture;")
    .replace(/import \{ event as wdEvent \}[^;]+;/, "const wdEvent = globalThis.gecko.wdEvent;")
    .replace(/import \{ setTimeout, clearTimeout \}[^;]+;/, "const { setTimeout, clearTimeout } = globalThis;");
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

export function geckoURI(input) {
  const parsed = new URL(input);
  return { spec: parsed.href, schemeIs: (scheme) => parsed.protocol === `${scheme}:` };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export function tabIn(win, overrides = {}) {
  const attributes = new Map();
  const doc = win?.document || { defaultView: win };
  if (doc && !doc.defaultView) doc.defaultView = win;
  return {
    ownerDocument: doc,
    isConnected: true,
    closing: false,
    linkedBrowser: { currentURI: { spec: "https://example.test/old" }, webProgress: {}, contentTitle: "Test" },
    hasAttribute: (key) => attributes.has(key),
    getAttribute: (key) => attributes.get(key) ?? null,
    setAttribute: (key, value) => attributes.set(key, value),
    removeAttribute: (key) => attributes.delete(key),
    ...overrides,
  };
}

export function chromeDocument() {
  const makeNode = () => ({
    style: {}, children: [], listeners: new Map(),
    appendChild(node) { this.children.push(node); node.parent = this; return node; },
    remove() { this.parent.children = this.parent.children.filter((node) => node !== this); },
    querySelector(selector) { return this.children.find((node) => `.${node.className}` === selector); },
    addEventListener(name, fn) { this.listeners.set(name, fn); },
    click() { this.listeners.get("click")?.(); },
  });
  const root = makeNode();
  return {
    documentElement: root,
    createElementNS: makeNode,
    getElementById: (id) => root.children.find((node) => node.id === id),
  };
}
