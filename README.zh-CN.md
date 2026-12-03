# Zen Browser Agent Bridge（路线 B：无损本地特权桥 + 标签文件夹整理）

[English](README.md) | [简体中文](README.zh-CN.md)

针对 **[Zen Browser](https://zen-browser.app/)（Firefox / Gecko 内核，实测 `1.24.3b` / Gecko `160.0.1`）** 的无损本地 AI 操控与标签整理补丁：
- **不修改原程序文件**：不改动 `zen.exe`、`Zen.app` 二进制或 `omni.ja`。
- **零 WebDriver 指纹**：不需要 `--remote-debugging-port`、不启用 Remote Agent，`navigator.webdriver` 保持 `false`。
- **原生 Zen 集成**：支持静默后台不抢屏的 `🤖 Agent` 临时工作区（退出自动清理且绝不误删用户原有空间）、原生 `<zen-folder>` 侧栏文件夹与嵌套子文件夹、常规 `<tab-group>`、跨工作区静默搬运、置顶/取消置顶与休眠释放内存（`explicitUnloadTabs`）。
- **省 Token 视口快照 + 真原生输入**：基于 Fission `JSWindowActor`，仅扫描当前视口（支持 Shadow DOM 与跨域 iframe），派发 `event.isTrusted === true` 原生键鼠事件，不抢占物理鼠标。
- **人工接管胶囊**：浏览器右下角悬浮磨砂状态胶囊，随时点击「接管」立即拦截所有写操作，点击「交还 Agent」恢复。
- **开箱即用 Agent Skill**：内置 `skill/`（`SKILL.md`、`runner.mjs`、`helpers.mjs` 及 Phi 兼容适配层），一键安装自动同步至 `.agents`、`.codex`、`.claude`、`.pi`、`.gemini/antigravity` 5 端目录。

---

## 一、核心原理

1. **AutoConfig 特权引导**：向 Zen 安装目录写入 `defaults/pref/zen-agent-prefs.js`、`zen-agent-config.js` 和 `zen-agent/*.sys.mjs`（零覆盖原有文件）。
2. **本地鉴权 JSON-RPC 服务 (`ZenAgentServer.sys.mjs`)**：
   - 使用 Gecko 内置 `httpd.sys.mjs` 仅监听 `127.0.0.1:19222`（冲突自动退回随机空闲端口），每次启动生成 32 字节随机 Bearer Token 写入 `~/.zen-agent-bridge/bridge.json`（权限 `0600`）。
   - 自动通过 `gBrowserInit._delayedStartup()` 处理息屏/遮挡启动时的初始化唤醒。
3. **内容进程 Actor (`ZenAgentParent/Child.sys.mjs`)**：
   - 内置 `viewportSnapshot()` 视口紧凑扫描（含 `display: contents` 与文本 `Range` 视口判定修复）+ `readerArticle()` 正文抽取。
   - 键鼠调用 Gecko 内置 `Event.sys.mjs`，截图调用 `Capture.sys.mjs`。

---

## 二、安装与升级重打

需要 **Node.js >= 18**。

### Windows
```powershell
git clone https://github.com/Bohanfree/zen-browser-agent-bridge.git
cd zen-browser-agent-bridge
node install_win.mjs
# 如安装路径非默认，可指定：
# node install_win.mjs --zen-dir "D:\Program Files\Zen Browser"
```

### macOS
```bash
git clone https://github.com/Bohanfree/zen-browser-agent-bridge.git
cd zen-browser-agent-bridge
node install_mac.mjs
# 如安装路径非默认，可指定：
# node install_mac.mjs --zen-dir "/Applications/Zen.app"
```

安装完成后重启 Zen Browser，确认桥接已就绪：
```bash
curl http://127.0.0.1:19222/health
```

> **关于 Zen 自动更新**：Zen 覆盖更新安装目录时不会影响你的个人配置、书签和登录态，仅会清空安装目录内的补丁文件；重跑一行 `install_mac.mjs` / `install_win.mjs` 并重启 Zen 即可恢复。

---

## 三、快速上手

### 在后台独立 Agent 工作区中浏览网页
**macOS：**
```bash
node "$HOME/.agents/skills/zen-browser/scripts/runner.mjs" <<'EOF'
await enterWorkspace('Agent', { create: true, switchTo: false })
await openTab('https://developer.mozilla.org/zh-CN/docs/Web/JavaScript')
console.log(await viewportSnapshot())
EOF
```

**Windows PowerShell：**
```powershell
@'
await enterWorkspace('Agent', { create: true, switchTo: false })
await openTab('https://developer.mozilla.org/zh-CN/docs/Web/JavaScript')
console.log(await viewportSnapshot())
'@ | node "$env:USERPROFILE\.agents\skills\zen-browser\scripts\runner.mjs"
```

### 原地整理现有标签页与 Zen 文件夹
```bash
node "$HOME/.agents/skills/zen-browser/scripts/runner.mjs" <<'EOF'
const { workspaces } = await listWorkspaces()
const { tabs } = await listTabs()
const { folders } = await listFolders()
console.log({ workspaces: workspaces.length, tabs: tabs.length, folders: folders.length })

// 示例：新建侧栏文件夹、嵌套子文件夹并休眠释放内存
// const parent = await createFolder('调研资料', [tabId1, tabId2], { workspaceId })
// const child = await createFolder('官方文档', [tabId3], { parentFolderId: parent.folderId })
// await unloadFolder(parent.folderId)
EOF
```

---

## 四、一键按清单无损回滚 / 卸载

安装时会在补丁目录与各 Skill 目录写入 `.zen-browser-patch-manifest.json`，卸载时**仅删除补丁自有文件**，保留目录中用户自行添加的其他文件：

```powershell
# Windows
node uninstall_win.mjs
```

```bash
# macOS
node uninstall_mac.mjs
```

---

## 开源协议

[MIT](LICENSE)
