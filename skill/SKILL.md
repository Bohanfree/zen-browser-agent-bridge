---
name: zen-browser
description: Control Zen Browser through the local Route-B bridge, with native workspace isolation, compact viewport snapshots and Gecko mouse/key synthesis.
version: 1.2.0
---

# Zen Browser Automation (`zen-browser-skill`)

Run multi-step browser tasks in a **single Node.js heredoc script** via `scripts/runner.mjs`. Do NOT loop one command per turn.

## Quick Usage

```bash
node <skill-dir>/scripts/runner.mjs <<'EOF'
await enterWorkspace('Agent', { create: true, switchTo: false })
await openTab('https://example.com', { active: false })
console.log(await viewportSnapshot())
EOF
```

- **Silent background isolation (DEFAULT)**: Always call `enterWorkspace('Agent', { create: true, switchTo: false })` + `openTab(url, { active: false })` so the agent works inside its own hidden `🤖 Agent` workspace **without switching away from the user's current workspace**. Only pass `switchTo: true` / `active: true` if you specifically need visual screenshots or user login interaction.
- **Auto-cleanup**: A runner releases its temporary-workspace lease on normal exit, `SIGINT` or `SIGTERM`. The bridge only cleans up its own temporary workspace after the last lease is released or expires. The default idle TTL is 120 seconds, renewed only by the corresponding runner. Cleanup pauses during user takeover.
- Pass `enterWorkspace('Agent', { autoClose: false })` or call `keepWorkspace()` to preserve the workspace. Install this skill and bridge 1.2.0 together, then restart Zen. On Windows, `bridge.json` inherits the directory's NTFS ACL; on POSIX its mode is `0600`.

## Available Helpers (preloaded globally in `runner.mjs`)

- **Workspaces**: `listWorkspaces()`, `enterWorkspace(name, { create, switchTo, icon, autoClose })` (only bridge-created workspaces auto-close; pre-existing user workspaces are never auto-deleted), `switchWorkspace(nameOrUuid)`, `complete({ workspaceId, keepWorkspace })`, `keepWorkspace()`, `removeWorkspace(nameOrUuid)`
- **Tabs**: `openTab(url, { workspaceId, active, waitLoad })`, `listTabs({ workspaceId, includeEssentials })` (returns `{ tabs, selectedTabId, agentTabId }`; `workspaceId` filters by ownership by default — pass `includeEssentials: true` to include globally visible Essentials; each tab includes `folderId`, `folderLabel`, `groupId`, `pinned`, `essential`, `discarded`, `workspaceId`), `selectTab(tabId, { activate })`, `closeTab(tabId)`, `moveTabsToWorkspace(tabIds, workspaceIdOrName, { includeEssentials })`, `pinTab(tabIds)`, `unpinTab(tabIds, { includeEssentials })`, `unloadTabs(tabIds)` (returns observed `unloadedCount`, `unloadedTabIds`, `failedTabIds`, `skippedTabIds`)
- **Tab Folders & Groups (Organizing User Tabs)**:
  - `listFolders({ workspaceId, includeTabGroups })` — lists Zen sidebar `<zen-folder>` folders (and `<tab-group>` groups) with `folderId`, `label`, `workspaceId`, `parentFolderId`, `collapsed`, `tabIds`, `allTabIds`
  - `createFolder(label, tabIds, { workspaceId, workspace, parentFolderId, collapsed, kind, color, includeEssentials })` — creates a Zen folder (`gZenFolders.createFolder`, pinning tabs & supporting nested `parentFolderId`) or regular `kind: 'tab-group'`. Zen Essentials are protected by default unless `includeEssentials: true`.
  - `updateFolder(folderId, { label, collapsed, color })`, `addTabsToFolder(folderId, tabIds, { includeEssentials })`, `removeTabsFromFolder(tabIds, { unpin, includeEssentials })`, `moveFolderToWorkspace(folderId, workspaceIdOrName, { switchTo })` (silent background move by default)
  - `color` applies only to regular `kind: 'tab-group'`, including in the Phi adapters.
  - `ungroupFolder(folderId, { unpin })` (dissolve folder, keep tabs; `unpin` applies only to direct tabs, preserving nested subfolders), `deleteFolder(folderId)` (close folder & its tabs), `unloadFolder(folderId, { collapse })` (discard/unload tabs & collapse to save RAM, reporting observed `unloadedCount` / `failedTabIds`)
  - **Phi-compatible adapters**: `listTabGroups({ space })` (returns array with `token`/`title`), `createTabGroup(tabIds, { title, color, space })` (returns `{ token, settled, ... }`), `updateTabGroup`, `addTabsToGroup`, `removeTabsFromGroup`, `ungroupTabGroup`, `closeTabGroup`
  - **Tip**: When organizing the user's existing tabs, do **NOT** call `enterWorkspace('Agent')` — read `listWorkspaces()`, `listTabs()`, and `listFolders()` directly and organize in-place across the user's real workspaces.
- **Navigation**: `navigate(url)`, `back()`, `forward()`, `reload()`, `waitForLoad(timeoutMs)`. `openTab` and `navigate` accept only `http:`, `https:` and `about:blank`. Select an explicit agent tab before mutating pages; stale or foreign-window IDs require an explicit reselection.
- **Reading (Token-Saver)**:
  - `viewportSnapshot({ maxChars = 16000, bufferPx = 120, fullPage = false, diff = false })` — default compact viewport snapshot with `@ref` tags
  - `observe({ viewportOnly = true, compact = true })` — structured elements + headings
  - `readerArticle()` — clean main-body article extractor
  - `pageInfo()` — URL, title, viewport dimensions, scroll position, `webdriver` status
- **Interaction**: Synthesized Gecko mouse/key events are trusted. DOM `input`/`change` events dispatched explicitly by `fill` are untrusted.
  - `click('@12' | 'css selector' | { x, y })`
  - `hover(target)`
  - `fill('@12', 'text', { clear = true, submit = false })` (alias `fillInput`)
  - `press('Enter' | 'Escape' | 'Tab' | ..., { target })`
  - `type('text', { target })`; use a current `@fN_M` ref as `target` to address a cross-origin frame.
  - `scroll({ by: 800 } | { to: 'top' | 'bottom' | 1200 })`
- **Utilities**: `evalInPage(expr, { timeoutMs })`, `waitFor(selector, timeoutMs)`, `waitFor({ selector: '#ready', timeoutMs: 5000 })`, `waitFor({ expr: 'Boolean(window.ready)', timeoutMs: 5000 })`, `screenshot(path, { scale })`, `status()`, `setOwnership('user' | 'agent')`, `hidePill()`, `sleep(ms)`

## Safety & CAPTCHA Boundary

- If a page shows a CAPTCHA / Cloudflare Turnstile / login prompt, **stop and hand control back to the user** (or call `setOwnership('user')` and tell the user to click `交还 Agent` in Zen's bottom-right pill when done). Never attempt to solve or bypass CAPTCHAs.
- While the user holds control, mutation, eval, expression waits and foreground tab activation are blocked. If the user clicked `接管`, only clicking `交还 Agent` unlocks it; the pill stays available until then.
