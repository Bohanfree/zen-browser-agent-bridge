import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoAutoConfigConflict } from "../install-checks.mjs";

const manifest = ".zen-browser-patch-manifest.json";
const uninstall = fileURLToPath(new URL("../uninstall_mac.mjs", import.meta.url));

test("mac uninstall ignores manifest root, traversal and symlink escapes", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zen-uninstall-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const resources = join(home, "fake-zen");
  const owned = join(resources, "zen-agent");
  const outside = join(resources, "zen-agent-shadow");
  await mkdir(owned, { recursive: true });
  await mkdir(outside);
  await writeFile(join(resources, "omni.ja"), "fixture only");
  await writeFile(join(owned, "owned.mjs"), "patch");
  await writeFile(join(owned, "custom.txt"), "user");
  await writeFile(join(outside, "protected.txt"), "outside");
  await symlink(outside, join(owned, "linked"), "dir");
  await writeFile(join(owned, manifest), JSON.stringify({ ownedBy: "zen-browser-patch", files: [
    ".", "nested/..", "../zen-agent-shadow/protected.txt", "linked/protected.txt", "owned.mjs", manifest,
  ] }));
  const run = spawnSync(process.execPath, [uninstall, "--zen-dir", resources], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: "" }, encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  await assert.rejects(readFile(join(owned, "owned.mjs")), { code: "ENOENT" });
  await assert.rejects(readFile(join(owned, manifest)), { code: "ENOENT" });
  assert.equal(await readFile(join(owned, "custom.txt"), "utf8"), "user");
  assert.equal(await readFile(join(outside, "protected.txt"), "utf8"), "outside");
});

test("install guard permits own preferences but detects third-party AutoConfig", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zen-prefs-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "zen-agent-prefs.js"), 'pref("general.config.filename", "zen-agent-config.js");');
  await writeFile(join(dir, "normal.js"), '// pref("general.config.filename", "comment.js");\n pref("foo", true);');
  assert.doesNotThrow(() => assertNoAutoConfigConflict(dir));
  await writeFile(join(dir, "enterprise.js"), "/* Company config */\n defaultPref(\n 'general.config.filename', 'policy.cfg');");
  assert.throws(() => assertNoAutoConfigConflict(dir), /enterprise\.js/);
});
