// zen-browser-skill/scripts/lib/helpers.mjs
// Ergonomic client library for Zen Agent Bridge (Route B privileged bridge)

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";

const BRIDGE_FILE = join(homedir(), ".zen-agent-bridge", "bridge.json");
const CLIENT_ID = randomUUID();
const WS_ICON_PREFIX = /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]|\s)+/u;

const state = {
  conn: null,
  tabId: null,
  prevSnapshot: new Map(), // tabId -> { url, body }
  workspaceId: null,
  ephemeralWorkspaceIds: new Set(),
  pendingWorkspaceEntries: new Set(),
  cleanup: null,
  keepWorkspaceOpen: false,
  openedTabIds: new Set(),
  tabWorkspaces: new Map(), // tabId -> workspaceId
};

function clearTabStateForWorkspace(wsId) {
  if (!wsId) return;
  for (const [tid, w] of state.tabWorkspaces.entries()) {
    if (w === wsId) {
      state.tabWorkspaces.delete(tid);
      state.openedTabIds.delete(tid);
      state.prevSnapshot.delete(tid);
      if (state.tabId === tid) state.tabId = null;
    }
  }
}

export function readBridgeInfo() {
  if (!existsSync(BRIDGE_FILE)) {
    throw new Error(
      `Zen Agent Bridge not found (${BRIDGE_FILE}). Make sure Zen Browser is running with the Route B patch installed.`
    );
  }
  const info = JSON.parse(readFileSync(BRIDGE_FILE, "utf8"));
  if (!info?.port || !info?.token) {
    throw new Error(`Invalid bridge.json at ${BRIDGE_FILE}`);
  }
  return info;
}

async function rpc(method, params = {}, timeoutMs = 45000, retried = false) {
  const conn = state.conn || (state.conn = readBridgeInfo());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${conn.host || "127.0.0.1"}:${conn.port}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${conn.token}`,
      },
      body: JSON.stringify({ method, params: { ...params, clientId: CLIENT_ID, leaseWorkspaceId: state.workspaceId } }),
      signal: controller.signal,
    });
    if (res.status === 401) {
      if (!retried) {
        state.conn = null;
        return await rpc(method, params, timeoutMs, true);
      }
      state.conn = null;
      throw new Error("Zen Agent Bridge authentication failed (HTTP 401) after refreshing bridge.json");
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error(`RPC ${method} failed (HTTP ${res.status})${data?.error ? ": " + data.error : ""}`);
    }
    const data = await res.json();
    if (!data.ok) {
      const err = new Error(data.error || `RPC ${method} failed`);
      if (data.pausedByUser) err.pausedByUser = true;
      throw err;
    }
    return data.result;
  } catch (err) {
    if (err?.code === "ECONNREFUSED" || err?.cause?.code === "ECONNREFUSED") {
      state.conn = null;
      if (!retried) return await rpc(method, params, timeoutMs, true);
      throw new Error(
        `Cannot connect to Zen Agent Bridge on port ${conn.port}. Is Zen Browser open?`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function diffLines(prevText, nextText) {
  const prevSet = new Set(prevText.split("\n").filter(Boolean));
  const changed = nextText.split("\n").filter((line) => line && !prevSet.has(line));
  return changed.length ? changed.join("\n") : "(no visible viewport changes)";
}

export async function status() {
  return rpc("status", { tabId: state.tabId });
}

export async function debugConsole(limit = 40) {
  return rpc("debug.console", { tabId: state.tabId, limit });
}

export async function listWorkspaces() {
  return rpc("workspace.list");
}

export async function enterWorkspace(nameOrOpts = "Agent", opts = {}) {
  if (state.cleanup) throw new Error("Runner workspace cleanup has already started");
  const raw =
    typeof nameOrOpts === "string"
      ? { name: nameOrOpts, ...opts }
      : { name: "Agent", ...nameOrOpts };
  const cleanName = String(raw.name || "Agent").replace(WS_ICON_PREFIX, "").trim() || "Agent";
  const autoClose = raw.autoClose !== false;
  const entry = rpc("workspace.enter", {
    ...raw,
    name: cleanName,
    icon: raw.icon ?? "🤖",
    ephemeral: autoClose,
  }).then((res) => {
    if (res?.workspaceId) {
      state.workspaceId = res.workspaceId;
      if (res.ephemeral) state.ephemeralWorkspaceIds.add(res.workspaceId);
    }
    return res;
  });
  state.pendingWorkspaceEntries.add(entry);
  try {
    return await entry;
  } finally {
    state.pendingWorkspaceEntries.delete(entry);
  }
}

export function keepWorkspace() {
  state.keepWorkspaceOpen = true;
}

async function completeSingleWorkspace(targetId, keep, timeoutMs) {
  const res = await rpc("workspace.complete", { workspaceId: targetId, keepWorkspace: keep }, timeoutMs);
  state.ephemeralWorkspaceIds.delete(targetId);
  if (state.workspaceId === targetId) state.workspaceId = null;
  if (res?.removed) clearTabStateForWorkspace(targetId);
  return res;
}

export async function complete({ workspaceId = null, keepWorkspace: keep = false } = {}) {
  if (workspaceId) {
    return await completeSingleWorkspace(workspaceId, keep);
  }
  const targets = Array.from(state.ephemeralWorkspaceIds).reverse();
  if (targets.length === 0) {
    try { await rpc("ui.hidePill"); } catch (_) {}
    return { ok: true, removed: false, removedUuid: null };
  }
  if (targets.length === 1) {
    return await completeSingleWorkspace(targets[0], keep);
  }
  const results = [];
  for (const wsId of targets) {
    results.push(await completeSingleWorkspace(wsId, keep));
  }
  return {
    ok: results.every((r) => r?.ok),
    removed: results.some((r) => r?.removed),
    removedUuids: results.filter((r) => r?.removedUuid).map((r) => r.removedUuid),
    results,
  };
}

export function __autoCleanup() {
  state.cleanup ||= (async () => {
    await Promise.allSettled(state.pendingWorkspaceEntries);
    await Promise.allSettled(Array.from(state.ephemeralWorkspaceIds).reverse().map(
      (wsId) => completeSingleWorkspace(wsId, state.keepWorkspaceOpen, 2000)
    ));
  })();
  return state.cleanup;
}

export async function switchWorkspace(nameOrUuid) {
  const params = /^\{?[0-9a-f-]{20,}\}?$/i.test(String(nameOrUuid))
    ? { uuid: nameOrUuid }
    : { name: nameOrUuid };
  return rpc("workspace.switch", params);
}

export async function removeWorkspace(nameOrUuid) {
  const params = /^\{?[0-9a-f-]{20,}\}?$/i.test(String(nameOrUuid))
    ? { uuid: nameOrUuid }
    : { name: nameOrUuid };
  const res = await rpc("workspace.remove", params);
  if (res?.removed && res.removedUuid) {
    state.ephemeralWorkspaceIds.delete(res.removedUuid);
    if (state.workspaceId === res.removedUuid) state.workspaceId = null;
    clearTabStateForWorkspace(res.removedUuid);
  }
  return res;
}

export async function listTabs(opts = {}) {
  return rpc("tab.list", opts);
}

export async function openTab(url, opts = {}) {
  const res = await rpc("tab.open", { workspaceId: state.workspaceId, url, ...opts });
  if (res?.tabId != null) {
    state.tabId = res.tabId;
    state.openedTabIds.add(res.tabId);
    if (res.workspaceId) state.tabWorkspaces.set(res.tabId, res.workspaceId);
  }
  return res;
}

export async function selectTab(tabId, opts = {}) {
  if (tabId == null) tabId = state.tabId;
  const res = await rpc("tab.select", { tabId, ...opts });
  if (res?.tabId != null) {
    state.tabId = res.tabId;
    if (res.workspaceId) state.tabWorkspaces.set(res.tabId, res.workspaceId);
  }
  return res;
}

export async function closeTab(tabId = null, opts = {}) {
  const rawId = tabId ?? state.tabId;
  if (rawId == null) throw new Error("closeTab requires a tabId or a selected agent tab");
  const res = await rpc("tab.close", { ...opts, tabId: rawId });
  const id = res?.closedTabId ?? Number(rawId);
  if (id != null) {
    state.openedTabIds.delete(id);
    state.tabWorkspaces.delete(id);
    state.prevSnapshot.delete(id);
    state.prevSnapshot.delete("__selected__");
    if (id === state.tabId) state.tabId = null;
  }
  return res;
}

export async function moveTabsToWorkspace(tabIds, workspaceIdOrName, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  const res = await rpc("tab.moveToWorkspace", { tabIds: ids, workspace: workspaceIdOrName, ...opts });
  if (res?.workspaceId) {
    for (const id of ids) state.tabWorkspaces.set(Number(id), res.workspaceId);
  }
  return res;
}

export async function pinTab(tabIds, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds ?? state.tabId];
  if (ids.some((id) => id == null)) throw new Error("pinTab requires a tabId or a selected agent tab");
  return rpc("tab.pin", { tabIds: ids, pinned: true, ...opts });
}

export async function unpinTab(tabIds, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds ?? state.tabId];
  if (ids.some((id) => id == null)) throw new Error("unpinTab requires a tabId or a selected agent tab");
  return rpc("tab.pin", { tabIds: ids, pinned: false, ...opts });
}

export async function unloadTabs(tabIds) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  return rpc("tab.unload", { tabIds: ids });
}

export async function listFolders(opts = {}) {
  return rpc("folder.list", opts);
}

export async function createFolder(label, tabIds = [], opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : tabIds != null ? [tabIds] : [];
  return rpc("folder.create", { label, tabIds: ids, ...opts });
}

export async function updateFolder(folderId, opts = {}) {
  return rpc("folder.update", { folderId, ...opts });
}

export async function addTabsToFolder(folderId, tabIds, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  return rpc("folder.addTabs", { folderId, tabIds: ids, ...opts });
}

export async function removeTabsFromFolder(tabIds, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  return rpc("folder.removeTabs", { tabIds: ids, ...opts });
}

export async function moveFolderToWorkspace(folderId, workspaceIdOrName, opts = {}) {
  return rpc("folder.moveToWorkspace", { folderId, workspace: workspaceIdOrName, ...opts });
}

export async function ungroupFolder(folderId, opts = {}) {
  return rpc("folder.ungroup", { folderId, ...opts });
}

export async function deleteFolder(folderId) {
  const res = await rpc("folder.delete", { folderId });
  if (res?.removed && state.tabId != null) {
    try {
      const st = await rpc("tab.list", {});
      if (!st.tabs.some((t) => t.tabId === state.tabId)) {
        state.tabId = null;
      }
    } catch (_) {}
  }
  if (res?.removed) state.prevSnapshot.clear();
  return res;
}

export async function unloadFolder(folderId, opts = {}) {
  return rpc("folder.unload", { folderId, ...opts });
}

// Phi-compatible TabGroup adapters (accepts Phi { space, title } options and returns Phi shapes
// alongside Zen's folderId/label fields so both Phi-style and Zen-style callers work cleanly).
function toPhiGroup(g) {
  return {
    ...g,
    token: g.folderId,
    title: g.label,
    tabs: (g.tabIds || []).map((tabId) => ({ tabId })),
  };
}

export async function listTabGroups({ space, workspaceId, workspace, includeTabGroups } = {}) {
  const res = await listFolders({
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspace !== undefined || space !== undefined ? { workspace: workspace ?? space } : {}),
    ...(includeTabGroups !== undefined ? { includeTabGroups } : {}),
  });
  return (res?.folders || []).map(toPhiGroup);
}

export async function createTabGroup(
  tabIds,
  { title, label, color, space, workspaceId, workspace, collapsed, kind, includeEssentials } = {}
) {
  const g = await createFolder(label ?? title ?? "New Group", tabIds, {
    ...(color !== undefined ? { color } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspace !== undefined || space !== undefined ? { workspace: workspace ?? space } : {}),
    ...(collapsed !== undefined ? { collapsed } : {}),
    ...(includeEssentials !== undefined ? { includeEssentials } : {}),
    kind: kind || "zen-folder",
  });
  return { ...toPhiGroup(g), settled: true };
}

export async function updateTabGroup(token, { title, label, color, collapsed } = {}) {
  const g = await updateFolder(token, {
    ...(label !== undefined || title !== undefined ? { label: label ?? title } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(collapsed !== undefined ? { collapsed } : {}),
  });
  return toPhiGroup(g);
}

export async function addTabsToGroup(token, tabIds, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  const g = await addTabsToFolder(token, ids, opts);
  return { ...toPhiGroup(g), added: g.addedCount };
}

export async function removeTabsFromGroup(tabIds, opts = {}) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  const res = await removeTabsFromFolder(ids, opts);
  return { ...res, removed: res.removedCount };
}

export async function ungroupTabGroup(token, opts = {}) {
  const res = await ungroupFolder(token, opts);
  return { ...res, token: res.ungroupedFolderId, ungrouped: Boolean(res.removed) };
}

export async function closeTabGroup(token) {
  const res = await deleteFolder(token);
  return { ...res, token: res.deletedFolderId, closed: Boolean(res.removed) };
}

export async function navigate(url, opts = {}) {
  return rpc("page.navigate", { tabId: state.tabId, url, ...opts });
}

export async function back(opts = {}) {
  return rpc("page.back", { tabId: state.tabId, ...opts });
}

export async function forward(opts = {}) {
  return rpc("page.forward", { tabId: state.tabId, ...opts });
}

export async function reload(opts = {}) {
  return rpc("page.reload", { tabId: state.tabId, ...opts });
}

export async function waitForLoad(timeoutMs = 20000) {
  return rpc("page.waitForLoad", { tabId: state.tabId, timeoutMs });
}

export async function pageInfo() {
  return rpc("page.info", { tabId: state.tabId });
}

export async function observe({
  viewportOnly = true,
  bufferPx = 120,
  compact = true,
  showHidden = false,
  withRects = false,
  within = null,
  maxElements = 500,
  includeSubframes = true,
} = {}) {
  return rpc("page.scan", {
    tabId: state.tabId,
    viewportOnly,
    bufferPx,
    compactLoc: compact,
    showHidden,
    withRects,
    within,
    maxElements,
    includeSubframes,
  });
}

export async function viewportSnapshot({
  maxChars = 16000,
  bufferPx = 120,
  within = null,
  showHidden = false,
  fullPage = false,
  diff = false,
  includeSubframes = true,
} = {}) {
  const data = await rpc("page.scan", {
    tabId: state.tabId,
    viewportOnly: !fullPage,
    bufferPx,
    compactLoc: true,
    showHidden,
    within,
    includeSubframes,
  });
  const cleanLines = String(data.text || "")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l, idx, arr) => l && l !== arr[idx - 1]);
  const compactBody = cleanLines.join("\n");

  const key = state.tabId ?? "__selected__";
  const prev = state.prevSnapshot.get(key);
  state.prevSnapshot.set(key, { url: data.url, body: compactBody });

  const info = data.info || null;
  const scrollLine = info
    ? `Viewport: ${info.w}x${info.h} scrollY=${info.sy}/${info.ph} webdriver=${info.webdriver}`
    : "";
  const header = [
    `# ${data.title || "(untitled)"}`,
    `URL: ${data.url || ""}`,
    scrollLine,
  ]
    .filter(Boolean)
    .join("\n");

  const body =
    diff && prev && prev.url === data.url
      ? diffLines(prev.body, compactBody)
      : compactBody;

  let text = `${header}\n---\n${body}`;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + `\n…[truncated at ${maxChars} chars]`;
  }
  return text;
}
export const compactSnapshot = viewportSnapshot;

export async function readerArticle() {
  return rpc("page.readerArticle", { tabId: state.tabId });
}

export async function click(target, opts = {}) {
  return rpc("page.click", { tabId: state.tabId, target, ...opts });
}

export async function hover(target) {
  return rpc("page.hover", { tabId: state.tabId, target });
}

export async function fill(target, value, opts = {}) {
  return rpc("page.fill", { tabId: state.tabId, target, value, ...opts });
}
export const fillInput = fill;

export async function press(key, opts = {}) {
  return rpc("page.press", { tabId: state.tabId, key, ...opts });
}

export async function type(text, opts = {}) {
  return rpc("page.type", { tabId: state.tabId, text, ...opts });
}

export async function scroll(opts = {}) {
  const params = typeof opts === "number" ? { by: opts } : opts;
  return rpc("page.scroll", { tabId: state.tabId, ...params });
}

export async function evalInPage(expr, opts = {}) {
  const res = await rpc("page.eval", { tabId: state.tabId, expr, ...opts });
  return res?.value;
}

export async function waitFor(selectorOrOpts, timeoutMs = 15000) {
  const params =
    typeof selectorOrOpts === "string"
      ? { selector: selectorOrOpts, timeoutMs }
      : { timeoutMs, ...selectorOrOpts };
  return rpc("page.waitFor", { tabId: state.tabId, ...params });
}

export async function screenshot(filePath = null, opts = {}) {
  const res = await rpc("page.screenshot", { tabId: state.tabId, ...opts });
  const buf = Buffer.from(res.base64, "base64");
  if (filePath) {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, buf);
    return { path: filePath, width: res.width, height: res.height, bytes: buf.length };
  }
  return { width: res.width, height: res.height, bytes: buf.length, buffer: buf };
}

export async function setOwnership(owner) {
  return rpc("ownership.set", { owner });
}

export async function hidePill() {
  return rpc("ui.hidePill");
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
