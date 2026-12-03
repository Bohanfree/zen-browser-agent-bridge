// ZenAgentChild.sys.mjs - Content-process JSWindowActorChild for Zen Agent Bridge
// Runs natively in Gecko content processes: zero navigator.webdriver, full Shadow DOM
// + same-origin iframe traversal, and true isTrusted:true input via Mozilla Event.sys.mjs.

import { event as wdEvent } from "chrome://remote/content/shared/webdriver/Event.sys.mjs";

const CLICKABLE_ROLE = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|option|checkbox|radio|switch|combobox|listbox|textbox|searchbox|slider|spinbutton|treeitem)$/i;
const SKIP_TAG = new Set(["script", "style", "noscript", "template", "svg", "path", "meta", "link", "head"]);

function clean(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function safeClone(val, depth = 0) {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "boolean" || t === "number" || t === "string") return val;
  if (t === "bigint") return String(val);
  if (depth > 8) return "[max-depth]";
  if (Array.isArray(val)) return val.slice(0, 500).map((x) => safeClone(x, depth + 1));
  if (t === "object") {
    try {
      const out = {};
      const keys = Object.keys(val).slice(0, 200);
      for (const k of keys) {
        try {
          out[k] = safeClone(val[k], depth + 1);
        } catch (_) {
          out[k] = "[unreadable]";
        }
      }
      return out;
    } catch (_) {
      return String(val);
    }
  }
  return String(val);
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
  }

  _nextFrame() {
    const win = this.contentWindow;
    return new Promise((resolve) => {
      if (!win || win.closed) return resolve();
      if (this.document?.hidden) {
        win.setTimeout(resolve, 25);
        return;
      }
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      win.setTimeout(done, 80);
      win.requestAnimationFrame(() => win.requestAnimationFrame(done));
    });
  }

  _resolveTarget(target) {
    const doc = this.document;
    if (!doc) throw new Error("No document in frame");
    if (typeof target === "string") {
      const refMatch = target.match(/^@(?:f\d+_)?(\d+)$/);
      if (refMatch) {
        const wr = this._refs.get(refMatch[1]);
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
    try {
      const hit = root.querySelector(selector);
      if (hit) return hit;
    } catch (_) {}
    const walk = (node) => {
      if (!node) return null;
      const children = node.children || [];
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (el.shadowRoot) {
          try {
            const h = el.shadowRoot.querySelector(selector);
            if (h) return h;
          } catch (_) {}
          const nested = walk(el.shadowRoot);
          if (nested) return nested;
        }
        const deeper = walk(el);
        if (deeper) return deeper;
      }
      return null;
    };
    return walk(root);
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
    const framePrefix = opts.framePrefix ? String(opts.framePrefix) : "";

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
        const nm = clean(el.innerText) || clean(el.getAttribute("aria-label")) || clean(el.getAttribute("title"));
        if (compactLoc && !nm) return;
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
        const nm = clean(el.innerText) || clean(el.getAttribute("aria-label")) || clean(el.getAttribute("title"));
        if (compactLoc && !nm) return;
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
      if ((role && CLICKABLE_ROLE.test(role)) || el.getAttribute("onclick")) {
        if (!inViewport(el, ox, oy, elWin)) return;
        const nm = clean(el.innerText) || clean(el.getAttribute("aria-label")) || clean(el.getAttribute("title"));
        if (compactLoc && !nm) return;
        const ref = record(el, role || "control", { name: nm }, ox, oy, hiddenNow);
        if (ref) {
          out.push(`[@${ref} ${role || "control"} "${nm}"]`);
        }
        return;
      }

      // Same-origin iframe traversal
      if (tag === "iframe") {
        if (!inViewport(el, ox, oy, elWin)) return;
        try {
          const iDoc = el.contentDocument;
          const iWin = el.contentWindow;
          if (iDoc && iDoc.body) {
            const r = el.getBoundingClientRect();
            out.push("\n[iframe]");
            walk(iDoc.body, ox + r.left, oy + r.top, iWin, hiddenNow);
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
    let r = el.getBoundingClientRect();
    const vh = elWin.innerHeight || 800;
    const vw = elWin.innerWidth || 1280;
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) {
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch (_) {
        el.scrollIntoView(true);
      }
      await this._nextFrame();
      r = el.getBoundingClientRect();
    }
    let x = r.left + Math.max(1, r.width / 2);
    let y = r.top + Math.max(1, r.height / 2);
    // If element is inside a same-origin iframe, translate to top frame coordinates
    let curWin = elWin;
    while (curWin && curWin !== win && curWin.frameElement) {
      const fr = curWin.frameElement.getBoundingClientRect();
      x += fr.left;
      y += fr.top;
      curWin = curWin.parent;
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
    await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
    await wdEvent.synthesizeMouseAtPoint(x, y, { button, clickCount }, win);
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

    await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
    await wdEvent.synthesizeMouseAtPoint(x, y, { button: 0, clickCount: 1 }, win);
    try {
      el.focus();
    } catch (_) {}
    await this._nextFrame();

    const strVal = String(value ?? "");
    const sb = Cu.Sandbox(elWin, { sandboxPrototype: elWin, wantXrays: false });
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
          const ok = (() => {
            try { return document.execCommand('insertText', false, val); } catch (_) { return false; }
          })();
          if (!ok) {
            el.textContent = __clear ? val : (el.textContent + val);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: val, inputType: 'insertText' }));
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

    if (submit) {
      await this._press({ key: "Enter" });
    }
    await this._nextFrame();
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      value: el.type === "password" ? "•••" : String(el.value ?? el.textContent ?? "").slice(0, 120),
    };
  }

  async _press({ key }) {
    const win = this.contentWindow;
    const ch = WD_KEY_CHAR[key] ?? (typeof key === "string" && key.length === 1 ? key : null);
    if (!ch) throw new Error(`Unsupported key: ${key}`);
    wdEvent.sendKeys(ch, win);
    await this._nextFrame();
    return { ok: true, key };
  }

  async _type({ text }) {
    const s = String(text ?? "");
    wdEvent.sendKeys(s, this.contentWindow);
    await this._nextFrame();
    return { ok: true, length: s.length };
  }

  async _scroll({ by = null, to = null, x = null, y = null, target = null }) {
    const win = this.contentWindow;
    if (target) {
      const el = this._resolveTarget(target);
      if (by !== null) el.scrollTop += Number(by);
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

  async _eval({ expr }) {
    const win = this.contentWindow;
    const sb = Cu.Sandbox(win, { sandboxPrototype: win, wantXrays: false });
    let val = Cu.evalInSandbox(expr, sb);
    if (val && typeof val === "object" && typeof val.then === "function") {
      val = await val;
    }
    return { ok: true, value: safeClone(val) };
  }

  async _waitFor({ selector = null, expr = null, timeoutMs = 15000, pollMs = 120 }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (selector) {
        const el = this._deepQuerySelector(this.document, selector);
        if (el) return { ok: true, found: true };
      } else if (expr) {
        const res = await this._eval({ expr });
        if (res.value) return { ok: true, found: true, value: res.value };
      } else {
        return { ok: true, found: true };
      }
      await new Promise((r) => this.contentWindow.setTimeout(r, pollMs));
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
