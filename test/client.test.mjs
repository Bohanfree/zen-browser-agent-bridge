import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../skill/scripts/runner.mjs", import.meta.url));
const helpersURL = new URL("../skill/scripts/lib/helpers.mjs", import.meta.url);

async function fakeBridge(t, onRpc) {
  const home = await mkdtemp(join(tmpdir(), "zen-runner-test-"));
  const dir = join(home, ".zen-agent-bridge");
  await mkdir(dir);
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      requests.push(payload);
      const result = await onRpc(payload, res, req);
      if (result !== undefined) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, result }));
      }
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bridgeFile = join(dir, "bridge.json");
  await writeFile(bridgeFile, JSON.stringify({ port: server.address().port, token: "runner-test-token" }));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  return { home, requests, bridgeFile };
}

function startRunner(t, home, script) {
  const child = spawn(process.execPath, [runner], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const output = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  const ready = new Promise((resolve, reject) => {
    child.stdout.on("data", () => { if (stdout.includes("RUNNER_READY")) resolve(); });
    output.then((result) => { if (!result.stdout.includes("RUNNER_READY")) reject(new Error(`Runner exited early: ${result.stderr}`)); });
  });
  ready.catch(() => {});
  child.stdin.end(script);
  return { child, output, ready };
}

test("two runner processes share work safely through normal exit and SIGTERM", { timeout: 12000 }, async (t) => {
  const live = new Set();
  let removals = 0;
  const { home, requests } = await fakeBridge(t, ({ method, params }) => {
    if (method === "workspace.enter") {
      live.add(params.clientId);
      return { workspaceId: "temp", ephemeral: true };
    }
    if (method === "workspace.complete") {
      assert.ok(live.delete(params.clientId));
      if (!live.size) removals++;
      return { ok: true, removed: !live.size };
    }
    throw new Error(`Unexpected method ${method}`);
  });
  const long = startRunner(t, home, "await enterWorkspace('👩‍💻 2026'); console.log('RUNNER_READY'); await sleep(20000)");
  await long.ready;
  const short = startRunner(t, home, "await enterWorkspace('2026'); console.log('RUNNER_READY')");
  assert.equal((await short.output).code, 0);
  assert.equal(live.size, 1);
  assert.equal(removals, 0);
  long.child.kill("SIGTERM");
  const exit = await long.output;
  assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 143, signal: null });
  assert.equal(removals, 1);
  const enters = requests.filter(({ method }) => method === "workspace.enter");
  const releases = requests.filter(({ method }) => method === "workspace.complete");
  assert.deepEqual(enters.map(({ params }) => params.name), ["2026", "2026"]);
  assert.notEqual(enters[0].params.clientId, enters[1].params.clientId);
  assert.deepEqual(releases.map(({ params }) => [params.workspaceId, params.clientId]), [
    ["temp", enters[1].params.clientId], ["temp", enters[0].params.clientId],
  ]);
});

test("SIGINT exits with bounded cleanup when RPC never answers", { timeout: 12000 }, async (t) => {
  const { home, requests } = await fakeBridge(t, ({ method }) =>
    method === "workspace.enter" ? { workspaceId: "temp", ephemeral: true } : undefined);
  const run = startRunner(t, home, "await enterWorkspace('1 Work'); console.log('RUNNER_READY'); await sleep(20000)");
  await run.ready;
  const started = Date.now();
  run.child.kill("SIGINT");
  assert.equal((await run.output).code, 130);
  assert.ok(Date.now() - started < 4500);
  assert.equal(requests.filter(({ method }) => method === "workspace.complete").length, 1);
  assert.equal(requests[0].params.name, "1 Work");
});

test("signal waits for in-flight workspace enter before releasing lease", { timeout: 12000 }, async (t) => {
  const { home, requests } = await fakeBridge(t, async ({ method }) => {
    if (method === "workspace.enter") {
      await new Promise((resolve) => setTimeout(resolve, 350));
      return { workspaceId: "temp", ephemeral: true };
    }
    return { ok: true, removed: true };
  });
  const run = startRunner(t, home, "const entry = enterWorkspace('Agent'); await sleep(50); console.log('RUNNER_READY'); await entry; await sleep(20000)");
  await run.ready;
  run.child.kill("SIGTERM");
  assert.equal((await run.output).code, 143);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, "workspace.complete");
  assert.equal(requests[1].params.clientId, requests[0].params.clientId);
});

test("helpers guard IDs, pass targets, preserve workspace and clear snapshot diffs", { timeout: 12000 }, async (t) => {
  let scans = 0;
  const { home, requests } = await fakeBridge(t, ({ method, params }) => {
    switch (method) {
      case "workspace.enter": return { workspaceId: "temp", ephemeral: true };
      case "workspace.complete": return { ok: true, removed: false };
      case "tab.open": return { tabId: 4, workspaceId: params.workspaceId };
      case "tab.close": return { closedTabId: 4 };
      case "tab.list": return { tabs: [{ tabId: 4 }] };
      case "folder.delete": return { removed: true };
      case "page.scan": return { url: "https://example.test/", text: `line ${++scans}\nretained text` };
      case "folder.addTabs": return { folderId: "folder", tabIds: [4], addedCount: 1 };
      case "folder.removeTabs": return { ok: true, removedCount: 0 };
      default: return { ok: true };
    }
  });
  const run = startRunner(t, home, `
    const assert = (await import('node:assert/strict')).default;
    await assert.rejects(pinTab(), /requires a tabId/);
    await assert.rejects(unpinTab([null]), /requires a tabId/);
    await assert.rejects(closeTab(), /requires a tabId/);
    await enterWorkspace('Agent');
    await openTab('https://example.test');
    await viewportSnapshot();
    await closeTab('4');
    await openTab('https://example.test');
    assert.match(await viewportSnapshot({ diff: true }), /retained text/);
    await deleteFolder('folder');
    assert.match(await viewportSnapshot({ diff: true }), /retained text/);
    assert.equal((await addTabsToGroup('folder', [4, 4])).added, 1);
    assert.equal((await removeTabsFromGroup([4, 4])).removed, 0);
    await type('test', { target: '@f2_3' });
    await waitFor({ selector: '#ready', timeoutMs: 1678 });
    keepWorkspace();
  `);
  const exit = await run.output;
  assert.equal(exit.code, 0, exit.stderr);
  assert.ok(requests.filter(({ method }) => method === "tab.open").every(({ params }) => params.workspaceId === "temp"));
  assert.equal(requests.find(({ method }) => method === "page.type").params.target, "@f2_3");
  assert.equal(requests.find(({ method }) => method === "page.waitFor").params.timeoutMs, 1678);
  assert.equal(requests.at(-1).params.keepWorkspace, true);
});

test("helpers re-read bridge.json on refused/401 and report non-JSON HTTP failure", { timeout: 12000 }, async (t) => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const originalFetch = globalThis.fetch;
  const { home, bridgeFile } = await fakeBridge(t, () => ({}));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    if (originalProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalProfile;
    globalThis.fetch = originalFetch;
  });
  const helpers = await import(helpersURL);
  await writeFile(bridgeFile, JSON.stringify({ port: 1001, token: "old" }));
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push([url, opts.headers.Authorization]);
    if (calls.length === 1) {
      await writeFile(bridgeFile, JSON.stringify({ port: 1002, token: "new" }));
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }
    if (calls.length === 3) {
      await writeFile(bridgeFile, JSON.stringify({ port: 1003, token: "newer" }));
      return new Response("", { status: 401 });
    }
    if (calls.length === 5) return new Response("Server down", { status: 503 });
    return new Response(JSON.stringify({ ok: true, result: { supported: true } }));
  };
  assert.deepEqual(await helpers.listWorkspaces(), { supported: true });
  assert.deepEqual(await helpers.listWorkspaces(), { supported: true });
  await assert.rejects(helpers.listWorkspaces(), /workspace\.list failed \(HTTP 503\)/);
  assert.deepEqual(calls.slice(0, 4), [
    ["http://127.0.0.1:1001/rpc", "Bearer old"], ["http://127.0.0.1:1002/rpc", "Bearer new"],
    ["http://127.0.0.1:1002/rpc", "Bearer new"], ["http://127.0.0.1:1003/rpc", "Bearer newer"],
  ]);
});
