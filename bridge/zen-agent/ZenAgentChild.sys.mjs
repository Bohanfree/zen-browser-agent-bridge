// ZenAgentChild.sys.mjs - Content-process JSWindowActorChild for Zen Agent Bridge
// Runs natively in Gecko content processes: zero navigator.webdriver, full Shadow DOM
// + same-origin iframe traversal, and true isTrusted:true input via Mozilla Event.sys.mjs.

import { event as wdEvent } from "chrome://remote/content/shared/webdriver/Event.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const CLICKABLE_ROLE = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|option|checkbox|radio|switch|combobox|listbox|textbox|searchbox|slider|spinbutton|treeitem)$/i;
const CONTAINER_ROLE = /^(combobox|listbox|menu|tablist|tree|radiogroup)$/i;
const SKIP_TAG = new Set(["script", "style", "noscript", "template", "svg", "path", "meta", "link", "head"]);

function clean(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

export function safeClone(val, depth = 0, state = { remaining: 5000, ancestors: new WeakSet() }) {
  if (--state.remaining < 0) return "[max-nodes]";
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "boolean" || t === "number" || t === "string") return val;
  if (t === "bigint") return String(val);
  if (t !== "object") return `[${t}]`;
  if (state.ancestors.has(val)) return "[Circular]";
  if (depth > 8) return "[max-depth]";
  state.ancestors.add(val);
  try {
    if (Array.isArray(val)) {
      const out = [];
      const length = Math.min(val.length, 500);
      for (let index = 0; index < length && state.remaining > 0; index++) {
        out.push(safeClone(val[index], depth + 1, state));
      }
      if (out.length < length) out.push("[max-nodes]");
      return out;
    }
    const entries = [];
    for (const key of Object.keys(val).slice(0, 200)) {
      if (state.remaining <= 0) { entries.push(["[max-nodes]", true]); break; }
      try {
        entries.push([key, safeClone(val[key], depth + 1, state)]);
      } catch (_) {
        state.remaining--;
        entries.push([key, "[unreadable]"]);
      }
    }
    return Object.fromEntries(entries);
  } catch (_) {
    return "[unreadable]";
  } finally {
    state.ancestors.delete(val);
  }
}

function frameOffset(frame) {
  const rect = frame.getBoundingClientRect();
  const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
  return {
    x: rect.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0),
    y: rect.top + frame.clientTop + (parseFloat(style.paddingTop) || 0),
  };
}

function clickRect(element, win) {
  const rect = element.getBoundingClientRect();
  if (rect.width && rect.height || win.getComputedStyle(element).display !== "contents") return rect;
  for (const child of element.children) {
    const childRect = clickRect(child, win);
    if (childRect.width && childRect.height) return childRect;
  }
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

function sameOriginFrameDocument(frame) {
  let doc;
  try { doc = frame.contentDocument; } catch (err) { if (err.name !== "SecurityError") throw err; }
  const parentPrincipal = frame.ownerDocument?.nodePrincipal;
  const childPrincipal = doc?.nodePrincipal;
  return parentPrincipal && childPrincipal && !parentPrincipal.equals(childPrincipal) ? null : doc;
}

const WD_KEY_CHAR = {
  Enter: "\uE007",
  Return: "\uE006",
  Escape: "\uE00C",
  Esc: "\uE00C",
  Tab: "\uE004",
  Backspace: "\uE003",
  Delete: "\uE017",
  Space: " ",
  " ": " ",
  ArrowUp: "\uE013",
  ArrowDown: "\uE015",
  ArrowLeft: "\uE012",
  ArrowRight: "\uE014",
  Home: "\uE011",
  End: "\uE010",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
};

export class ZenAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._refs = new Map(); // refKey (string, e.g. "12") -> WeakRef<Element>
    this._refCounter = 0;
    this._framePrefix = "";
  }

  _nextFrame() {
    const win = this.contentWindow;
    return new Promise((resolve) => {
      if (!win || win.closed) return resolve();
      if (this.document?.hidden) {
        setTimeout(resolve, 25);
        return;
      }
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(done, 80);
      win.requestAnimationFrame(() => win.requestAnimationFrame(done));
    });
  }

  _resolveTarget(target) {
    const doc = this.document;
    if (!doc) throw new Error("No document in frame");
    if (typeof target === "string") {
      const refMatch = target.match(/^@(?:(f\d+)_)?(\d+)$/);
      if (refMatch) {
        if ((refMatch[1] || "") !== this._framePrefix) {
          throw new Error(`Frame prefix mismatch for ref: ${target}`);
        }
        const wr = this._refs.get(refMatch[2]);
        const el = wr ? wr.deref() : null;
        if (!el || !el.isConnected) {
          throw new Error(`Stale or unknown ref: ${target} (run viewportSnapshot/observe again)`);
        }
        return el;
      }
      const el = this._deepQuerySelector(doc, target);
      if (!el) throw new Error(`Selector not found: ${target}`);
      return el;
    }
    throw new Error(`Invalid target: ${JSON.stringify(target)}`);
  }

  _deepQuerySelector(root, selector) {
    if (!root) return null;
    const hit = root.querySelector(selector);
    if (hit) return hit;
    const walk = (node) => {
      for (const el of node.children || []) {
        if (el.shadowRoot) {
          const nested = this._deepQuerySelector(el.shadowRoot, selector);
          if (nested) return nested;
        }
        if (el.localName === "iframe" || el.localName === "frame") {
          const nested = this._deepQuerySelector(sameOriginFrameDocument(el), selector);
          if (nested) return nested;
        }
        const deeper = walk(el);
        if (deeper) return deeper;
      }
      return null;
    };
    return walk(root);
  }

  _visibleSubframeIds({ viewportOnly = true, bufferPx = 120 } = {}) {
    const ids = [];
    const win = this.contentWindow;
    const useViewport = viewportOnly !== false && win?.innerWidth >= 50 && win?.innerHeight >= 50;
    const buffer = Number.isFinite(bufferPx) ? bufferPx : 120;
    const visit = (root) => {
      for (const element of root.querySelectorAll("iframe, frame")) {
        const id = element.browsingContext?.id ?? element.frameLoader?.browsingContext?.id;
        if (id == null) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) continue;
        if (useViewport && (rect.right < -buffer || rect.bottom < -buffer ||
            rect.left > win.innerWidth + buffer || rect.top > win.innerHeight + buffer)) continue;
        if (element.checkVisibility && !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        ids.push(id);
      }
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    if (this.document) visit(this.document);
    return ids;
  }

  _getPageInfo() {
    const win = this.contentWindow;
    const doc = this.document;
    const de = doc?.documentElement;
    const body = doc?.body;
    const w = win?.innerWidth || de?.clientWidth || 0;
    const h = win?.innerHeight || de?.clientHeight || 0;
    const pw = Math.max(de?.scrollWidth || 0, body?.scrollWidth || 0, w);
    const ph = Math.max(de?.scrollHeight || 0, body?.scrollHeight || 0, h);
    let webdriver = false;
    try {
      webdriver = Boolean(win?.navigator?.webdriver);
    } catch (_) {}
    return {
      url: String(doc?.location?.href || win?.location?.href || ""),
      title: String(doc?.title || ""),
      readyState: String(doc?.readyState || ""),
      w,
      h,
      sx: Math.round(win?.scrollX || 0),
      sy: Math.round(win?.scrollY || 0),
      pw,
      ph,
      webdriver,
    };
  }

  _scan(opts = {}) {
    const win = this.contentWindow;
    const doc = this.document;
    if (!win || !doc) return { url: "", title: "", text: "", elements: [], headings: [] };

    const viewportOnly = opts.viewportOnly !== false;
    const bufferPx = Number.isFinite(opts.bufferPx) ? opts.bufferPx : 120;
    const compactLoc = opts.compactLoc !== false;
    const showHidden = Boolean(opts.showHidden);
    const withRects = Boolean(opts.withRects);
    const maxElements = Number.isFinite(opts.maxElements) ? opts.maxElements : 500;
    const framePrefix = opts.framePrefix ?? this._framePrefix;
    if (framePrefix !== "" && !/^f\d+$/.test(framePrefix)) throw new Error("Invalid scan frame prefix");

    let root = doc.body || doc.documentElement;
    if (opts.within) {
      root = this._resolveTarget(opts.within);
    }
    if (!root) return { url: String(doc.location?.href || ""), title: String(doc.title || ""), text: "", elements: [], headings: [] };

    // Reset ref map on fresh main scan so @1..@N stay compact and deterministic
    if (!opts.preserveRefs) {
      this._refs.clear();
      this._refCounter = 0;
    }
    this._framePrefix = framePrefix;

    const rawVw = win.innerWidth || doc.documentElement?.clientWidth || 0;
    const rawVh = win.innerHeight || doc.documentElement?.clientHeight || 0;
    const isCollapsedBg = rawVw < 50 || rawVh < 50;
    const effectiveViewportOnly = viewportOnly && !isCollapsedBg;
    const vw = rawVw || 1280;
    const vh = rawVh || 800;

    const pushRef = (el) => {
      const id = String(++this._refCounter);
      this._refs.set(id, new WeakRef(el));
      return framePrefix ? `${framePrefix}_${id}` : id;
    };

    const visible = (el, elWin) => {
      try {
        const s = (elWin || win).getComputedStyle(el);
        if (!s || s.display === "none" || s.visibility === "hidden" || s.opacity === "0") {
          return false;
        }
        if (s.display === "contents" || isCollapsedBg) return true;
        const r = el.getBoundingClientRect();
        return !(r.width === 0 && r.height === 0);
      } catch (_) {
        return true;
      }
    };

    const inViewportRect = (r, ox, oy) => {
      if (!effectiveViewportOnly) return true;
      const top = r.top + oy;
      const bottom = r.bottom + oy;
      const left = r.left + ox;
      const right = r.right + ox;
      return bottom >= -bufferPx && top <= vh + bufferPx && right >= -bufferPx && left <= vw + bufferPx;
    };

    const inViewport = (el, ox, oy, elWin) => {
      if (!effectiveViewportOnly) return true;
      try {
        const s = (elWin || win).getComputedStyle(el);
        if (s && s.display === "contents") return true;
        return inViewportRect(el.getBoundingClientRect(), ox, oy);
      } catch (_) {
        return true;
      }
    };

    const textInViewport = (textNode, ox, oy, elWin) => {
      if (!effectiveViewportOnly) return true;
      try {
        const pe = textNode.parentElement;
        if (pe) {
          const s = (elWin || win).getComputedStyle(pe);
          if (s && s.display !== "contents") {
            return inViewportRect(pe.getBoundingClientRect(), ox, oy);
          }
        }
        const range = textNode.ownerDocument.createRange();
        range.selectNodeContents(textNode);
        return inViewportRect(range.getBoundingClientRect(), ox, oy);
      } catch (_) {
        return true;
      }
    };

    const nameOf = (el) => {
      const aria = clean(el.getAttribute("aria-label"));
      if (aria) return aria;
      const lblId = el.getAttribute("aria-labelledby");
      if (lblId) {
        const parts = lblId.split(/\s+/).map((id) => clean(el.ownerDocument?.getElementById(id)?.innerText)).filter(Boolean);
        if (parts.length) return parts.join(" ");
      }
      if (el.id) {
        try {
          const lbl = el.ownerDocument?.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) {
            const t = clean(lbl.innerText);
            if (t) return t;
          }
        } catch (_) {}
      }
      return clean(el.placeholder || el.title || el.name || "");
    };

    const controlName = (el) => nameOf(el) || clean(el.innerText) ||
      clean(el.querySelector("img[alt]")?.getAttribute("alt")) ||
      clean(el.querySelector("svg title")?.textContent);

    const out = [];
    const els = [];
    const headings = [];

    const record = (el, role, extra, ox, oy, hiddenNow) => {
      if (els.length >= maxElements) return null;
      const ref = pushRef(el);
      const rec = { ref: "@" + ref, role };
      if (extra) {
        for (const k of Object.keys(extra)) {
          let v = extra[k];
          if (v === "" || v === null || v === undefined) continue;
          if (compactLoc && k === "href" && typeof v === "string" && v.length > 96) {
            v = v.slice(0, 96) + "…";
          }
          rec[k] = v;
        }
      }
      if (hiddenNow) rec.hidden = true;
      if (withRects) {
        const r = el.getBoundingClientRect();
        rec.rect = {
          x: Math.round(r.left + ox),
          y: Math.round(r.top + oy),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      }
      els.push(rec);
      return ref;
    };

    const walk = (node, ox, oy, elWin, hiddenAncestor) => {
      if (!node) return;
      if (node.nodeType === 3) {
        if (hiddenAncestor) return;
        if (viewportOnly && !textInViewport(node, ox, oy, elWin)) return;
        const t = clean(node.textContent);
        if (t) out.push(t);
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;

      if (node.nodeType === 11) {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          walk(c, ox, oy, elWin, hiddenAncestor);
        }
        return;
      }

      const el = node;
      const tag = (el.tagName || "").toLowerCase();
      if (SKIP_TAG.has(tag)) return;

      const isVis = visible(el, elWin);
      const hiddenNow = hiddenAncestor || !isVis;
      if (hiddenNow && !showHidden) return;

      if (/^h[1-6]$/.test(tag)) {
        if (hiddenNow) return;
        if (!inViewport(el, ox, oy, elWin)) return;
        const txt = clean(el.innerText);
        if (txt) {
          const h = "#".repeat(Number(tag[1])) + " " + txt;
          headings.push(h);
          out.push("\n" + h + "\n");
        }
        return;
      }

      if (tag === "a") {
        if (!inViewport(el, ox, oy, elWin)) return;
        const nm = controlName(el) || "(icon link)";
        const ref = record(el, "link", { name: nm, href: el.href || "" }, ox, oy, hiddenNow);
        if (ref) {
          out.push(
            compactLoc
              ? `[@${ref} link "${nm}"]`
              : `[ref=@${ref} link: ${nm} -> ${el.href || ""}]`
          );
        }
        return;
      }

      if (tag === "button") {
        if (!inViewport(el, ox, oy, elWin)) return;
        const nm = controlName(el) || "(icon button)";
        const ref = record(el, "button", { name: nm, disabled: el.disabled || undefined }, ox, oy, hiddenNow);
        if (ref) {
          out.push(`[@${ref} button "${nm}"]`);
        }
        return;
      }

      if (tag === "input") {
        const inputType = (el.type || "text").toLowerCase();
        if (inputType === "hidden") return;
        if (!inViewport(el, ox, oy, elWin)) return;
        const nm = nameOf(el);
        const val = inputType === "password" ? (el.value ? "•••" : "") : String(el.value || "").slice(0, 120);
        const extra = { type: inputType, name: nm, value: val };
        if (inputType === "checkbox" || inputType === "radio") extra.checked = Boolean(el.checked);
        const ref = record(el, "input", extra, ox, oy, hiddenNow);
        if (ref) {
          const stateStr = (inputType === "checkbox" || inputType === "radio")
            ? (el.checked ? " checked" : " unchecked")
            : (val ? ` val="${val}"` : "");
          out.push(`[@${ref} input:${inputType} "${nm}"${stateStr}]`);
        }
        return;
      }

      if (tag === "textarea" || tag === "select") {
        if (!inViewport(el, ox, oy, elWin)) return;
        const nm = nameOf(el);
        const val = String(el.value || "").slice(0, 120);
        const ref = record(el, tag, { name: nm, value: val }, ox, oy, hiddenNow);
        if (ref) {
          out.push(`[@${ref} ${tag} "${nm}"${val ? ` val="${val}"` : ""}]`);
        }
        return;
      }

      if (tag === "img") {
        if (hiddenNow) return;
        if (!inViewport(el, ox, oy, elWin)) return;
        const alt = clean(el.alt);
        if (alt) out.push(`[img: ${alt}]`);
        return;
      }

      if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) {
        if (!inViewport(el, ox, oy, elWin)) return;
        const nm = nameOf(el) || clean(el.innerText).slice(0, 80);
        const ref = record(el, "textbox", { name: nm, contentEditable: true }, ox, oy, hiddenNow);
        if (ref) {
          out.push(`[@${ref} textbox "${nm}"]`);
        }
        return;
      }

      const role = el.getAttribute("role");
      const containerRole = role && CONTAINER_ROLE.test(role);
      const hasClick = el.hasAttribute("onclick") || typeof el.onclick === "function";
      if (containerRole || (role && CLICKABLE_ROLE.test(role)) || hasClick) {
        if (inViewport(el, ox, oy, elWin)) {
          const nm = controlName(el) || "(unnamed)";
          const ref = record(el, role || "control", { name: nm }, ox, oy, hiddenNow);
          if (ref) out.push(`[@${ref} ${role || "control"} "${nm}"]`);
        }
        if (!containerRole && !hasClick) return;
      }

      // Same-origin iframe traversal
      if (tag === "iframe") {
        if (!inViewport(el, ox, oy, elWin)) return;
        try {
          const iDoc = sameOriginFrameDocument(el);
          const iWin = el.contentWindow;
          if (iDoc && iDoc.body) {
            const offset = frameOffset(el);
            out.push("\n[iframe]");
            walk(iDoc.body, ox + offset.x, oy + offset.y, iWin, hiddenNow);
            out.push("[/iframe]\n");
          }
        } catch (_) {
          // Cross-origin iframes are handled by parent browsingContext recursion
        }
        return;
      }

      const isBlock = /^(p|div|li|tr|section|article|main|header|footer|nav|aside|blockquote|pre|dt|dd)$/.test(tag);
      if (isBlock) out.push("\n");

      if (el.shadowRoot) {
        walk(el.shadowRoot, ox, oy, elWin, hiddenNow);
      }
      for (let c = el.firstChild; c; c = c.nextSibling) {
        walk(c, ox, oy, elWin, hiddenNow);
      }
      if (isBlock) out.push("\n");
    };

    walk(root, 0, 0, win, false);

    const text = out
      .join(" ")
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return {
      url: String(doc.location?.href || ""),
      title: String(doc.title || ""),
      text,
      elements: els,
      headings,
      info: this._getPageInfo(),
    };
  }

  _readerArticle() {
    const doc = this.document;
    if (!doc || !doc.body) {
      return { url: "", title: "", text: "", length: 0, bodyLength: 0, rung: "dom-reader" };
    }
    const cleanText = (t) =>
      String(t || "")
        .replace(/\r/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const bodyLen = (doc.body.innerText || "").trim().length;
    const selectors = [
      "article .markdown-body",
      ".markdown-body",
      "article",
      "main article",
      "#main-content",
      ".asset-content",
      ".entry-content",
      ".post-content",
      ".article-content",
      "main",
      '[role="main"]',
    ];
    let best = null;
    let bestScore = 0;
    for (const sel of selectors) {
      for (const el of doc.querySelectorAll(sel)) {
        const txt = (el.innerText || "").trim();
        if (txt.length < 200) continue;
        const pCount = el.querySelectorAll("p, pre, li, h2, h3").length;
        const score = txt.length + pCount * 80;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
    }
    if (!best) best = doc.body;
    const clone = best.cloneNode(true);
    for (const bad of clone.querySelectorAll(
      "script,style,noscript,nav,aside,footer,header,.sidebar,.toc,.comments,#comments"
    )) {
      bad.remove();
    }
    // innerText on detached clone can be empty in Gecko; fallback to textContent formatting
    const raw = clone.innerText || clone.textContent || "";
    const text = cleanText(raw);
    return {
      url: String(doc.location?.href || ""),
      title: String(doc.title || ""),
      text,
      length: text.length,
      bodyLength: bodyLen,
      rung: "dom-reader",
    };
  }

  async _ensureVisibleAndCoords(target) {
    const win = this.contentWindow;
    if (target && typeof target === "object" && Number.isFinite(target.x) && Number.isFinite(target.y)) {
      return { el: null, x: target.x, y: target.y, elWin: win };
    }
    const el = this._resolveTarget(target);
    const elWin = el.ownerDocument?.defaultView || win;
    const scrollIfNeeded = (element, frameWin, rect) => {
      const vh = frameWin.innerHeight || 800;
      const vw = frameWin.innerWidth || 1280;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      if (centerY >= 0 && centerY < vh && centerX >= 0 && centerX < vw) return false;
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return true;
    };
    const frames = [];
    let moved = scrollIfNeeded(el, elWin, clickRect(el, elWin));
    for (let curWin = elWin; curWin !== win; curWin = curWin.parent) {
      const frame = curWin.frameElement;
      if (!frame) throw new Error("Cannot translate coordinates out of the target frame");
      frames.push(frame);
      moved = scrollIfNeeded(frame, curWin.parent, frame.getBoundingClientRect()) || moved;
    }
    if (moved) {
      await this._nextFrame();
    }
    const rect = clickRect(el, elWin);
    if (!rect.width || !rect.height) throw new Error(`Target has no clickable rectangle: ${target}`);
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    for (const frame of frames) {
      const offset = frameOffset(frame);
      x += offset.x;
      y += offset.y;
    }
    return { el, x: Math.round(x), y: Math.round(y), elWin };
  }

  async _click({ target, button = 0, clickCount = 1 }) {
    const win = this.contentWindow;
    const { el, x, y } = await this._ensureVisibleAndCoords(target);
    const meta = {
      ok: true,
      x,
      y,
      tag: el ? el.tagName.toLowerCase() : null,
      text: el ? clean(el.innerText || el.getAttribute("aria-label") || el.value).slice(0, 100) : null,
      href: el?.href || null,
      trusted: true,
    };
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 10) throw new Error("clickCount must be an integer from 1 to 10");
    await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
    for (let count = 1; count <= clickCount; count++) {
      await wdEvent.synthesizeMouseAtPoint(x, y, { button, clickCount: count }, win);
    }
    return meta;
  }

  async _hover({ target }) {
    const win = this.contentWindow;
    const { el, x, y } = await this._ensureVisibleAndCoords(target);
    await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
    await this._nextFrame();
    return { ok: true, x, y, tag: el ? el.tagName.toLowerCase() : null };
  }

  async _fill({ target, value, clear = true, submit = false }) {
    const win = this.contentWindow;
    const { el, x, y, elWin } = await this._ensureVisibleAndCoords(target);
    if (!el) throw new Error("fill requires an element target (@ref or selector)");

    const tag = el.tagName.toLowerCase();
    if (tag !== "select") {
      await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
      await wdEvent.synthesizeMouseAtPoint(x, y, { button: 0, clickCount: 1 }, win);
    }
    try {
      el.focus();
    } catch (_) {}
    await this._nextFrame();

    const strVal = String(value ?? "");
    const sb = Cu.Sandbox(elWin, { sandboxPrototype: elWin, wantXrays: false });
    try {
      sb.__targetEl = el.wrappedJSObject || el;
      sb.__val = strVal;
      sb.__clear = Boolean(clear);
      Cu.evalInSandbox(
      `(() => {
        const el = __targetEl;
        const val = __val;
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'select') {
          let matched = false;
          for (const opt of el.options) {
            if (opt.value === val || opt.text.trim() === val) {
              el.value = opt.value;
              matched = true;
              break;
            }
          }
          if (!matched) el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
        if (el.isContentEditable) {
          el.focus();
          if (__clear) {
            try { document.execCommand('selectAll', false, null); } catch (_) {}
          }
          const deleting = __clear && val === '';
          const ok = (() => {
            try { return document.execCommand(deleting ? 'delete' : 'insertText', false, deleting ? null : val); } catch (_) { return false; }
          })();
          if (!ok) {
            el.textContent = __clear ? val : (el.textContent + val);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: deleting ? null : val, inputType: deleting ? 'deleteContentBackward' : 'insertText' }));
          }
          return;
        }
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextVal = __clear ? val : (String(el.value || '') + val);
        if (setter) setter.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: val, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
        sb
      );
    } finally {
      Cu.nukeSandbox(sb);
    }

    if (submit) {
      wdEvent.sendKeys(WD_KEY_CHAR.Enter, elWin);
    }
    await this._nextFrame();
    return {
      ok: true,
      tag,
      value: el.type === "password" ? "•••" : String(el.value ?? el.textContent ?? "").slice(0, 120),
    };
  }

  _keyboardWindow(target) {
    if (target == null) return this.contentWindow;
    const element = this._resolveTarget(target);
    element.focus();
    return element.ownerDocument.defaultView;
  }

  async _press({ key, target }) {
    const ch = WD_KEY_CHAR[key] ?? (typeof key === "string" && key.length === 1 ? key : null);
    if (!ch) throw new Error(`Unsupported key: ${key}`);
    wdEvent.sendKeys(ch, this._keyboardWindow(target));
    await this._nextFrame();
    return { ok: true, key };
  }

  async _type({ text, target }) {
    const s = String(text ?? "");
    wdEvent.sendKeys(s, this._keyboardWindow(target));
    await this._nextFrame();
    return { ok: true, length: s.length };
  }

  async _scroll({ by = null, to = null, x = null, y = null, target = null }) {
    const win = this.contentWindow;
    if (target) {
      const el = this._resolveTarget(target);
      if (by !== null) el.scrollTop += Number(by);
      else if (to === "top") el.scrollTop = 0;
      else if (to === "bottom") el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      else if (to !== null) el.scrollTop = Number(to);
      else if (y !== null) el.scrollTop = Number(y);
      await this._nextFrame();
      return { ok: true, scrollTop: Math.round(el.scrollTop), scrollHeight: el.scrollHeight };
    }
    if (by !== null) {
      win.scrollBy(0, Number(by));
    } else if (to === "top") {
      win.scrollTo(0, 0);
    } else if (to === "bottom") {
      win.scrollTo(0, Math.max(this.document?.body?.scrollHeight || 0, this.document?.documentElement?.scrollHeight || 0));
    } else if (typeof to === "number") {
      win.scrollTo(win.scrollX, to);
    } else if (x !== null || y !== null) {
      win.scrollTo(x !== null ? Number(x) : win.scrollX, y !== null ? Number(y) : win.scrollY);
    }
    await this._nextFrame();
    return { ok: true, ...this._getPageInfo() };
  }

  async _eval({ expr, timeoutMs = 5000 }) {
    const win = this.contentWindow;
    const sb = Cu.Sandbox(win, { sandboxPrototype: win, wantXrays: false });
    let timer;
    const timeout = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(30000, timeoutMs)) : 5000;
    try {
      let val = Cu.evalInSandbox(expr, sb);
      if (val && typeof val.then === "function") {
        val = await Promise.race([
          val,
          new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Evaluation timed out after ${timeout}ms`)), timeout);
          }),
        ]);
      }
      return { ok: true, value: safeClone(val) };
    } finally {
      clearTimeout(timer);
      Cu.nukeSandbox(sb);
    }
  }

  async _waitFor({ selector = null, expr = null, timeoutMs = 15000, pollMs = 120 }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (selector) {
        const el = this._deepQuerySelector(this.document, selector);
        if (el) return { ok: true, found: true };
      } else if (expr) {
        const res = await this._eval({ expr, timeoutMs: Math.min(5000, deadline - Date.now()) });
        if (res.value) return { ok: true, found: true, value: res.value };
      } else {
        return { ok: true, found: true };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(pollMs, deadline - Date.now()))));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms (${selector || expr})`);
  }

  async receiveMessage(message) {
    const data = message.data || {};
    switch (message.name) {
      case "ZenAgent:Ping":
        return { ok: true, ...this._getPageInfo() };
      case "ZenAgent:PageInfo":
        return this._getPageInfo();
      case "ZenAgent:Scan":
        return this._scan(data);
      case "ZenAgent:VisibleSubframes":
        return this._visibleSubframeIds(data);
      case "ZenAgent:ReaderArticle":
        return this._readerArticle();
      case "ZenAgent:Click":
        return await this._click(data);
      case "ZenAgent:Hover":
        return await this._hover(data);
      case "ZenAgent:Fill":
        return await this._fill(data);
      case "ZenAgent:Press":
        return await this._press(data);
      case "ZenAgent:Type":
        return await this._type(data);
      case "ZenAgent:Scroll":
        return await this._scroll(data);
      case "ZenAgent:Eval":
        return await this._eval(data);
      case "ZenAgent:WaitFor":
        return await this._waitFor(data);
      default:
        throw new Error(`Unknown ZenAgentChild message: ${message.name}`);
    }
  }
}
