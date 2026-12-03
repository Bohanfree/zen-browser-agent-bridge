# Zen Browser Agent Bridge

[English](README.md) | [简体中文](README.zh-CN.md)

A **local privileged AI automation & tab-organization bridge** for **[Zen Browser](https://zen-browser.app/)** (Firefox / Gecko). This release is **1.2.0**.

- **Zero binary patching**: Never modifies `zen.exe`, `Zen.app` binaries, or `omni.ja`.
- **Zero WebDriver fingerprint**: No `--remote-debugging-port`, no Marionette/Remote Agent, `navigator.webdriver === false`.
- **Native Zen integration**: Ephemeral background `🤖 Agent` Workspaces (never steals your active workspace), native `<zen-folder>` & `<tab-group>` organization, cross-workspace tab/folder moves, pinning, and memory unloading.
- **Token-saving viewport snapshots**: Fission-native `JSWindowActor` scans the viewport by default, including Shadow DOM and visible cross-origin iframes. Frame refs like `@f1_3` address the frame that supplied them; rescan after navigation or a stale-ref error.
- **Human-in-the-loop takeover pill**: Click **Take Over (`接管`)** to block new mutations, eval, expression waits and foreground tab switches. Read-only RPCs remain available. Only **Hand back (`交还 Agent`)** in the UI releases a UI-initiated lock; the pill cannot be dismissed while paused.
- **Ready-to-use Agent Skill**: Ships with `skill/` (`SKILL.md`, single-script heredoc `runner.mjs`, ergonomic `helpers.mjs`, plus Phi-compatible `TabGroup` adapters) and installs cleanly into `.agents`, `.codex`, `.claude`, `.pi`, and `.gemini/antigravity` skill directories.

---

## Architecture

1. **Mozilla AutoConfig Bootstrap (`bridge/defaults/pref/zen-agent-prefs.js` + `bridge/zen-agent-config.js`)**
   - Maps `resource://zen-agent/` and registers a Fission-native `JSWindowActor` (`ZenAgentParent` / `ZenAgentChild`) at `final-ui-startup`.
2. **Local Authenticated JSON-RPC Server (`bridge/zen-agent/ZenAgentServer.sys.mjs`)**
   - Uses Gecko's built-in `httpd.sys.mjs` on `127.0.0.1:19222` (falls back to an ephemeral port if occupied).
   - Generates a fresh 32-byte random Bearer token on each launch and publishes `~/.zen-agent-bridge/bridge.json` atomically. File mode is `0600` on POSIX; Windows inherits the directory's NTFS ACL. Keep the profile directory private.
   - Handles headless/monitor-off startup cleanly via idempotent `gBrowserInit._delayedStartup()`.
3. **Content Process Actor (`bridge/zen-agent/ZenAgentChild.sys.mjs`)**
   - Runs directly inside each content process for Shadow DOM, same-origin iframes, and cross-origin OOPIFs.
   - Provides `viewportSnapshot()`, `observe()`, `readerArticle()` and compositor screenshots. Native mouse and key synthesis produces trusted Gecko events without moving the physical pointer. `fill` can also dispatch DOM `input`/`change` events, which are untrusted.
4. **Agent Skill (`skill/`)**
   - The heredoc runner releases its workspace lease on exit, including `SIGINT` and `SIGTERM`. Shared temporary workspaces stay open until the last lease is released or expires. Matching runner RPCs renew only that runner's unexpired leases. The default idle TTL is 120 seconds; `keepWorkspace()` preserves the workspace when the lease is released.

---

## Installation

Requires **Node.js >= 18** and **Zen Browser** installed.

### Windows
```powershell
git clone https://github.com/Bohanfree/zen-browser-agent-bridge.git
cd zen-browser-agent-bridge
node install_win.mjs
# Optional custom install path:
# node install_win.mjs --zen-dir "D:\Program Files\Zen Browser"
```

### macOS
```bash
git clone https://github.com/Bohanfree/zen-browser-agent-bridge.git
cd zen-browser-agent-bridge
node install_mac.mjs
# Optional custom app path:
# node install_mac.mjs --zen-dir "/Applications/Zen.app"
```

Upgrade the browser bridge and skill together, then restart Zen. The installers stop on conflicting AutoConfig prefs. On macOS, added app-bundle resources can affect signature verification and Gatekeeper.

Verify the bridge is live and reports `bridgeVersion: "1.2.0"` (use the current port from `bridge.json` if it differs):
```bash
curl http://127.0.0.1:19222/health
```

> **Note on Zen Browser updates**: When Zen replaces its application bundle/directory during an update, your profile, bookmarks, cookies, and workspaces remain untouched, while the bridge files in the app directory may be cleared. Re-run `node install_mac.mjs` or `node install_win.mjs` and restart Zen to restore it.

---

## Quick Usage

### Browse in an isolated background Agent Workspace
**macOS / Linux / Git Bash:**
```bash
node "$HOME/.agents/skills/zen-browser/scripts/runner.mjs" <<'EOF'
await enterWorkspace('Agent', { create: true, switchTo: false })
await openTab('https://developer.mozilla.org/en-US/docs/Web/JavaScript')
console.log(await viewportSnapshot())
EOF
```

**Windows PowerShell:**
```powershell
@'
await enterWorkspace('Agent', { create: true, switchTo: false })
await openTab('https://developer.mozilla.org/en-US/docs/Web/JavaScript')
console.log(await viewportSnapshot())
'@ | node "$env:USERPROFILE\.agents\skills\zen-browser\scripts\runner.mjs"
```

### Organize existing tabs & Zen Folders in-place
```bash
node "$HOME/.agents/skills/zen-browser/scripts/runner.mjs" <<'EOF'
const { workspaces } = await listWorkspaces()
const { tabs } = await listTabs()
const { folders } = await listFolders()
console.log({ workspaces: workspaces.length, tabs: tabs.length, folders: folders.length })

// Example: create a Zen sidebar folder, nest a subfolder, or unload to save RAM
// const parent = await createFolder('Research', [tabId1, tabId2], { workspaceId })
// const child = await createFolder('Docs', [tabId3], { parentFolderId: parent.folderId })
// await unloadFolder(parent.folderId)
EOF
```

---

## Available Helper APIs

- **Workspaces**: `listWorkspaces()`, `enterWorkspace(name, { create, switchTo, icon, autoClose })`, `switchWorkspace(nameOrUuid)`, `complete({ workspaceId, keepWorkspace })`, `keepWorkspace()`, `removeWorkspace(nameOrUuid)`
- **Tabs**: `openTab(url, { workspaceId, active, waitLoad })`, `listTabs({ workspaceId, includeEssentials })`, `selectTab(tabId, { activate })`, `closeTab(tabId)`, `moveTabsToWorkspace(tabIds, workspace, { includeEssentials })`, `pinTab(tabIds)`, `unpinTab(tabIds, { includeEssentials })`, `unloadTabs(tabIds)`
- **Zen Folders & Tab Groups**: `listFolders({ workspaceId, includeTabGroups })`, `createFolder(label, tabIds, { workspaceId, parentFolderId, collapsed, kind, color, includeEssentials })`, `updateFolder(folderId, { label, collapsed, color })`, `addTabsToFolder(folderId, tabIds, { includeEssentials })`, `removeTabsFromFolder(tabIds, { unpin, includeEssentials })`, `moveFolderToWorkspace(folderId, workspace, { switchTo })`, `ungroupFolder(folderId, { unpin })`, `deleteFolder(folderId)`, `unloadFolder(folderId, { collapse })`
- **Phi-compatible Adapters**: `listTabGroups({ space })`, `createTabGroup(tabIds, { title, color, space })`, `updateTabGroup`, `addTabsToGroup`, `removeTabsFromGroup`, `ungroupTabGroup`, `closeTabGroup`
- **Reading & Interaction**: `viewportSnapshot()`, `observe()`, `readerArticle()`, `pageInfo()`, `click()`, `hover()`, `fill()`, `press()`, `type()`, `scroll()`, `navigate()`, `back()`, `forward()`, `reload()`, `waitFor()`, `evalInPage()`, `screenshot()`, `setOwnership('user' | 'agent')`, `hidePill()`

- `color` applies only to `kind: 'tab-group'`. `press('Enter', { target: '@f1_3' })` and `type('text', { target: '@f1_3' })` route to the referenced frame.
- Use `waitFor({ selector: '#ready', timeoutMs: 5000 })` or `waitFor({ expr: 'Boolean(window.ready)', timeoutMs: 5000 })`. Eval's `timeoutMs` bounds asynchronous results; it does not interrupt synchronous page JS.

---

## Security & Safety Boundaries

- `/rpc` requires a loopback `Host` and valid token, rejects `Origin`, and limits JSON request bodies to 16 MiB. `openTab` and `navigate` accept only `http:`, `https:` or `about:blank`.
- **Pre-existing user workspaces** are never auto-deleted by ephemeral cleanup (only workspaces created by the bridge are eligible).
- **Zen Essentials** are protected by default during tab/folder moves and unpinning unless the caller explicitly opts in with `{ includeEssentials: true }`.
- **CAPTCHA / Login boundary**: When a page presents a CAPTCHA or login gate, hand control to the user (`setOwnership('user')`) via the takeover pill; never attempt to solve or bypass anti-bot gates.

---

## Lossless Rollback / Uninstall

Each installation records a `.zen-browser-patch-manifest.json` file. Uninstalling removes **only** patch-owned files and preserves any user-added files:

```powershell
# Windows
node uninstall_win.mjs
```

```bash
# macOS
node uninstall_mac.mjs
```

---

## Checks

Run `npm run check` and `npm test` on macOS or Linux for the full suite, including POSIX signal delivery. The tests use Gecko API doubles and isolated Node subprocesses; the installed Zen application is not used.

## License

[MIT](LICENSE)
