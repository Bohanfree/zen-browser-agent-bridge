// ZenAgentServer.sys.mjs - Privileged local JSON-RPC server inside Zen Browser
// Route B: runs via AutoConfig in parent process, zero navigator.webdriver,
// native gZenWorkspaces integration, Fission cross-origin iframe routing,
// compositor background screenshots, and Phi-style Take Control UI pill.

import { HttpServer } from "chrome://remote/content/server/httpd.sys.mjs";
import { capture } from "chrome://remote/content/shared/Capture.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const BRIDGE_VERSION = "1.2.0";
const PREFERRED_PORT = 19222;
const PILL_ID = "zen-agent-bridge-pill";
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;
const FRAME_REF = /^@(f\d+)_\d+$/;
const WS_ICON_PREFIX = /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]|\s)+/u;

function parseNavigationURL(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing url");
  const url = value.trim();
  if (!/^https?:\/\//i.test(url) && url.toLowerCase() !== "about:blank") {
    throw new Error("URL must use http:, https:, or about:blank");
  }
  const uri = Services.io.newURI(url);
  if (!uri.schemeIs("http") && !uri.schemeIs("https") && uri.spec.toLowerCase() !== "about:blank") {
    throw new Error("URL must use http:, https:, or about:blank");
  }
  return uri;
}

function logMsg(msg) {
  try {
    Services.console.logStringMessage("[ZenAgentServer] " + msg);
  } catch (_) {}
}

function generateToken() {
  try {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch (_) {
    const u1 = Services.uuid.generateUUID().toString().replace(/[^a-f0-9]/gi, "");
    const u2 = Services.uuid.generateUUID().toString().replace(/[^a-f0-9]/gi, "");
    return (u1 + u2).slice(0, 64);
  }
}

function getBridgeFile(createDir = false) {
  const home = Services.dirsvc.get("Home", Ci.nsIFile);
  const dir = home.clone();
  dir.append(".zen-agent-bridge");
  if (createDir && !dir.exists()) {
    dir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
  }
  const f = dir.clone();
  f.append("bridge.json");
  return f;
}

function writeUtf8File(nsFile, text) {
  const parent = nsFile.parent;
  const temporary = parent.clone();
  temporary.append(".bridge.json.tmp");
  temporary.createUnique(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
  const cleanupFile = temporary.clone();
  try {
    if (Services.appinfo.OS !== "WINNT") temporary.permissions = 0o600;
    const fos = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(Ci.nsIFileOutputStream);
    fos.init(temporary, 0x02 | 0x20, 0o600, 0);
    try {
      const bos = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
      bos.setOutputStream(fos);
      bos.writeByteArray(new TextEncoder().encode(text));
      bos.flush();
    } finally {
      fos.close();
    }
    temporary.moveTo(parent, nsFile.leafName);
  } finally {
    if (cleanupFile.exists()) cleanupFile.remove(false);
  }
}

function readUtf8Stream(stream, maxBytes) {
  if (!stream) return "";
  const avail = stream.available();
  if (avail > maxBytes) throw new RangeError("Request body too large");
  if (!avail) return "";
  const bis = Cc["@mozilla.org/binaryinputstream;1"].createInstance(
    Ci.nsIBinaryInputStream
  );
  bis.setInputStream(stream);
  const bytes = new Uint8Array(avail);
  let off = 0;
  while (off < avail) {
    const chunk = bis.readByteArray(avail - off);
    if (!chunk.length) break;
    bytes.set(chunk, off);
    off += chunk.length;
  }
  return new TextDecoder("utf-8").decode(bytes.subarray(0, off));
}

function readRequestBodyUtf8(request) {
  if (request.hasHeader("Content-Length") && Number(request.getHeader("Content-Length")) > MAX_REQUEST_BYTES) {
    throw new RangeError("Request body too large");
  }
  return readUtf8Stream(request.bodyInputStream, MAX_REQUEST_BYTES);
}

function writeJson(response, statusCode, statusText, obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  response.setStatusLine("1.1", statusCode, statusText);
  response.setHeader("Content-Type", "application/json; charset=utf-8", false);
  response.setHeader("Content-Length", String(bytes.length), false);
  response.setHeader("Cache-Control", "no-store", false);
  const out = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
  out.setOutputStream(response.bodyOutputStream);
  const chunkSize = 65536;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    out.writeByteArray(bytes.subarray(offset, offset + chunkSize));
  }
}

let tabStateFlusher;
function flushTabState(win, browser) {
  if (!browser) return;
  if (tabStateFlusher === undefined) {
    tabStateFlusher = null;
    for (const path of [
      "resource:///modules/sessionstore/TabStateFlusher.sys.mjs",
      "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
    ]) {
      try {
        tabStateFlusher = ChromeUtils.importESModule(path).TabStateFlusher;
        if (tabStateFlusher) break;
      } catch (_) {}
    }
  }
  try {
    Promise.resolve((tabStateFlusher || win.TabStateFlusher)?.flush(browser)).catch((err) => logMsg("Tab state flush: " + err));
  } catch (err) {
    logMsg("Tab state flush: " + err);
  }
}

export class ZenAgentBridgeImpl {
  constructor() {
    this.server = null;
    this.port = 0;
    this.token = "";
    this.startedAt = 0;
    this.nextTabId = 1;
    this.tabsById = new Map(); // tabId -> WeakRef(tab)
    this.activeTabId = null;
    this.lastTabClientId = null;
    this.agentWorkspaceId = null;
    this.ownedWorkspaces = new Set(); // wsIds created by this bridge
    this.ephemeralWorkspaces = new Map();
    this.workspaceQueue = Promise.resolve();
    this.ownership = "agent"; // "agent" | "user"
    this.ownershipLockedByUser = false;
    this.lastAction = "";
    this.pillTimer = null;
    this.frameMaps = new WeakMap(); // browser -> Map<prefix, browsingContextId>
    this.nextFrameId = 1;
    this.navigationCancels = new Set();
    this.pendingSleeps = new Map();
    this.quitObserver = null;
    this.windowObserver = null;
    this.agentWorkspaceWindow = null;
    this.stopped = false;
  }

  start() {
    if (this.server) return;
    this.stopped = false;
    this.token = generateToken();
    this.startedAt = Date.now();
    this.server = new HttpServer();

    this.server.registerPathHandler("/health", (req, res) => {
      writeJson(res, 200, "OK", {
        ok: true,
        bridgeVersion: BRIDGE_VERSION,
        appName: Services.appinfo.name,
        appVersion: Services.appinfo.version,
        platformVersion: Services.appinfo.platformVersion,
        pid: Services.appinfo.processID,
        port: this.port,
        ownership: this.ownership,
      });
    });

    this.server.registerPathHandler("/rpc", (req, res) => {
      res.processAsync();
      this._handleRpc(req, res).catch((err) => {
        try {
          writeJson(res, 500, "Internal Server Error", {
            ok: false,
            error: String(err?.message || err),
          });
        } catch (_) {}
      }).finally(() => {
        try {
          res.finish();
        } catch (_) {}
      });
    });

    try {
      this.server.start(PREFERRED_PORT);
      this.port = this.server.identity.primaryPort;
    } catch (_) {
      this.server.start(-1);
      this.port = this.server.identity.primaryPort;
    }

    const info = {
      port: this.port,
      host: "127.0.0.1",
      token: this.token,
      pid: Services.appinfo.processID,
      appName: Services.appinfo.name,
      appVersion: Services.appinfo.version,
      platformVersion: Services.appinfo.platformVersion,
      bridgeVersion: BRIDGE_VERSION,
      startedAt: new Date(this.startedAt).toISOString(),
    };
    try {
      writeUtf8File(getBridgeFile(true), JSON.stringify(info, null, 2));
    } catch (err) {
      logMsg("Failed writing bridge.json: " + err);
    }

    this.quitObserver = {
      observe: (subject, topic) => {
        if (topic === "quit-application-granted") {
          this.stop();
        }
      },
    };
    Services.obs.addObserver(this.quitObserver, "quit-application-granted");
    this.windowObserver = { observe: (win) => {
      if (this.ownership === "user") this._updatePill(win);
      else this._resumeWorkspaceTimers();
    } };
    Services.obs.addObserver(this.windowObserver, "browser-delayed-startup-finished");
    logMsg(`Listening on http://127.0.0.1:${this.port} (Zen ${Services.appinfo.version})`);
  }

  stop() {
    this.stopped = true;
    if (this.quitObserver) {
      try { Services.obs.removeObserver(this.quitObserver, "quit-application-granted"); } catch (_) {}
      this.quitObserver = null;
    }
    if (this.windowObserver) {
      try { Services.obs.removeObserver(this.windowObserver, "browser-delayed-startup-finished"); } catch (_) {}
      this.windowObserver = null;
    }
    for (const cancel of this.navigationCancels) cancel();
    for (const cancel of this.pendingSleeps.values()) cancel();
    for (const meta of this.ephemeralWorkspaces.values()) clearTimeout(meta.timer);
    this.ephemeralWorkspaces.clear();
    this.ownedWorkspaces.clear();
    this.tabsById.clear();
    this.activeTabId = null;
    this.lastTabClientId = null;
    this.agentWorkspaceId = null;
    this.agentWorkspaceWindow = null;
    this.frameMaps = new WeakMap();
    this._syncPills(null, null, { hide: true, force: true });
    this.ownership = "agent";
    this.ownershipLockedByUser = false;
    try {
      const f = getBridgeFile();
      if (this.token && f.exists()) {
        const input = Cc["@mozilla.org/network/file-input-stream;1"].createInstance(Ci.nsIFileInputStream);
        input.init(f, 0x01, 0, 0);
        let info;
        try { info = JSON.parse(readUtf8Stream(input, 65536)); } finally { input.close(); }
        if (info?.pid === Services.appinfo.processID && info.token === this.token) f.remove(false);
      }
    } catch (_) {}
    if (this.server) {
      try {
        this.server.stop(() => {});
      } catch (_) {}
      this.server = null;
    }
    this.token = "";
  }

  _checkAuth(request) {
    if (!this.token || !request.hasHeader("Authorization")) return false;
    const auth = request.getHeader("Authorization");
    const expected = `Bearer ${this.token}`;
    let mismatch = auth.length ^ expected.length;
    for (let index = 0; index < expected.length; index++) {
      mismatch |= (auth.charCodeAt(index) || 0) ^ expected.charCodeAt(index);
    }
    return mismatch === 0;
  }

  _sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (this.stopped) { reject(new Error("Zen Agent bridge has stopped")); return; }
      const finish = (err) => {
        clearTimeout(timer);
        this.pendingSleeps.delete(timer);
        signal?.removeEventListener("abort", cancel);
        if (err) reject(err);
        else resolve();
      };
      const cancel = () => finish(new Error("Zen Agent bridge delay cancelled"));
      const timer = setTimeout(finish, ms);
      this.pendingSleeps.set(timer, cancel);
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  async _withTimeout(promise, ms = 3000, signal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([promise, this._sleep(ms, controller.signal)]);
    } finally {
      signal?.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  async _handleRpc(request, response) {
    if (!request.hasHeader("Host") || !LOOPBACK_HOST.test(request.getHeader("Host")) || request.hasHeader("Origin")) {
      writeJson(response, 403, "Forbidden", { ok: false, error: "RPC requires a loopback Host and no Origin header" });
      return;
    }
    if (!this._checkAuth(request)) {
      writeJson(response, 401, "Unauthorized", { ok: false, error: "Invalid or missing bearer token" });
      return;
    }
    if (request.method !== "POST") {
      writeJson(response, 405, "Method Not Allowed", { ok: false, error: "POST required" });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(readRequestBodyUtf8(request) || "{}");
    } catch (err) {
      const oversized = err instanceof RangeError;
      writeJson(response, oversized ? 413 : 400, oversized ? "Payload Too Large" : "Bad Request", {
        ok: false, error: oversized ? err.message : "Invalid JSON: " + err.message,
      });
      return;
    }
    const method = payload?.method;
    const params = payload?.params ?? {};
    if (!method || typeof method !== "string" || Array.isArray(payload)) {
      writeJson(response, 400, "Bad Request", { ok: false, error: "Missing method" });
      return;
    }
    if (typeof params !== "object" || Array.isArray(params)) {
      writeJson(response, 400, "Bad Request", { ok: false, error: "params must be an object" });
      return;
    }

    try {
      const result = await this._dispatch(method, params);
      writeJson(response, 200, "OK", { ok: true, result });
    } catch (err) {
      writeJson(response, 200, "OK", {
        ok: false,
        error: String(err?.message || err),
        pausedByUser: err?.pausedByUser || false,
      });
    }
  }

  _getMainWindow() {
    const win = Services.wm.getMostRecentWindow("navigator:browser");
    if (!win) throw new Error("No Zen browser window open");
    // Unattended / monitor-off fix: if Windows occluded the newly launched window so
    // MozAfterPaint never fired, trigger Gecko's idempotent _delayedStartup() directly
    // so SessionStore, ZenWorkspaces, and network startup finish cleanly.
    try {
      if (
        win.gBrowserInit &&
        !win.gBrowserInit.delayedStartupFinished &&
        win.gBrowserInit._loadHandled &&
        win.gBrowserInit._boundDelayedStartup
      ) {
        logMsg("Triggering _delayedStartup() on occluded/hidden Zen window");
        win.gBrowserInit._delayedStartup();
      }
    } catch (err) {
      logMsg("_delayedStartup trigger warning: " + err);
    }
    return win;
  }

  _tabBelongsToWindow(tab, win) {
    if (!tab || !win) return false;
    if (tab.ownerDocument && win.document) {
      return tab.ownerDocument === win.document;
    }
    const tabWin = tab.documentGlobal ?? tab.ownerDocument?.defaultView ?? tab.ownerGlobal ?? null;
    return tabWin === win;
  }

  _allTabs(win) {
    for (const [id, ref] of this.tabsById) {
      const tab = ref.deref();
      if (!tab || tab.closing || !tab.isConnected) this.tabsById.delete(id);
    }
    const seen = new Set();
    const out = [];
    const add = (list) => {
      if (!list) return;
      for (const t of list) {
        if (this._tabBelongsToWindow(t, win) && !seen.has(t)) {
          seen.add(t);
          out.push(t);
        }
      }
    };
    add(win.gBrowser?.tabs);
    try {
      add(win.gZenWorkspaces?.allStoredTabs);
    } catch (_) {}
    return out;
  }

  _ensureTabId(tab) {
    if (!tab.__zenAgentTabId) {
      tab.__zenAgentTabId = this.nextTabId++;
    }
    if (this.tabsById.get(tab.__zenAgentTabId)?.deref() !== tab) {
      this.tabsById.set(tab.__zenAgentTabId, new WeakRef(tab));
    }
    return tab.__zenAgentTabId;
  }

  _findTab(win, tabId = null, { allowSelected = false, clientId = null } = {}) {
    const id = tabId != null ? Number(tabId) : this._activeTabForClient(clientId);
    if (Number.isNaN(id)) throw new Error(`Invalid tabId: ${tabId}`);
    if (id != null) {
      const ref = this.tabsById.get(id);
      const cached = ref ? ref.deref() : null;
      if (cached && !cached.closing && cached.isConnected && cached.linkedBrowser) {
        if (!this._tabBelongsToWindow(cached, win)) throw new Error(`Tab belongs to a different browser window: ${id}`);
        return cached;
      }
      this.tabsById.delete(id);
      const hit = this._allTabs(win).find(
        (t) => t.__zenAgentTabId === id && !t.closing && t.isConnected && t.linkedBrowser
      );
      if (hit) {
        this.tabsById.set(id, new WeakRef(hit));
        return hit;
      }
      throw new Error(`Tab not found or closed: ${id}`);
    }
    if (!allowSelected) throw new Error("No agent tab selected; pass tabId or select an agent tab first");
    const fallback = win.gBrowser.selectedTab;
    if (!fallback || !this._tabBelongsToWindow(fallback, win) || fallback.closing || !fallback.isConnected) throw new Error("No tab available");
    this._ensureTabId(fallback);
    return fallback;
  }

  _activeTabForClient(clientId) {
    return clientId === this.lastTabClientId || clientId == null ? this.activeTabId : null;
  }

  _setActiveTabForClient(clientId, tabId) {
    this.lastTabClientId = clientId;
    this.activeTabId = tabId;
  }

  _isZenFolder(el) {
    return Boolean(el && el.tagName && el.tagName.toLowerCase() === "zen-folder");
  }

  _isRealTabGroupEl(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return (tag === "zen-folder" || tag === "tab-group") && !el.hasAttribute?.("split-view-group");
  }

  _realTabGroup(tab) {
    const g = tab?.group;
    return this._isRealTabGroupEl(g) ? g : null;
  }

  _isTabDiscarded(tab) {
    return Boolean(tab?.hasAttribute?.("pending") || !tab?.linkedBrowser?.browsingContext);
  }

  _isTabInWorkspaceDom(win, tab, wsId) {
    if (!wsId) return true;
    const wsEl = win.gZenWorkspaces?.workspaceElement?.(wsId);
    if (!wsEl) return true;
    return wsEl.contains(tab);
  }

  _ensureTabInWorkspaceDom(win, tab, targetWsId) {
    if (!targetWsId || !tab || tab.closing || tab.hasAttribute("zen-essential")) return;
    const zw = win.gZenWorkspaces;
    if (!zw?.workspaceEnabled) return;
    const inDom = this._isTabInWorkspaceDom(win, tab, targetWsId);
    const attrMatches = tab.getAttribute("zen-workspace-id") === targetWsId;
    if (inDom && attrMatches) return;
    try {
      zw.moveTabToWorkspace(tab, targetWsId);
    } catch (err) {
      logMsg("moveTabToWorkspace restore warning: " + err);
    }
    const wsEl = zw.workspaceElement?.(targetWsId);
    if (wsEl && !wsEl.contains(tab)) {
      const container = tab.pinned ? wsEl.pinnedTabsContainer : wsEl.tabsContainer;
      if (container) {
        if (tab.pinned && container.lastChild) {
          container.insertBefore(tab, container.lastChild);
        } else {
          container.appendChild(tab);
        }
      }
    }
    tab.setAttribute("zen-workspace-id", targetWsId);
    flushTabState(win, tab.linkedBrowser);
  }

  _assertEssentialsAllowed(tabs, includeEssentials, opName) {
    const essentials = tabs.filter((t) => t.hasAttribute("zen-essential"));
    if (essentials.length > 0 && !includeEssentials) {
      const ids = essentials.map((t) => this._ensureTabId(t)).join(", ");
      throw new Error(
        `Tab(s) [${ids}] are Zen Essentials and protected during ${opName}; pass includeEssentials: true to demote/move them`
      );
    }
    return essentials;
  }

  _demoteEssentialTab(win, tab, targetWsId) {
    if (!tab.hasAttribute("zen-essential")) return;
    try {
      if (typeof win.gZenPinnedTabManager?.removeEssentials === "function") {
        win.gZenPinnedTabManager.removeEssentials(tab);
      } else {
        win.gBrowser.unpinTab(tab);
      }
    } catch (_) {
      try { win.gBrowser.unpinTab(tab); } catch (_) {}
    }
    if (targetWsId) {
      this._ensureTabInWorkspaceDom(win, tab, targetWsId);
    }
  }

  _expandAffectedTabs(win, tabs) {
    const out = new Set();
    for (const t of tabs || []) {
      if (!t) continue;
      out.add(t);
      const grp = t.group;
      if (grp?.hasAttribute?.("split-view-group") && grp.tabs) {
        for (const st of grp.tabs) {
          if (st) out.add(st);
        }
      }
    }
    return out;
  }

  _tabSummary(win, tab) {
    const id = this._ensureTabId(tab);
    const browser = tab.linkedBrowser;
    const url = browser?.currentURI?.spec || "";
    const title = tab.label || browser?.contentTitle || "";
    const workspaceId = tab.getAttribute("zen-workspace-id") || null;
    const folderEl =
      tab.closest?.("zen-folder") ||
      (this._isZenFolder(tab.group) ? tab.group : null);
    const groupEl = this._realTabGroup(tab);
    return {
      tabId: id,
      url,
      title,
      active: tab === win.gBrowser.selectedTab,
      pinned: Boolean(tab.pinned),
      essential: tab.hasAttribute("zen-essential"),
      discarded: this._isTabDiscarded(tab),
      workspaceId,
      folderId: folderEl?.id || null,
      folderLabel: folderEl ? folderEl.label || folderEl.name || "" : null,
      groupId: groupEl?.id || null,
      groupLabel: groupEl ? groupEl.label || groupEl.name || "" : null,
      userContextId: Number(tab.getAttribute("usercontextid") || 0),
    };
  }

  _resolveWorkspace(win, idOrName) {
    const zw = win.gZenWorkspaces;
    if (!zw || !zw.workspaceEnabled) {
      throw new Error("Zen Workspaces not enabled");
    }
    const raw = String(idOrName || "").trim();
    if (!raw) throw new Error("Missing workspace id or name");
    const norm = this._normalizeWsName(raw);
    const all = zw.getWorkspaces?.() || [];
    const ws =
      all.find((w) => w.uuid === raw) ||
      all.find((w) => w.name === raw) ||
      all.find((w) => this._normalizeWsName(w.name) === norm);
    if (!ws) throw new Error(`Workspace not found: ${raw}`);
    return ws;
  }

  _resolveTabs(win, tabIds) {
    const ids = Array.isArray(tabIds) ? tabIds : tabIds != null ? [tabIds] : [];
    const all = this._allTabs(win).filter((t) => !t.closing && !t.hasAttribute("zen-empty-tab"));
    const byId = new Map();
    for (const t of all) {
      byId.set(this._ensureTabId(t), t);
    }
    const out = [];
    const seen = new Set();
    for (const rawId of ids) {
      if (rawId == null || Number.isNaN(Number(rawId))) throw new Error(`Invalid tabId: ${rawId}`);
      const id = Number(rawId);
      const t = byId.get(id);
      if (!t) throw new Error(`Tab not found: ${rawId}`);
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  }

  _groupWorkspaceId(el) {
    if (!el) return null;
    const direct = el.getAttribute?.("zen-workspace-id");
    if (direct) return direct;
    const anc = el.closest?.("[zen-workspace-id]")?.getAttribute?.("zen-workspace-id");
    if (anc) return anc;
    const firstTab = (el.tabs || []).find((t) => t.getAttribute?.("zen-workspace-id"));
    return firstTab ? firstTab.getAttribute("zen-workspace-id") : null;
  }

  _allGroups(win, { includeTabGroups = false } = {}) {
    const doc = win.document;
    const seen = new Set();
    const out = [];
    const pushEl = (el) => {
      if (!el || seen.has(el) || el.closing || !el.isConnected) return;
      if (el.hasAttribute?.("split-view-group")) return;
      seen.add(el);
      out.push(el);
    };
    for (const el of doc.querySelectorAll("zen-folder")) pushEl(el);
    if (includeTabGroups) {
      for (const el of doc.querySelectorAll("tab-group")) pushEl(el);
    }
    return out;
  }

  _findGroup(win, folderIdOrLabel, { includeTabGroups = true } = {}) {
    const key = String(folderIdOrLabel || "").trim();
    if (!key) throw new Error("Missing folderId");
    const groups = this._allGroups(win, { includeTabGroups });
    const byId = groups.find((g) => g.id === key);
    if (byId) return byId;
    const byLabel = groups.filter((g) => (g.label || g.name || "") === key);
    if (byLabel.length === 1) return byLabel[0];
    if (byLabel.length > 1) {
      throw new Error(`Ambiguous folder label "${key}" (${byLabel.length} matches); pass folderId instead`);
    }
    throw new Error(`Folder/Group not found: ${key}`);
  }

  _groupSummary(win, el) {
    const isFolder = this._isZenFolder(el);
    const allTabs = (el.tabs || []).filter((t) => !t.closing && !t.hasAttribute("zen-empty-tab"));
    const directTabs = allTabs.filter((t) => t.group === el || t.parentElement === el);
    const parentEl = el.parentElement?.closest?.("zen-folder") || (this._isZenFolder(el.group) ? el.group : null);
    return {
      folderId: el.id,
      kind: isFolder ? "zen-folder" : "tab-group",
      label: el.label || el.name || "",
      workspaceId: this._groupWorkspaceId(el),
      parentFolderId: parentEl?.id || null,
      collapsed: Boolean(el.collapsed),
      pinned: isFolder ? true : Boolean(el.pinned),
      color: isFolder ? null : el.color || null,
      isLiveFolder: Boolean(el.hasAttribute?.("is-live-folder") || el.isLiveFolder),
      tabIds: directTabs.map((t) => this._ensureTabId(t)),
      allTabIds: allTabs.map((t) => this._ensureTabId(t)),
    };
  }

  async _selectSafeFallbackTab(win, affectedTabs, { allowCrossWorkspace = false, preferredWsId = null } = {}) {
    const excluded = this._expandAffectedTabs(win, affectedTabs);
    const selected = win.gBrowser.selectedTab;
    if (!selected || !excluded.has(selected)) {
      return { switched: false, safe: true };
    }
    const zw = win.gZenWorkspaces;
    const selectedWsId =
      selected.getAttribute("zen-workspace-id") ||
      zw?.getActiveWorkspace?.()?.uuid ||
      null;
    const allLive = this._allTabs(win).filter(
      (t) => !excluded.has(t) && !t.closing && t.isConnected && t.linkedBrowser
    );
    const sameWsAll = selectedWsId
      ? allLive.filter((t) => t.getAttribute("zen-workspace-id") === selectedWsId)
      : allLive;
    const localOrdered = [
      ...sameWsAll.filter((t) => !t.hasAttribute("zen-empty-tab") && !this._isTabDiscarded(t)),
      ...sameWsAll.filter((t) => !t.hasAttribute("zen-empty-tab") && this._isTabDiscarded(t)),
      ...sameWsAll.filter((t) => t.hasAttribute("zen-empty-tab")),
    ];

    const trySelect = async (candidate, switchWs = false) => {
      if (!candidate) return false;
      this._requireAgentControl();
      const candWsId = candidate.getAttribute("zen-workspace-id");
      if (switchWs && zw?.workspaceEnabled && candWsId && zw.getActiveWorkspace?.()?.uuid !== candWsId) {
        const ws = (zw.getWorkspaces?.() || []).find((w) => w.uuid === candWsId);
        if (ws) {
          try {
            await this._withTimeout(zw.changeWorkspace(ws));
          } catch (_) {}
        }
      }
      this._requireAgentControl();
      try {
        win.gBrowser.selectedTab = candidate;
        await this._sleep(60);
      } catch (_) {}
      return win.gBrowser.selectedTab !== selected && !excluded.has(win.gBrowser.selectedTab);
    };

    for (const cand of localOrdered) {
      if (await trySelect(cand, false)) {
        return { switched: true, safe: true };
      }
    }

    if (allowCrossWorkspace) {
      const otherAll = allLive.filter(
        (t) => !t.hasAttribute("zen-empty-tab") && t.getAttribute("zen-workspace-id") !== selectedWsId
      );
      const preferred = preferredWsId
        ? otherAll.filter((t) => t.getAttribute("zen-workspace-id") === preferredWsId)
        : [];
      for (const cand of [...preferred, ...otherAll]) {
        if (await trySelect(cand, true)) {
          return { switched: true, safe: true };
        }
      }
    }

    throw new Error(
      "Cannot safely move/modify the currently selected tab without switching workspaces (no alternate fallback tab available in its workspace)"
    );
  }

  async _waitForGroupRemoved(win, folder, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!folder || !folder.isConnected) return true;
      await this._sleep(30);
    }
    return Boolean(!folder || !folder.isConnected);
  }

  _requireAgentControl() {
    if (this.stopped) throw new Error("Zen Agent bridge has stopped");
    if (this.ownership === "user") {
      const err = new Error("User currently holds control via Zen Agent pill (click '交还 Agent' to resume)");
      err.pausedByUser = true;
      throw err;
    }
  }

  _syncPills(win, actionText = null, { hide = false, force = false } = {}) {
    if ((hide && this.ownership === "user" && !force) || (this.stopped && !force)) return;
    if (actionText !== null) this.lastAction = actionText;
    const windows = new Set(Services.wm.getEnumerator("navigator:browser"));
    if (win) windows.add(win);
    for (const candidate of windows) {
      if (!candidate.closed && candidate.gBrowser) this._renderPill(candidate, hide);
    }
    clearTimeout(this.pillTimer);
    this.pillTimer = !hide && this.ownership === "agent"
      ? setTimeout(() => this._syncPills(null, null, { hide: true }), 30000)
      : null;
  }

  _updatePill(win, actionText = null, opts = {}) {
    this._syncPills(win, actionText, opts);
  }

  _renderPill(win, hide) {
    try {
      const doc = win.document;
      if (!doc || !doc.documentElement) return;
      let pill = doc.getElementById(PILL_ID);
      if (hide) {
        if (pill) pill.remove();
        return;
      }
      if (!pill) {
        pill = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
        pill.id = PILL_ID;
        pill.style.cssText = [
          "position: fixed",
          "right: 16px",
          "bottom: 16px",
          "z-index: 2147483646",
          "display: flex",
          "align-items: center",
          "gap: 8px",
          "padding: 7px 12px",
          "border-radius: 999px",
          "background: rgba(20, 22, 28, 0.90)",
          "color: #f3f4f6",
          "font: 12px/1.2 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          "box-shadow: 0 8px 24px rgba(0,0,0,0.35)",
          "border: 1px solid rgba(255,255,255,0.14)",
          "backdrop-filter: blur(12px)",
          "pointer-events: auto",
          "user-select: none",
        ].join(";");

        const dot = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
        dot.className = "zab-dot";
        dot.style.cssText = "width:8px;height:8px;border-radius:50%;background:#34d399;display:inline-block;";

        const label = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
        label.className = "zab-label";
        label.style.cssText = "max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";

        const toggleBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
        toggleBtn.className = "zab-toggle";
        toggleBtn.style.cssText = [
          "border: none",
          "border-radius: 999px",
          "padding: 3px 9px",
          "font-size: 11px",
          "cursor: pointer",
          "background: rgba(255,255,255,0.14)",
          "color: #fff",
        ].join(";");
        toggleBtn.addEventListener("click", () => {
          this.ownership = this.ownership === "agent" ? "user" : "agent";
          this.ownershipLockedByUser = this.ownership === "user";
          this._updatePill(win, this.ownership === "user" ? "已人工接管" : "已交还 Agent");
          this._resumeWorkspaceTimers();
        });

        const closeBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
        closeBtn.className = "zab-close";
        closeBtn.textContent = "×";
        closeBtn.title = "隐藏状态胶囊";
        closeBtn.style.cssText = "border:none;background:transparent;color:#9ca3af;cursor:pointer;font-size:14px;padding:0 2px;line-height:1;";
        closeBtn.addEventListener("click", () => {
          if (this.ownership !== "user") pill.remove();
        });

        pill.appendChild(dot);
        pill.appendChild(label);
        pill.appendChild(toggleBtn);
        pill.appendChild(closeBtn);
        doc.documentElement.appendChild(pill);
      }

      const dot = pill.querySelector(".zab-dot");
      const label = pill.querySelector(".zab-label");
      const toggleBtn = pill.querySelector(".zab-toggle");
      pill.querySelector(".zab-close").disabled = this.ownership === "user";
      if (this.ownership === "user") {
        dot.style.background = "#fbbf24";
        label.textContent = "Zen Agent · 人工接管中";
        toggleBtn.textContent = "交还 Agent";
        toggleBtn.style.background = "#2563eb";
      } else {
        dot.style.background = "#34d399";
        label.textContent = `Zen Agent · ${this.lastAction || "运行中"}`;
        toggleBtn.textContent = "接管";
        toggleBtn.style.background = "rgba(255,255,255,0.16)";
      }

    } catch (err) {
      logMsg("Pill UI error: " + err);
    }
  }

  _waitForTabNavigation(win, tab, timeoutMs = 20000, { acceptCurrent = false, previousUrl } = {}) {
    const browser = tab.linkedBrowser;
    const prevUrl = previousUrl ?? browser.currentURI?.spec ?? "";
    let settled = false;
    let sawStart = false;
    let listener = null;
    let timer = null;
    let pollTimer = null;
    const pollController = new AbortController();
    let finish;
    const cancel = () => finish({ cancelled: true });
    const detached = () => tab.closing || !tab.isConnected || win.closed;
    const eligible = (spec) => spec && (sawStart || spec !== prevUrl || acceptCurrent);
    const promise = new Promise((resolve) => {
      finish = (result = {}) => {
        if (settled) return;
        settled = true;
        try { win.gBrowser.removeTabsProgressListener(listener); } catch (_) {}
        clearTimeout(timer);
        clearTimeout(pollTimer);
        pollController.abort();
        this.navigationCancels.delete(cancel);
        resolve({
          url: tab.linkedBrowser?.currentURI?.spec || "",
          title: tab.linkedBrowser?.contentTitle || "",
          timedOut: false,
          ...result,
        });
      };
      listener = {
        onStateChange(aBrowser, webProgress, request, stateFlags) {
          if (aBrowser !== tab.linkedBrowser || !webProgress.isTopLevel) return;
          const { STATE_START, STATE_STOP, STATE_IS_WINDOW, STATE_IS_NETWORK } = Ci.nsIWebProgressListener;
          if (!(stateFlags & (STATE_IS_WINDOW | STATE_IS_NETWORK))) return;
          if (stateFlags & STATE_START) sawStart = true;
          if ((stateFlags & STATE_STOP) && eligible(aBrowser.currentURI?.spec)) schedulePoll(0);
        },
        onLocationChange() {},
        onProgressChange() {},
        onStatusChange() {},
        onSecurityChange() {},
        onContentBlockingEvent() {},
      };

      let polling = false;
      const poll = async () => {
        if (settled) return;
        if (detached()) { finish({ closed: true }); return; }
        const b = tab.linkedBrowser;
        const spec = b?.currentURI?.spec || "";
        if (eligible(spec) && !b?.webProgress?.isLoadingDocument) {
          polling = true;
          try {
            const wg = b?.browsingContext?.currentWindowGlobal;
            if (wg) {
              const info = await this._withTimeout(wg.getActor("ZenAgent").sendQuery("ZenAgent:PageInfo", {}), 500, pollController.signal);
              if (info && (info.readyState === "interactive" || info.readyState === "complete") &&
                  b === tab.linkedBrowser && spec === b.currentURI?.spec && !b.webProgress?.isLoadingDocument) {
                finish(detached() ? { closed: true } : info);
              }
            }
          } catch (_) {} finally { polling = false; }
        }
        schedulePoll(120);
      };
      const schedulePoll = (ms) => {
        if (settled || polling) return;
        clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, ms);
      };
      try {
        win.gBrowser.addTabsProgressListener(listener);
      } catch (err) {
        logMsg("addTabsProgressListener error: " + err);
      }
      this.navigationCancels.add(cancel);
      schedulePoll(120);
      timer = setTimeout(() => finish(detached() ? { closed: true } : { timedOut: true }), timeoutMs);
    });
    return { promise, cancel };
  }

  async _waitForBrowserLoad(win, tab, timeoutMs = 20000, start = null) {
    const waiter = this._waitForTabNavigation(win, tab, timeoutMs, { acceptCurrent: !start });
    try {
      if (start) start();
      return await waiter.promise;
    } finally {
      waiter.cancel();
    }
  }

  async _getActorForTarget(browser, target = null) {
    const bc = browser.browsingContext;
    if (!bc) throw new Error("Tab has no browsingContext");
    if (typeof target === "string") {
      const m = target.match(FRAME_REF);
      if (m) {
        const mapping = this.frameMaps.get(browser)?.get(m[1]);
        const childBc = mapping && BrowsingContext.get(mapping.id);
        const cwg = childBc?.currentWindowGlobal;
        if (!cwg || cwg !== mapping.windowGlobal || childBc.top !== bc) {
          throw new Error(`Stale frame reference: ${target} (run viewportSnapshot/observe again)`);
        }
        return cwg.getActor("ZenAgent");
      }
    }
    const wg = bc.currentWindowGlobal;
    if (!wg) throw new Error("Tab has no active windowGlobal (page may still be loading or is a restricted chrome page)");
    return wg.getActor("ZenAgent");
  }

  async _sendInputQuery(actor, message, params, mayNavigate) {
    this._requireAgentControl();
    try {
      return await actor.sendQuery(message, params);
    } catch (err) {
      if (mayNavigate && String(err?.message || err).includes("destroyed before query")) {
        return { ok: true, navigated: true };
      }
      throw err;
    }
  }

  async _collectCrossOriginSubframes(topBc, scanOptions = {}, maxFrames = 6) {
    const out = [];
    const walk = async (bc) => {
      if (!bc.children?.length || out.length >= maxFrames) return;
      const wg = bc.currentWindowGlobal;
      if (!wg) return;
      let visibleIds;
      try {
        visibleIds = new Set(await this._withTimeout(wg.getActor("ZenAgent").sendQuery("ZenAgent:VisibleSubframes", {
          viewportOnly: scanOptions.viewportOnly,
          bufferPx: scanOptions.bufferPx,
        }), 1000));
      } catch (_) { return; }
      const parentOrigin = wg.documentPrincipal?.originNoSuffix;
      for (const child of bc.children) {
        if (out.length >= maxFrames) break;
        if (!visibleIds.has(child.id)) continue;
        const childOrigin = child.currentWindowGlobal?.documentPrincipal?.originNoSuffix;
        if (childOrigin && childOrigin !== parentOrigin) out.push(child);
        await walk(child);
      }
    };
    await walk(topBc);
    return out;
  }

  _normalizeWsName(name) {
    return String(name || "Agent").replace(WS_ICON_PREFIX, "").trim().toLowerCase() || "agent";
  }

  _queueWorkspace(operation) {
    const result = this.workspaceQueue.then(() => {
      if (this.stopped) throw new Error("Zen Agent bridge has stopped");
      return operation();
    });
    this.workspaceQueue = result.catch(() => {});
    return result;
  }

  _scheduleWorkspaceTimer(wsId, meta) {
    clearTimeout(meta.timer);
    meta.timer = null;
    if (this.stopped || this.ownership === "user") return;
    let deadline = meta.leases.size ? Infinity : Date.now();
    for (const lease of meta.leases.values()) deadline = Math.min(deadline, lease.deadline);
    if (deadline === Infinity) return;
    meta.timer = setTimeout(() => {
      meta.timer = null;
      this._queueWorkspace(async () => {
        if (this.ownership === "user" || this.ephemeralWorkspaces.get(wsId) !== meta) return;
        for (const [clientId, lease] of meta.leases) {
          if (lease.deadline <= Date.now()) meta.leases.delete(clientId);
        }
        if (meta.leases.size) this._scheduleWorkspaceTimer(wsId, meta);
        else {
          const win = this._workspaceWindow(meta);
          if (win) await this._completeWorkspace(win, wsId, { keepWorkspace: meta.keep });
        }
      }).catch((err) => logMsg("Auto-reap error: " + err));
    }, Math.max(0, deadline - Date.now()));
  }

  _workspaceWindow(meta) {
    const owner = meta?.window.deref();
    if (owner && !owner.closed) return owner;
    const win = Services.wm.getMostRecentWindow("navigator:browser");
    return win && !win.closed ? win : null;
  }

  _resumeWorkspaceTimers() {
    for (const [wsId, meta] of this.ephemeralWorkspaces) this._scheduleWorkspaceTimer(wsId, meta);
  }

  _renewClientLease(clientId, wsId) {
    if (!clientId || typeof wsId !== "string" || this.ownership === "user") return;
    const now = Date.now();
    const meta = this.ephemeralWorkspaces.get(wsId);
    const lease = meta?.leases.get(clientId);
    if (!lease || lease.deadline <= now) return;
    lease.deadline = now + lease.ttl;
    this._scheduleWorkspaceTimer(wsId, meta);
  }

  async _releaseWorkspace(wsId, clientId, keepWorkspace) {
    const meta = this.ephemeralWorkspaces.get(wsId);
    if (!meta) return { ok: true, removed: false, removedUuid: null, reason: "no_lease" };
    if (!meta.leases.delete(clientId)) {
      return { ok: true, removed: false, removedUuid: null, reason: "not_lease_holder" };
    }
    meta.keep ||= keepWorkspace;
    if (meta.leases.size > 0) {
      this._scheduleWorkspaceTimer(wsId, meta);
      return { ok: true, removed: false, removedUuid: null, remainingLeases: meta.leases.size };
    }
    const win = this._workspaceWindow(meta);
    if (!win) return { ok: true, removed: false, removedUuid: null, reason: "no_browser_window" };
    return this._completeWorkspace(win, wsId, { keepWorkspace: meta.keep });
  }

  async _completeWorkspace(win, wsId = null, { keepWorkspace = false, force = false } = {}) {
    const targetId = wsId;
    if (!targetId) {
      this._updatePill(win, null, { hide: true });
      return { ok: true, removed: false, removedUuid: null };
    }
    const zw = win?.gZenWorkspaces;
    const allBefore = zw?.workspaceEnabled ? zw.getWorkspaces?.() || [] : [];
    const existsBefore = allBefore.some((w) => w.uuid === targetId);
    const meta = this.ephemeralWorkspaces.get(targetId);

    const clearTracking = () => {
      clearTimeout(meta?.timer);
      this.ephemeralWorkspaces.delete(targetId);
      this.ownedWorkspaces.delete(targetId);
      if (this.agentWorkspaceId === targetId) {
        this.agentWorkspaceId = null;
        this.agentWorkspaceWindow = null;
      }
    };

    if (!zw?.workspaceEnabled || !existsBefore) {
      clearTracking();
      if (this.ephemeralWorkspaces.size === 0) {
        this._updatePill(win, null, { hide: true });
      }
      return {
        ok: Boolean(keepWorkspace),
        removed: false,
        removedUuid: null,
        reason: "workspace_not_found",
      };
    }

    const isOwned = this.ownedWorkspaces.has(targetId);
    const effectiveKeep = Boolean(keepWorkspace) || (!force && !isOwned);

    if (!effectiveKeep && allBefore.length <= 1) {
      if (force) {
        throw new Error("Cannot remove the only remaining workspace");
      }
      clearTracking();
      this._updatePill(win, null, { hide: true });
      return {
        ok: true,
        removed: false,
        removedUuid: null,
        keptReason: "last_workspace",
      };
    }

    clearTimeout(meta?.timer);

    if (effectiveKeep) {
      clearTracking();
      if (this.ephemeralWorkspaces.size === 0) {
        this._updatePill(win, null, { hide: true });
      }
      return {
        ok: true,
        removed: false,
        removedUuid: null,
        keptReason: keepWorkspace ? "requested" : "not_bridge_owned",
      };
    }

    const windows = new Set([win, ...Services.wm.getEnumerator("navigator:browser")]);
    const affected = [...windows].filter((owner) => !owner.closed && owner.gZenWorkspaces?.workspaceEnabled &&
      (owner.gZenWorkspaces.getWorkspaces?.() || []).some((ws) => ws.uuid === targetId));
    for (const owner of affected) {
      this._requireAgentControl();
      const manager = owner.gZenWorkspaces;
      if (manager.getActiveWorkspace?.()?.uuid !== targetId) continue;
      const rest = (manager.getWorkspaces?.() || []).filter((ws) => ws.uuid !== targetId);
      const restore = rest.find((ws) => ws.uuid === meta?.prevByWindow.get(owner)) || rest[0];
      if (!restore) throw new Error(`No fallback workspace in a window using ${targetId}`);
      await this._withTimeout(manager.changeWorkspace(restore));
      this._requireAgentControl();
      const selected = owner.gBrowser.selectedTab;
      if (selected?.getAttribute("zen-workspace-id") === targetId && !selected.hasAttribute("zen-essential")) {
        const replacement = this._allTabs(owner).find((tab) => !tab.closing && tab.isConnected && tab.linkedBrowser &&
          tab.getAttribute("zen-workspace-id") === restore.uuid);
        if (replacement) owner.gBrowser.selectedTab = replacement;
      }
      await this._sleep(180);
    }

    this._requireAgentControl();
    for (const owner of affected) {
      const selected = owner.gBrowser.selectedTab;
      if (!owner.closed && (owner.gZenWorkspaces.getActiveWorkspace?.()?.uuid === targetId ||
          (selected?.getAttribute("zen-workspace-id") === targetId && !selected.hasAttribute("zen-essential")))) {
        throw new Error(`Refusing to remove active workspace ${targetId}: failed to switch away first`);
      }
    }

    // 2. Now targetId is inactive; close each workspace tab individually FIRST so
    //    Zen's removeWorkspace() -> gBrowser.removeTabs() sees 0 tabs and NEVER pops up
    //    a synchronous modal commonDialog.xhtml ("Close N tabs?")!
    let closedTabs = 0;
    for (const owner of affected) {
      if (owner.closed) continue;
      for (const tab of this._allTabs(owner)) {
        if (tab.closing || tab.hasAttribute("zen-essential") ||
            (tab.hasAttribute("zen-empty-tab") && !tab.group) || tab.getAttribute("zen-workspace-id") !== targetId) continue;
        owner.gBrowser.removeTab(tab, { animate: false, skipPermitUnload: true });
        closedTabs++;
      }
    }

    let removeErr = null;
    try {
      await this._withTimeout(zw.removeWorkspace(targetId));
    } catch (err) {
      removeErr = err;
      logMsg("removeWorkspace error: " + err);
    }

    // Verify workspace actually disappeared
    const deadline = Date.now() + 2000;
    let actuallyRemoved = false;
    while (Date.now() < deadline) {
      if (!(zw.getWorkspaces?.() || []).some((w) => w.uuid === targetId)) {
        actuallyRemoved = true;
        break;
      }
      await this._sleep(30);
    }

    if (!actuallyRemoved) {
      throw new Error(
        `Failed to remove workspace ${targetId}${removeErr ? ": " + String(removeErr?.message || removeErr) : " (still present after timeout)"}`
      );
    }

    clearTracking();
    if (this.ephemeralWorkspaces.size === 0) {
      this._updatePill(win, null, { hide: true });
    }
    return { ok: true, removed: true, removedUuid: targetId, closedTabs };
  }

  async _dispatch(method, params) {
    const clientId = typeof params.clientId === "string" && params.clientId.length <= 128 ? params.clientId : null;
    if (method === "workspace.complete") {
      return this._queueWorkspace(async () => {
        this._requireAgentControl();
        return this._releaseWorkspace(params.workspaceId, clientId, Boolean(params.keepWorkspace));
      });
    }
    const win = this._getMainWindow();
    const findTab = (allowSelected = false) => this._findTab(win, params.tabId, { allowSelected, clientId });
    if (method !== "workspace.enter") this._renewClientLease(clientId, params.leaseWorkspaceId);

    switch (method) {
      case "debug.console": {
        const msgs = Services.console.getMessageArray() || [];
        const tail = msgs.slice(-(params.limit || 40)).map((m) => String(m?.message || m).slice(0, 300));
        const wins = [];
        for (const w of Services.wm.getEnumerator(null)) {
          wins.push({
            href: w.location?.href || "",
            type: w.document?.documentElement?.getAttribute("windowtype") || "",
            tabs: w.gBrowser?.tabs?.length ?? null,
          });
        }
        const tab = findTab(true);
        return {
          windows: wins,
          winState: {
            delayedStartupFinished: Boolean(win.gBrowserInit?.delayedStartupFinished),
            visibilityState: win.document?.visibilityState || "",
            windowState: win.windowState,
            outerWidth: win.outerWidth,
            outerHeight: win.outerHeight,
            gZenWorkspacesInit: Boolean(win.gZenWorkspaces?.workspaceEnabled),
          },
          tabDebug: {
            tabId: tab.__zenAgentTabId,
            url: tab.linkedBrowser?.currentURI?.spec || "",
            remoteType: tab.linkedBrowser?.remoteType || null,
            pending: tab.hasAttribute("pending"),
            busy: Boolean(tab.linkedBrowser?.webProgress?.isLoadingDocument),
            hasBc: Boolean(tab.linkedBrowser?.browsingContext),
            hasWg: Boolean(tab.linkedBrowser?.browsingContext?.currentWindowGlobal),
            wsAttr: tab.getAttribute("zen-workspace-id") || null,
          },
          consoleTail: tail,
        };
      }

      case "status": {
        const tab = findTab(true);
        return {
          bridgeVersion: BRIDGE_VERSION,
          appVersion: Services.appinfo.version,
          platformVersion: Services.appinfo.platformVersion,
          port: this.port,
          ownership: this.ownership,
          agentWorkspaceId: this.agentWorkspaceId,
          activeTab: this._tabSummary(win, tab),
        };
      }

      case "ownership.set": {
        if (params.owner !== "user" && params.owner !== "agent") throw new Error("Invalid owner");
        if (params.owner === "agent" && this.ownershipLockedByUser) this._requireAgentControl();
        this.ownership = params.owner;
        this._updatePill(win, this.ownership === "user" ? "人工接管" : "Agent 接管");
        this._resumeWorkspaceTimers();
        return { ownership: this.ownership };
      }

      case "ui.hidePill": {
        this._requireAgentControl();
        this._updatePill(win, null, { hide: true });
        return { ok: true };
      }

      case "workspace.list": {
        const zw = win.gZenWorkspaces;
        if (!zw || !zw.workspaceEnabled) return { supported: false, workspaces: [] };
        const active = zw.getActiveWorkspace?.();
        const list = (zw.getWorkspaces?.() || []).map((w) => ({
          uuid: w.uuid,
          name: w.name,
          icon: w.icon || null,
          containerTabId: w.containerTabId || 0,
          active: active?.uuid === w.uuid,
        }));
        return { supported: true, activeUuid: active?.uuid || null, workspaces: list };
      }

      case "workspace.enter": return this._queueWorkspace(async () => {
        this._requireAgentControl();
        const zw = win.gZenWorkspaces;
        if (!zw || !zw.workspaceEnabled) {
          return { supported: false, workspaceId: null };
        }
        const rawName = String(params.name || "Agent").trim();
        const cleanName = rawName.replace(WS_ICON_PREFIX, "").trim() || "Agent";
        const icon = params.icon ?? "🤖";
        const create = params.create !== false;
        const switchTo = Boolean(params.switchTo);
        const ephemeral = params.ephemeral !== false;
        const idleTtlMs = Number.isFinite(params.idleTtlMs) && params.idleTtlMs > 0
          ? Math.min(2147483647, params.idleTtlMs) : 120000;

        const prevWsId = zw.getActiveWorkspace?.()?.uuid || null;
        const all = zw.getWorkspaces?.() || [];
        const wantNorm = this._normalizeWsName(cleanName);
        let ws = all.find((w) => w.uuid === params.uuid) || all.find((w) => w.name === rawName) ||
          all.find((w) => w.name === cleanName) || all.find((w) => this._normalizeWsName(w.name) === wantNorm);
        if (!clientId && ((!ws && create && ephemeral) || this.ephemeralWorkspaces.has(ws?.uuid))) {
          throw new Error("Temporary workspaces require a runner clientId; reinstall the Zen skill");
        }
        let created = false;
        if (!ws && create) {
          this._requireAgentControl();
          ws = await zw.createAndSaveWorkspace(cleanName, icon, true, params.containerTabId || 0);
          if (!ws) throw new Error(`Could not create workspace: ${cleanName}`);
          created = true;
          this.ownedWorkspaces.add(ws.uuid);
          // Wait briefly for Zen's workspace DOM container & switcher animation to settle
          for (let i = 0; i < 15; i++) {
            if (zw.workspaceElement?.(ws.uuid)) break;
            await this._sleep(40);
          }
          await this._sleep(80);
        }
        if (!ws) throw new Error(`Workspace not found: ${rawName}`);
        const owned = this.ownedWorkspaces.has(ws.uuid);
        this.agentWorkspaceId = ws.uuid;
        this.agentWorkspaceWindow = new WeakRef(win);
        // Only register for auto-reap/ephemeral cleanup when this bridge actually created the workspace
        const existing = this.ephemeralWorkspaces.get(ws.uuid);
        const isEphemeral = Boolean(existing || (ephemeral && created));
        if (isEphemeral) {
          const meta = existing || {
            prevByWindow: new WeakMap(), window: new WeakRef(win), leases: new Map(), timer: null, keep: false,
          };
          if (!meta.prevByWindow.has(win) && prevWsId !== ws.uuid) meta.prevByWindow.set(win, prevWsId);
          meta.keep ||= !ephemeral;
          meta.leases.set(clientId, { ttl: idleTtlMs, deadline: Date.now() + idleTtlMs });
          this.ephemeralWorkspaces.set(ws.uuid, meta);
          this._scheduleWorkspaceTimer(ws.uuid, meta);
        }
        if (switchTo && zw.getActiveWorkspace?.()?.uuid !== ws.uuid) {
          this._requireAgentControl();
          await this._withTimeout(zw.changeWorkspace(ws));
          await this._sleep(80);
        }
        this._updatePill(win, `空间: ${ws.name}`);
        return {
          supported: true,
          created,
          owned,
          ephemeral: isEphemeral,
          prevWorkspaceId: prevWsId,
          workspaceId: ws.uuid,
          name: ws.name,
          icon: ws.icon || null,
          switched: switchTo,
        };
      });

      case "workspace.switch": {
        this._requireAgentControl();
        const zw = win.gZenWorkspaces;
        if (!zw || !zw.workspaceEnabled) return { supported: false };
        const ws = this._resolveWorkspace(win, params.uuid ?? params.name);
        await this._withTimeout(zw.changeWorkspace(ws));
        return { ok: true, workspaceId: ws.uuid, name: ws.name };
      }

      case "workspace.remove": return this._queueWorkspace(async () => {
        this._requireAgentControl();
        const zw = win.gZenWorkspaces;
        if (!zw || !zw.workspaceEnabled) return { supported: false };
        const ws = this._resolveWorkspace(win, params.uuid ?? params.name);
        if (this.ephemeralWorkspaces.get(ws.uuid)?.leases.size) throw new Error("Workspace still has active runner leases; use workspace.complete");
        return await this._completeWorkspace(win, ws.uuid, { keepWorkspace: false, force: true });
      });

      case "tab.list": {
        const filterWs =
          params.workspaceId || params.workspace
            ? this._resolveWorkspace(win, params.workspaceId ?? params.workspace).uuid
            : null;
        const includeEssentials = Boolean(params.includeEssentials);
        const tabs = this._allTabs(win)
          .filter((t) => !t.closing && !t.hasAttribute("zen-empty-tab"))
          .map((t) => this._tabSummary(win, t))
          .filter((s) =>
            !filterWs ? true : s.workspaceId === filterWs || (includeEssentials && s.essential)
          );
        const selectedTab = win.gBrowser.selectedTab;
        const selectedTabId =
          selectedTab && !selectedTab.closing && !selectedTab.hasAttribute("zen-empty-tab")
            ? this._ensureTabId(selectedTab)
            : null;
        const activeId = this._activeTabForClient(clientId);
        const agentTab = this.tabsById.get(activeId)?.deref();
        const agentTabId = this._tabBelongsToWindow(agentTab, win) && !agentTab.closing && agentTab.isConnected ? activeId : null;
        return { tabs, selectedTabId, agentTabId, activeTabId: agentTabId };
      }

      case "tab.open": {
        this._requireAgentControl();
        const url = parseNavigationURL(params.url ?? "about:blank").spec;
        // Default to silent background tab (active: false) so agent never steals user's visible Home workspace
        const active = Boolean(params.active);
        let wsId = Object.hasOwn(params, "workspaceId") ? params.workspaceId
          : this.agentWorkspaceWindow?.deref() === win ? this.agentWorkspaceId : null;
        const zw = win.gZenWorkspaces;
        if (wsId && (!zw?.workspaceEnabled || !(zw.getWorkspaces?.() || []).some((ws) => ws.uuid === wsId))) {
          throw new Error(`Workspace not found in the current browser window: ${wsId}`);
        }
        const workspaceLease = this.ephemeralWorkspaces.get(wsId);
        if (workspaceLease && !(workspaceLease.leases.get(clientId)?.deadline > Date.now())) {
          throw new Error(`Temporary workspace ${wsId} requires an active runner lease; enter the workspace again`);
        }
        this._updatePill(win, `打开 ${url.slice(0, 42)}`);

        // CRITICAL ORDER: if activating a tab in another workspace, switch to that workspace FIRST
        // so addTab() creates & selects the tab inside the already-active workspace.
        if (active && wsId && zw?.workspaceEnabled && zw.getActiveWorkspace?.()?.uuid !== wsId) {
          const wsObj = (zw.getWorkspaces?.() || []).find((w) => w.uuid === wsId);
          if (wsObj) {
            await zw.changeWorkspace(wsObj);
            await this._sleep(100);
          }
        }

        // Only pass zenWorkspaceId when actively switching to that workspace; in Zen's Tabbrowser.sys.mjs,
        // passing zenWorkspaceId sets attribute "change-workspace" which forcibly switches the visible workspace.
        // For true silent background tabs (active: false), omit zenWorkspaceId and move via moveTabToWorkspace().
        const wsIsActive = !wsId || !zw?.workspaceEnabled || zw.getActiveWorkspace?.()?.uuid === wsId;
        const selectNow = active && wsIsActive;

        this._requireAgentControl();
        const tab = win.gBrowser.addTab(url, {
          triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({ userContextId: params.userContextId || 0 }),
          inBackground: !selectNow,
          skipAnimation: !selectNow,
          skipBackgroundNotify: !selectNow,
          userContextId: params.userContextId || 0,
          zenWorkspaceId: selectNow ? (wsId || undefined) : undefined,
          skipRoute: true,
        });
        if (!tab) {
          throw new Error(`Zen addTab returned null for url: ${url}`);
        }
        const tabId = this._ensureTabId(tab);
        this._setActiveTabForClient(clientId, tabId);

        if (wsId && zw?.workspaceEnabled && tab.getAttribute("zen-workspace-id") !== wsId) {
          try {
            zw.moveTabToWorkspace(tab, wsId);
          } catch (err) {
            logMsg("moveTabToWorkspace warning: " + err);
          }
        }
        if (!selectNow && tab.linkedBrowser) {
          try {
            tab.linkedBrowser.docShellIsActive = true;
          } catch (_) {}
        }
        if (selectNow && tab.linkedBrowser && win.gBrowser.selectedTab !== tab) {
          win.gBrowser.selectedTab = tab;
        }

        let loadInfo = null;
        if (params.waitLoad !== false && url && url !== "about:blank") {
          const waiter = this._waitForTabNavigation(win, tab, params.timeoutMs || 20000, { previousUrl: "about:blank" });
          loadInfo = await waiter.promise;
        }
        return {
          ...this._tabSummary(win, tab),
          loadInfo,
        };
      }

      case "tab.select": {
        if (params.activate) this._requireAgentControl();
        const tab = findTab(!params.activate && this.ownership !== "user");
        this._setActiveTabForClient(clientId, this._ensureTabId(tab));
        if (params.activate) {
          const wsId = tab.getAttribute("zen-workspace-id");
          if (wsId && win.gZenWorkspaces?.workspaceEnabled) {
            const ws = (win.gZenWorkspaces.getWorkspaces?.() || []).find((w) => w.uuid === wsId);
            if (ws && win.gZenWorkspaces.getActiveWorkspace?.()?.uuid !== wsId) {
              await win.gZenWorkspaces.changeWorkspace(ws);
              await this._sleep(100);
            }
          }
          if (tab.linkedBrowser && !tab.closing) {
            this._requireAgentControl();
            win.gBrowser.selectedTab = tab;
          }
        }
        return this._tabSummary(win, tab);
      }

      case "tab.close": {
        this._requireAgentControl();
        if (params.tabId == null && (clientId !== this.lastTabClientId || this.activeTabId == null)) {
          throw new Error("tab.close requires a tabId or an active agent tab");
        }
        const tab = findTab();
        this._assertEssentialsAllowed([tab], params.includeEssentials === true, "tab.close");
        const closedId = this._ensureTabId(tab);
        // Never remove the currently selected tab without selecting a live replacement first
        if (tab === win.gBrowser.selectedTab) {
          const wsId = tab.getAttribute("zen-workspace-id");
          const allowCross = Boolean(wsId && this.ephemeralWorkspaces.has(wsId));
          const meta = wsId ? this.ephemeralWorkspaces.get(wsId) : null;
          await this._selectSafeFallbackTab(win, [tab], {
            allowCrossWorkspace: allowCross,
            preferredWsId: meta?.prevByWindow.get(win) || null,
          });
        }
        if (!tab.closing) {
          this._requireAgentControl();
          win.gBrowser.removeTab(tab, { skipPermitUnload: true });
        }
        this.tabsById.delete(closedId);
        return { ok: true, closedTabId: closedId };
      }

      case "tab.moveToWorkspace": {
        this._requireAgentControl();
        const tabs = this._resolveTabs(win, params.tabIds ?? params.tabId);
        const includeEssentials = Boolean(params.includeEssentials);
        this._assertEssentialsAllowed(tabs, includeEssentials, "tab.moveToWorkspace");
        const ws = this._resolveWorkspace(win, params.workspaceId ?? params.workspace ?? params.name);
        const zw = win.gZenWorkspaces;
        const activeWsId = zw.getActiveWorkspace?.()?.uuid;
        const needMove = tabs.filter(
          (t) =>
            t.hasAttribute("zen-essential") ||
            t.getAttribute("zen-workspace-id") !== ws.uuid ||
            !this._isTabInWorkspaceDom(win, t, ws.uuid)
        );
        if (needMove.length > 0 && ws.uuid !== activeWsId) {
          await this._selectSafeFallbackTab(win, needMove, { allowCrossWorkspace: false });
        }
        this._requireAgentControl();
        this._updatePill(win, `移动 ${tabs.length} 个标签到 ${ws.name}`);
        for (const t of tabs) {
          if (t.hasAttribute("zen-essential")) {
            this._demoteEssentialTab(win, t, ws.uuid);
          }
        }
        const movable = tabs.filter((t) => !t.hasAttribute("zen-essential"));
        if (movable.length > 0) {
          if (typeof zw.moveTabsToWorkspace === "function") {
            zw.moveTabsToWorkspace(movable, ws.uuid);
          } else {
            for (const t of movable) {
              zw.moveTabToWorkspace(t, ws.uuid);
            }
          }
          for (const t of movable) {
            this._ensureTabInWorkspaceDom(win, t, ws.uuid);
          }
        }
        return {
          ok: true,
          workspaceId: ws.uuid,
          workspaceName: ws.name,
          tabs: tabs.map((t) => this._tabSummary(win, t)),
        };
      }

      case "tab.pin": {
        this._requireAgentControl();
        const tabs = this._resolveTabs(win, params.tabIds ?? params.tabId);
        const pinned = params.pinned !== false;
        const includeEssentials = Boolean(params.includeEssentials);
        if (!pinned) {
          this._assertEssentialsAllowed(tabs, includeEssentials, "tab.unpin");
        }
        this._updatePill(win, `${pinned ? "置顶" : "取消置顶"} ${tabs.length} 个标签`);
        for (const t of tabs) {
          const origWsId = t.getAttribute("zen-workspace-id");
          if (pinned) {
            if (!t.pinned) {
              win.gBrowser.pinTab(t);
              this._ensureTabInWorkspaceDom(win, t, origWsId);
            }
          } else if (t.hasAttribute("zen-essential")) {
            this._demoteEssentialTab(win, t, origWsId);
          } else if (t.pinned) {
            win.gBrowser.unpinTab(t);
            this._ensureTabInWorkspaceDom(win, t, origWsId);
          }
        }
        return { ok: true, tabs: tabs.map((t) => this._tabSummary(win, t)) };
      }

      case "tab.unload": {
        this._requireAgentControl();
        const tabs = this._resolveTabs(win, params.tabIds ?? params.tabId);
        const alreadyDiscarded = new Set(tabs.filter((t) => this._isTabDiscarded(t)));
        const candidates = tabs.filter((t) => !alreadyDiscarded.has(t));
        if (candidates.length > 0) {
          try {
            await this._selectSafeFallbackTab(win, candidates, { allowCrossWorkspace: false });
          } catch (_) {
            // If the selected tab is the only tab in its workspace, leave it selected and skip it honestly
          }
        }
        const toUnload = candidates.filter((t) => t !== win.gBrowser.selectedTab);
        const skipped = tabs.filter((t) => !toUnload.includes(t));
        this._requireAgentControl();
        this._updatePill(win, `卸载 ${toUnload.length} 个标签`);
        if (toUnload.length > 0) {
          if (typeof win.gBrowser.explicitUnloadTabs === "function") {
            await win.gBrowser.explicitUnloadTabs(toUnload);
          } else {
            for (const t of toUnload) {
              try { win.gBrowser.discardBrowser?.(t, true); } catch (_) {}
            }
          }
        }
        const unloadedTabIds = toUnload
          .filter((t) => this._isTabDiscarded(t))
          .map((t) => this._ensureTabId(t));
        const failedTabIds = toUnload
          .filter((t) => !this._isTabDiscarded(t))
          .map((t) => this._ensureTabId(t));
        const skippedTabIds = skipped.map((t) => this._ensureTabId(t));
        return {
          ok: failedTabIds.length === 0,
          unloadedCount: unloadedTabIds.length,
          unloadedTabIds,
          failedTabIds,
          skippedTabIds,
          tabs: tabs.map((t) => this._tabSummary(win, t)),
        };
      }

      case "folder.list": {
        const filterWs = params.workspaceId
          ? this._resolveWorkspace(win, params.workspaceId).uuid
          : params.workspace
            ? this._resolveWorkspace(win, params.workspace).uuid
            : null;
        const includeTabGroups = params.includeTabGroups !== false;
        const groups = this._allGroups(win, { includeTabGroups })
          .map((g) => this._groupSummary(win, g))
          .filter((s) => (!filterWs ? true : s.workspaceId === filterWs));
        return { folders: groups };
      }

      case "folder.create": {
        this._requireAgentControl();
        const kind = params.kind === "tab-group" ? "tab-group" : "zen-folder";
        const label = String(params.label || "New Folder");
        const tabs = params.tabIds ? this._resolveTabs(win, params.tabIds) : [];
        const includeEssentials = Boolean(params.includeEssentials);
        this._assertEssentialsAllowed(tabs, includeEssentials, "folder.create");
        const zw = win.gZenWorkspaces;

        if (kind === "tab-group") {
          if (tabs.length === 0) {
            throw new Error("tab-group requires at least one tabId");
          }
          const wsId =
            params.workspaceId || params.workspace
              ? this._resolveWorkspace(win, params.workspaceId ?? params.workspace).uuid
              : tabs[0].getAttribute("zen-workspace-id") || zw?.getActiveWorkspace?.()?.uuid || null;
          if (wsId && zw?.workspaceEnabled) {
            const activeWsId = zw.getActiveWorkspace?.()?.uuid;
            if (wsId !== activeWsId) {
              await this._selectSafeFallbackTab(win, tabs, { allowCrossWorkspace: false });
            }
            this._requireAgentControl();
            for (const t of tabs) {
              if (t.hasAttribute("zen-essential")) {
                this._demoteEssentialTab(win, t, wsId);
              } else if (t.pinned) {
                win.gBrowser.unpinTab(t);
              }
              this._ensureTabInWorkspaceDom(win, t, wsId);
            }
          }
          this._updatePill(win, `创建标签组: ${label}`);
          const group = win.gBrowser.addTabGroup(tabs, {
            label,
            color: params.color || null,
            insertBefore: tabs[0],
          });
          if (!group) throw new Error("Failed to create tab-group");
          if (wsId) group.setAttribute("zen-workspace-id", wsId);
          if (params.collapsed !== undefined) group.collapsed = Boolean(params.collapsed);
          return this._groupSummary(win, group);
        }

        if (!win.gZenFolders) {
          throw new Error("gZenFolders is not available in this Zen build");
        }
        const parentFolder = params.parentFolderId
          ? this._findGroup(win, params.parentFolderId, { includeTabGroups: false })
          : null;
        const parentWsId = parentFolder ? this._groupWorkspaceId(parentFolder) : null;
        const requestedWsId =
          params.workspaceId || params.workspace
            ? this._resolveWorkspace(win, params.workspaceId ?? params.workspace).uuid
            : null;
        if (parentFolder && requestedWsId && parentWsId && requestedWsId !== parentWsId) {
          throw new Error(
            `Conflicting workspaceId (${requestedWsId}) for parentFolderId ${parentFolder.id} (belongs to ${parentWsId})`
          );
        }
        const wsId =
          requestedWsId ||
          parentWsId ||
          tabs[0]?.getAttribute("zen-workspace-id") ||
          zw?.getActiveWorkspace?.()?.uuid ||
          null;

        if (parentFolder) {
          if (!this._isZenFolder(parentFolder)) {
            throw new Error("Parent folder must be a zen-folder");
          }
          let depth = 1;
          let p = parentFolder.parentElement?.closest?.("zen-folder") || null;
          while (p) {
            depth++;
            p = p.parentElement?.closest?.("zen-folder") || null;
          }
          const maxDepth =
            typeof win.gZenFolders.MAX_NESTING_LEVEL === "number"
              ? win.gZenFolders.MAX_NESTING_LEVEL
              : 5;
          if (depth >= maxDepth) {
            throw new Error(`Folder nesting depth limit reached (${maxDepth})`);
          }
        }

        if (wsId && zw?.workspaceEnabled && tabs.length > 0) {
          const activeWsId = zw.getActiveWorkspace?.()?.uuid;
          const needMove = tabs.filter(
            (t) =>
              t.hasAttribute("zen-essential") ||
              t.getAttribute("zen-workspace-id") !== wsId ||
              !this._isTabInWorkspaceDom(win, t, wsId)
          );
          if (needMove.length > 0 && wsId !== activeWsId) {
            await this._selectSafeFallbackTab(win, needMove, { allowCrossWorkspace: false });
          }
          this._requireAgentControl();
          for (const t of tabs) {
            if (t.hasAttribute("zen-essential")) {
              this._demoteEssentialTab(win, t, wsId);
            } else {
              this._ensureTabInWorkspaceDom(win, t, wsId);
            }
          }
        }

        this._updatePill(win, `创建文件夹: ${label}`);
        let folder = null;
        if (parentFolder) {
          const container = parentFolder.groupContainer;
          if (!container) throw new Error(`Parent folder ${parentFolder.id} has no group container`);
          let cur = parentFolder;
          while (cur) {
            try { cur.collapsed = false; } catch (_) {}
            cur = this._isZenFolder(cur.group) ? cur.group : cur.parentElement?.closest?.("zen-folder") || null;
          }
          const insertAfter = container.lastElementChild;
          folder = win.gZenFolders.createFolder(tabs, {
            label,
            workspaceId: wsId || undefined,
            insertAfter: insertAfter || undefined,
            collapsed: Boolean(params.collapsed),
            renameFolder: false,
          });
          if (!folder) throw new Error("gZenFolders.createFolder returned null for subfolder");
          if (folder.parentElement !== container) container.appendChild(folder);
          if (!parentFolder.contains(folder) || folder.parentElement !== container) {
            throw new Error(`Folder ${folder.id} did not attach to parent ${parentFolder.id}`);
          }
          if (wsId) {
            folder.setAttribute("zen-workspace-id", wsId);
            for (const t of folder.tabs || []) {
              if (!t.closing) t.setAttribute("zen-workspace-id", wsId);
            }
          }
        } else {
          folder = win.gZenFolders.createFolder(tabs, {
            label,
            workspaceId: wsId || undefined,
            collapsed: Boolean(params.collapsed),
            renameFolder: false,
          });
          if (!folder) throw new Error("gZenFolders.createFolder returned null");
        }
        if (params.collapsed !== undefined) {
          folder.collapsed = Boolean(params.collapsed);
        }
        return this._groupSummary(win, folder);
      }

      case "folder.update": {
        this._requireAgentControl();
        const folder = this._findGroup(win, params.folderId ?? params.id);
        if (params.label !== undefined || params.name !== undefined) {
          const newLabel = String(params.label ?? params.name);
          folder.label = newLabel;
          this._updatePill(win, `重命名文件夹: ${newLabel}`);
        }
        if (params.collapsed !== undefined) {
          folder.collapsed = Boolean(params.collapsed);
        }
        if (params.color !== undefined && !this._isZenFolder(folder)) {
          try { folder.color = params.color; } catch (_) {}
        }
        return this._groupSummary(win, folder);
      }

      case "folder.addTabs": {
        this._requireAgentControl();
        const folder = this._findGroup(win, params.folderId ?? params.id);
        const tabs = this._resolveTabs(win, params.tabIds ?? params.tabId);
        const includeEssentials = Boolean(params.includeEssentials);
        this._assertEssentialsAllowed(tabs, includeEssentials, "folder.addTabs");
        const folderWsId = this._groupWorkspaceId(folder);
        const before = new Set(folder.tabs || []);
        const zw = win.gZenWorkspaces;
        if (folderWsId && zw?.workspaceEnabled && tabs.length > 0) {
          const activeWsId = zw.getActiveWorkspace?.()?.uuid;
          const needMove = tabs.filter(
            (t) =>
              t.hasAttribute("zen-essential") ||
              t.getAttribute("zen-workspace-id") !== folderWsId ||
              !this._isTabInWorkspaceDom(win, t, folderWsId)
          );
          if (needMove.length > 0 && folderWsId !== activeWsId) {
            await this._selectSafeFallbackTab(win, needMove, { allowCrossWorkspace: false });
          }
          this._requireAgentControl();
          for (const t of tabs) {
            if (t.hasAttribute("zen-essential")) {
              this._demoteEssentialTab(win, t, folderWsId);
            } else {
              this._ensureTabInWorkspaceDom(win, t, folderWsId);
            }
          }
        }
        this._updatePill(win, `移入 ${tabs.length} 个标签到 ${folder.label || folder.name || "文件夹"}`);
        if (!this._isZenFolder(folder)) {
          for (const tab of tabs) {
            if (tab.hasAttribute("zen-essential")) this._demoteEssentialTab(win, tab, folderWsId);
            else if (tab.pinned) win.gBrowser.unpinTab(tab);
          }
        }
        folder.addTabs(tabs);
        if (folderWsId) {
          for (const t of tabs) {
            if (!t.closing) {
              t.setAttribute("zen-workspace-id", folderWsId);
              flushTabState(win, t.linkedBrowser);
            }
          }
        }
        const after = new Set(folder.tabs || []);
        return { ...this._groupSummary(win, folder), addedCount: tabs.filter((tab) => !before.has(tab) && after.has(tab)).length };
      }

      case "folder.removeTabs": {
        this._requireAgentControl();
        const tabs = this._resolveTabs(win, params.tabIds ?? params.tabId);
        const unpin = Boolean(params.unpin);
        const includeEssentials = Boolean(params.includeEssentials);
        if (unpin) {
          this._assertEssentialsAllowed(tabs, includeEssentials, "folder.removeTabs(unpin)");
        }
        this._updatePill(win, `移出 ${tabs.length} 个标签`);
        let removedCount = 0;
        for (const t of tabs) {
          const origWsId = t.getAttribute("zen-workspace-id");
          // Only ungroup from real <zen-folder> or <tab-group>, never Zen's synthetic collapsible-pins wrapper
          const originalGroup = this._realTabGroup(t);
          if (originalGroup) {
            win.gBrowser.ungroupTab(t);
            if (this._realTabGroup(t) !== originalGroup) removedCount++;
          }
          if (unpin) {
            if (t.hasAttribute("zen-essential")) {
              this._demoteEssentialTab(win, t, origWsId);
            } else if (t.pinned) {
              win.gBrowser.unpinTab(t);
              this._ensureTabInWorkspaceDom(win, t, origWsId);
            }
          } else {
            this._ensureTabInWorkspaceDom(win, t, origWsId);
          }
        }
        return { ok: true, removedCount, tabs: tabs.map((t) => this._tabSummary(win, t)) };
      }

      case "folder.moveToWorkspace": {
        this._requireAgentControl();
        const folder = this._findGroup(win, params.folderId ?? params.id);
        const ws = this._resolveWorkspace(win, params.workspaceId ?? params.workspace ?? params.name);
        const zw = win.gZenWorkspaces;
        const activeWsId = zw.getActiveWorkspace?.()?.uuid;
        const switchTo = Boolean(params.switchTo);
        const wsEl = zw.workspaceElement?.(ws.uuid);
        if (!wsEl) {
          throw new Error(`Destination workspace DOM element not found: ${ws.name} (${ws.uuid})`);
        }
        const folderTabs = (folder.tabs || []).filter((t) => !t.closing && !t.hasAttribute("zen-empty-tab"));
        if (ws.uuid !== activeWsId && (!switchTo || !this._isZenFolder(folder))) {
          await this._selectSafeFallbackTab(win, folderTabs, {
            allowCrossWorkspace: switchTo, preferredWsId: ws.uuid,
          });
        }
        this._requireAgentControl();
        this._updatePill(win, `移动文件夹到 ${ws.name}`);
        if (this._isZenFolder(folder) && win.gZenFolders?.changeFolderToSpace) {
          const pinnedContainer = wsEl.pinnedTabsContainer;
          if (!pinnedContainer) {
            throw new Error(`Destination workspace pinnedTabsContainer not found: ${ws.name}`);
          }
          if (switchTo) {
            win.gZenFolders.changeFolderToSpace(folder, ws.uuid, { hasDndSwitch: false });
            await this._sleep(100);
          } else if (this._groupWorkspaceId(folder) !== ws.uuid || !wsEl.contains(folder)) {
            pinnedContainer.insertBefore(folder, pinnedContainer.lastChild);
            win.gZenFolders.changeFolderToSpace(folder, ws.uuid, { hasDndSwitch: true });
            folder.setAttribute("zen-workspace-id", ws.uuid);
            for (const sub of folder.querySelectorAll?.("zen-folder") || []) {
              sub.setAttribute("zen-workspace-id", ws.uuid);
            }
            for (const t of folder.tabs || []) {
              if (!t.closing) {
                t.setAttribute("zen-workspace-id", ws.uuid);
                flushTabState(win, t.linkedBrowser);
              }
            }
          }
          if (!wsEl.contains(folder)) {
            throw new Error(`Folder ${folder.id} did not move into workspace ${ws.name} DOM`);
          }
        } else {
          // Regular <tab-group>: move the group node intact as a unit instead of dissolving it
          const tabsContainer = wsEl.tabsContainer;
          if (!tabsContainer) {
            throw new Error(`Destination workspace tabsContainer not found: ${ws.name}`);
          }
          if (this._groupWorkspaceId(folder) !== ws.uuid || !wsEl.contains(folder)) {
            tabsContainer.appendChild(folder);
            folder.setAttribute("zen-workspace-id", ws.uuid);
            for (const t of folder.tabs || []) {
              if (!t.closing) {
                t.setAttribute("zen-workspace-id", ws.uuid);
                flushTabState(win, t.linkedBrowser);
              }
            }
          }
          if (switchTo && zw.getActiveWorkspace?.()?.uuid !== ws.uuid) {
            await this._withTimeout(zw.changeWorkspace(ws));
            await this._sleep(80);
          }
          if (!folder.isConnected || !wsEl.contains(folder)) {
            throw new Error(`Tab group ${folder.id} did not move intact into workspace ${ws.name}`);
          }
        }
        return this._groupSummary(win, folder);
      }

      case "folder.ungroup": {
        this._requireAgentControl();
        const folder = this._findGroup(win, params.folderId ?? params.id);
        const ungroupedId = folder.id;
        const unpin = Boolean(params.unpin);
        // Scope optional unpinning ONLY to direct tabs of this folder (preserve nested subfolders!)
        const directItems = Array.isArray(folder.allItems)
          ? folder.allItems.filter(
              (item) =>
                item?.tagName?.toLowerCase?.() === "tab" &&
                !item.closing &&
                !item.hasAttribute("zen-empty-tab")
            )
          : (folder.tabs || []).filter(
              (t) => !t.closing && !t.hasAttribute("zen-empty-tab") && (t.group === folder || t.parentElement === folder)
            );
        const kept = directItems.map((t) => ({ tab: t, origWsId: t.getAttribute("zen-workspace-id") || this._groupWorkspaceId(folder) }));
        this._updatePill(win, `解散文件夹: ${folder.label || folder.name || ""}`);
        if (this._isZenFolder(folder) && typeof folder.unpackTabs === "function") {
          await folder.unpackTabs();
        } else {
          for (const { tab } of kept) {
            if (this._realTabGroup(tab)) win.gBrowser.ungroupTab(tab);
          }
        }
        const removed = await this._waitForGroupRemoved(win, folder);
        if (unpin) {
          this._requireAgentControl();
          for (const { tab, origWsId } of kept) {
            if (!tab.closing && tab.pinned && !tab.hasAttribute("zen-essential")) {
              win.gBrowser.unpinTab(tab);
              this._ensureTabInWorkspaceDom(win, tab, origWsId);
            }
          }
        }
        return {
          ok: removed,
          removed,
          ungroupedFolderId: ungroupedId,
          tabs: kept.map(({ tab }) => this._tabSummary(win, tab)),
        };
      }

      case "folder.delete": {
        this._requireAgentControl();
        const folder = this._findGroup(win, params.folderId ?? params.id);
        const deletedId = folder.id;
        const folderTabs = (folder.tabs || []).filter((t) => !t.closing);
        await this._selectSafeFallbackTab(win, folderTabs, { allowCrossWorkspace: false });
        this._requireAgentControl();
        this._updatePill(win, `删除文件夹: ${folder.label || folder.name || ""}`);
        if (this._isZenFolder(folder) && typeof folder.delete === "function") {
          await folder.delete();
        } else if (typeof win.gBrowser.removeTabGroup === "function") {
          await win.gBrowser.removeTabGroup(folder);
        } else {
          for (const t of folderTabs) {
            if (!t.closing) win.gBrowser.removeTab(t, { animate: false, skipPermitUnload: true });
          }
        }
        const removed = await this._waitForGroupRemoved(win, folder);
        return { ok: removed, removed, deletedFolderId: deletedId };
      }

      case "folder.unload": {
        this._requireAgentControl();
        const folder = this._findGroup(win, params.folderId ?? params.id);
        const tabs = (folder.tabs || []).filter(
          (t) => !t.closing && !t.hasAttribute("zen-empty-tab")
        );
        const alreadyDiscarded = new Set(tabs.filter((t) => this._isTabDiscarded(t)));
        const candidates = tabs.filter((t) => !alreadyDiscarded.has(t));
        if (candidates.length > 0) {
          try {
            await this._selectSafeFallbackTab(win, candidates, { allowCrossWorkspace: false });
          } catch (_) {
            // Selected tab cannot leave its workspace; leave it selected and skip honestly
          }
        }
        const toUnload = candidates.filter((t) => t !== win.gBrowser.selectedTab);
        const skipped = tabs.filter((t) => !toUnload.includes(t));
        this._requireAgentControl();
        this._updatePill(win, `休眠文件夹: ${folder.label || folder.name || ""}`);
        if (toUnload.length > 0) {
          if (typeof win.gBrowser.explicitUnloadTabs === "function") {
            await win.gBrowser.explicitUnloadTabs(toUnload);
          } else {
            for (const t of toUnload) {
              try { win.gBrowser.discardBrowser?.(t, true); } catch (_) {}
            }
          }
        }
        const unloadedTabIds = toUnload
          .filter((t) => this._isTabDiscarded(t))
          .map((t) => this._ensureTabId(t));
        const failedTabIds = toUnload
          .filter((t) => !this._isTabDiscarded(t))
          .map((t) => this._ensureTabId(t));
        const skippedTabIds = skipped.map((t) => this._ensureTabId(t));
        if (this.ownership === "agent" && (params.collapse === true || (params.collapse !== false && failedTabIds.length === 0))) {
          folder.collapsed = true;
        }
        return {
          ok: failedTabIds.length === 0,
          unloadedCount: unloadedTabIds.length,
          unloadedTabIds,
          failedTabIds,
          skippedTabIds,
          folder: this._groupSummary(win, folder),
        };
      }

      case "page.navigate": {
        this._requireAgentControl();
        const uri = parseNavigationURL(params.url);
        const tab = findTab();
        const url = uri.spec;
        this._updatePill(win, `跳转 ${url.slice(0, 42)}`);
        const waiter = params.waitLoad !== false
          ? this._waitForTabNavigation(win, tab, params.timeoutMs || 20000)
          : null;
        try {
          try { win.gBrowser.updateBrowserRemotenessByURL?.(tab.linkedBrowser, url); } catch (_) {}
          tab.linkedBrowser.loadURI(uri, {
            triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}),
          });
          const loadInfo = waiter ? await waiter.promise : null;
          return { ...this._tabSummary(win, tab), loadInfo };
        } finally {
          waiter?.cancel();
        }
      }

      case "page.back": {
        this._requireAgentControl();
        const tab = findTab();
        const loadInfo = tab.linkedBrowser.canGoBack === false ? null
          : await this._waitForBrowserLoad(win, tab, params.timeoutMs || 15000, () => tab.linkedBrowser.goBack());
        return { ...this._tabSummary(win, tab), loadInfo };
      }

      case "page.forward": {
        this._requireAgentControl();
        const tab = findTab();
        const loadInfo = tab.linkedBrowser.canGoForward === false ? null
          : await this._waitForBrowserLoad(win, tab, params.timeoutMs || 15000, () => tab.linkedBrowser.goForward());
        return { ...this._tabSummary(win, tab), loadInfo };
      }

      case "page.reload": {
        this._requireAgentControl();
        const tab = findTab();
        const loadInfo = await this._waitForBrowserLoad(win, tab, params.timeoutMs || 20000, () => tab.linkedBrowser.reload());
        return { ...this._tabSummary(win, tab), loadInfo };
      }

      case "page.waitForLoad": {
        const tab = findTab(true);
        return await this._waitForBrowserLoad(win, tab, params.timeoutMs || 20000);
      }

      case "page.info": {
        const tab = findTab(true);
        const actor = await this._getActorForTarget(tab.linkedBrowser);
        return await actor.sendQuery("ZenAgent:PageInfo", {});
      }

      case "page.scan": {
        const tab = findTab(true);
        const browser = tab.linkedBrowser;
        if (typeof params.within === "string" && FRAME_REF.test(params.within)) {
          const actor = await this._getActorForTarget(browser, params.within);
          return await actor.sendQuery("ZenAgent:Scan", { ...params, framePrefix: params.within.match(FRAME_REF)[1] });
        }
        this._updatePill(win, "扫描视口快照");
        const topActor = await this._getActorForTarget(browser);
        const mainRes = await topActor.sendQuery("ZenAgent:Scan", { ...params, framePrefix: "" });

        // Cross-origin subframes via Fission browsingContext tree
        const fmap = new Map();
        const { within, ...subframeParams } = params;
        const subframes = params.includeSubframes === false ? [] : await this._collectCrossOriginSubframes(browser.browsingContext, params);
        for (const childBc of subframes) {
          try {
            const cwg = childBc.currentWindowGlobal;
            if (!cwg) continue;
            const prefix = `f${this.nextFrameId++}`;
            const subRes = await cwg.getActor("ZenAgent").sendQuery("ZenAgent:Scan", {
              ...subframeParams,
              framePrefix: prefix,
            });
            if (subRes && (subRes.text || subRes.elements?.length)) {
              fmap.set(prefix, { id: childBc.id, windowGlobal: cwg });
              mainRes.text = (mainRes.text ? mainRes.text + "\n\n" : "") + `[iframe ${prefix} ${subRes.url}]\n${subRes.text}\n[/iframe]`;
              if (Array.isArray(subRes.elements)) {
                mainRes.elements = mainRes.elements.concat(subRes.elements);
              }
            }
          } catch (_) {}
        }
        this.frameMaps.set(browser, fmap);
        return mainRes;
      }

      case "page.readerArticle": {
        const tab = findTab(true);
        this._updatePill(win, "抽取正文");
        const actor = await this._getActorForTarget(tab.linkedBrowser);
        return await actor.sendQuery("ZenAgent:ReaderArticle", params);
      }

      case "page.click": {
        this._requireAgentControl();
        const tab = findTab();
        this._updatePill(win, `点击 ${typeof params.target === "string" ? params.target : "坐标"}`);
        const actor = await this._getActorForTarget(tab.linkedBrowser, params.target);
        return await this._sendInputQuery(actor, "ZenAgent:Click", params, true);
      }

      case "page.hover": {
        this._requireAgentControl();
        const tab = findTab();
        const actor = await this._getActorForTarget(tab.linkedBrowser, params.target);
        return await this._sendInputQuery(actor, "ZenAgent:Hover", params, false);
      }

      case "page.fill": {
        this._requireAgentControl();
        const tab = findTab();
        this._updatePill(win, `输入 ${typeof params.target === "string" ? params.target : ""}`);
        const actor = await this._getActorForTarget(tab.linkedBrowser, params.target);
        return await this._sendInputQuery(actor, "ZenAgent:Fill", params, Boolean(params.submit));
      }

      case "page.press": {
        this._requireAgentControl();
        const tab = findTab();
        const actor = await this._getActorForTarget(tab.linkedBrowser, params.target);
        return await this._sendInputQuery(actor, "ZenAgent:Press", params, true);
      }

      case "page.type": {
        this._requireAgentControl();
        const tab = findTab();
        const actor = await this._getActorForTarget(tab.linkedBrowser, params.target);
        return await this._sendInputQuery(actor, "ZenAgent:Type", params, false);
      }

      case "page.scroll": {
        this._requireAgentControl();
        const tab = findTab();
        const actor = await this._getActorForTarget(tab.linkedBrowser, params.target);
        return await this._sendInputQuery(actor, "ZenAgent:Scroll", params, false);
      }

      case "page.eval": {
        this._requireAgentControl();
        const tab = findTab();
        const actor = await this._getActorForTarget(tab.linkedBrowser);
        return await this._sendInputQuery(actor, "ZenAgent:Eval", params, false);
      }

      case "page.waitFor": {
        if (params.expr != null) this._requireAgentControl();
        const tab = findTab(params.expr == null);
        const actor = await this._getActorForTarget(tab.linkedBrowser);
        return await (params.expr == null ? actor.sendQuery("ZenAgent:WaitFor", params)
          : this._sendInputQuery(actor, "ZenAgent:WaitFor", params, false));
      }

      case "page.screenshot": {
        const tab = findTab(true);
        const bc = tab.linkedBrowser.browsingContext;
        if (!bc || !bc.currentWindowGlobal) throw new Error("No windowGlobal for screenshot");
        const scale = Number.isFinite(params.scale) ? Math.max(0.25, Math.min(3, params.scale)) : 1;
        this._updatePill(win, "截取页面截图");
        let x = 0, y = 0, w = 1280, h = 800;
        try {
          const info = await bc.currentWindowGlobal.getActor("ZenAgent").sendQuery("ZenAgent:PageInfo", {});
          w = Math.max(1, Math.min(4096, Math.round(info.w || 1280)));
          h = params.fullPage
            ? Math.max(1, Math.min(12000, Math.round(info.ph || info.h || 800)))
            : Math.max(1, Math.min(4096, Math.round(info.h || 800)));
          x = params.fullPage ? 0 : Math.max(0, Math.round(info.sx || 0));
          y = params.fullPage ? 0 : Math.max(0, Math.round(info.sy || 0));
        } catch (_) {}
        const canvas = await capture.canvas(win, bc, x, y, w, h, { scale });
        const base64 = capture.toBase64(canvas);
        return { width: canvas.width, height: canvas.height, base64 };
      }

      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }
}

export const ZenAgentServer = new ZenAgentBridgeImpl();
