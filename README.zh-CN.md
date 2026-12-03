# Zen Browser Agent Bridge（路线 B：无损本地特权桥 + 标签文件夹整理）

[English](README.md) | [简体中文](README.zh-CN.md)

面向 **[Zen Browser](https://zen-browser.app/)（Firefox / Gecko 内核）** 的本地 AI 操控与标签整理补丁，当前版本 **1.2.0**：
- **不修改原程序文件**：不改动 `zen.exe`、`Zen.app` 二进制或 `omni.ja`。
- **零 WebDriver 指纹**：不需要 `--remote-debugging-port`、不启用 Remote Agent，`navigator.webdriver` 保持 `false`。
- **原生 Zen 集成**：支持静默后台不抢屏的 `🤖 Agent` 临时工作区（退出自动清理且绝不误删用户原有空间）、原生 `<zen-folder>` 侧栏文件夹与嵌套子文件夹、常规 `<tab-group>`、跨工作区静默搬运、置顶/取消置顶与休眠释放内存（`explicitUnloadTabs`）。
- **省 Token 视口快照 + 原生输入**：默认扫描视口内的 Shadow DOM 与可见 iframe。`@f1_3` 只路由到其来源帧；导航或引用失效后重新扫描。Gecko 合成的键鼠事件是 `isTrusted === true`；`fill` 显式派发的 DOM `input`、`change` 事件是 `false`。
- **人工接管胶囊**：点击「接管」后，新的写操作、脚本执行、表达式等待和前台切页会被拦截，只读操作仍可使用。胶囊不能关闭，也不能通过 RPC 解锁；必须点击「交还 Agent」。
- **开箱即用 Agent Skill**：内置 `skill/`（`SKILL.md`、`runner.mjs`、`helpers.mjs` 及 Phi 兼容适配层），一键安装自动同步至 `.agents`、`.codex`、`.claude`、`.pi`、`.gemini/antigravity` 5 端目录。

---

## 一、核心原理

1. **AutoConfig 特权引导**：向 Zen 安装目录写入 `defaults/pref/zen-agent-prefs.js`、`zen-agent-config.js` 和 `zen-agent/*.sys.mjs`（零覆盖原有文件）。
2. **本地鉴权 JSON-RPC 服务 (`ZenAgentServer.sys.mjs`)**：
   - Gecko 内置 `httpd.sys.mjs` 监听回环地址，默认端口 `19222`，冲突时选择空闲端口。启动时原子写入私有凭据 `~/.zen-agent-bridge/bridge.json`；POSIX 文件权限为 `0600`，Windows 继承目录的 NTFS ACL，请保持目录私有。
   - `/rpc` 只接受回环 `Host` 和有效 Token，拒绝任何 `Origin` 头，请求体上限 16 MiB。`openTab` 和 `navigate` 仅接受 `http:`、`https:` 和 `about:blank`。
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

升级时同时重装浏览器桥接和 Skill，再重启 Zen。安装器发现已有 AutoConfig 配置冲突时会停止；macOS 应用包中新增文件可能影响签名校验与 Gatekeeper。

确认 `/health` 显示 `bridgeVersion: "1.2.0"`，如端口变化，使用 `bridge.json` 记录的端口：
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

- 临时工作区按 Runner 维护租约，正常退出或收到 `SIGINT` / `SIGTERM` 时释放；最后一份租约释放或过期后才清理。默认空闲期限 120 秒；当前 Runner 的 RPC 只续自己的有效租约。`keepWorkspace()` 可保留工作区，已有用户工作区不纳入自动清理。
- `color` 仅用于 `kind: 'tab-group'`。使用 `waitFor({ selector: '#ready', timeoutMs: 5000 })` 或 `waitFor({ expr: 'Boolean(window.ready)', timeoutMs: 5000 })`；表达式等待受接管锁约束。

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

## 自动化检查

在 macOS 或 Linux 运行 `npm run check` 和 `npm test`，完整验证包括 POSIX 信号退出。测试使用 Gecko API 替身和隔离的 Node 子进程，不启动或修改已安装的 Zen。

## 开源协议

[MIT](LICENSE)
