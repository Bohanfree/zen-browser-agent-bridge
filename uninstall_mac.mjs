#!/usr/bin/env node
// uninstall_mac.mjs - Lossless 1-click rollback for Zen Agent Bridge (Route B) on macOS

import { existsSync, lstatSync, realpathSync, readFileSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const MANIFEST_NAME = ".zen-browser-patch-manifest.json";
const DEFAULT_BRIDGE_FILES = [
  "ZenAgentChild.sys.mjs",
  "ZenAgentParent.sys.mjs",
  "ZenAgentServer.sys.mjs",
  MANIFEST_NAME,
];
const DEFAULT_SKILL_FILES = [
  "SKILL.md",
  "scripts/runner.mjs",
  "scripts/lib/helpers.mjs",
  MANIFEST_NAME,
];

function isValidZenResourcesDir(dir) {
  return Boolean(
    dir &&
      existsSync(dir) &&
      (existsSync(join(dir, "omni.ja")) || existsSync(join(dir, "browser", "omni.ja")))
  );
}

function findZenResourcesDir() {
  const argIdx = process.argv.indexOf("--zen-dir");
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    const p = resolve(process.argv[argIdx + 1]);
    const candidate = existsSync(join(p, "Contents", "Resources")) ? join(p, "Contents", "Resources") : p;
    if (!isValidZenResourcesDir(candidate)) {
      throw new Error(`Invalid --zen-dir (missing omni.ja in Zen Resources): ${candidate}`);
    }
    return candidate;
  }
  const home = homedir();
  const candidates = [
    "/Applications/Zen.app/Contents/Resources",
    "/Applications/Zen Browser.app/Contents/Resources",
    join(home, "Applications", "Zen.app", "Contents", "Resources"),
    join(home, "Applications", "Zen Browser.app", "Contents", "Resources"),
  ];
  for (const dir of candidates) {
    if (isValidZenResourcesDir(dir)) return dir;
  }
  return null;
}

function pruneEmptyDirs(dir, stopAt) {
  let cur = resolve(dir);
  const root = resolve(stopAt);
  while (cur === root || cur.startsWith(root + sep)) {
    if (!existsSync(cur)) break;
    if (readdirSync(cur).length > 0) break;
    rmdirSync(cur);
    if (cur === root) break;
    cur = dirname(cur);
  }
}

function removeOwnedTree(dstRoot, fallbackFiles) {
  if (!lstatSync(dstRoot, { throwIfNoEntry: false })?.isDirectory()) return;
  let files = fallbackFiles;
  const manifestPath = join(dstRoot, MANIFEST_NAME);
  if (lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (parsed?.ownedBy === "zen-browser-patch" && Array.isArray(parsed.files) && parsed.files.length > 0) {
        files = parsed.files;
      }
    } catch (_) {}
  }
  const rootResolved = resolve(dstRoot);
  const rootReal = realpathSync(rootResolved);
  for (const rel of files) {
    if (typeof rel !== "string") continue;
    const target = resolve(dstRoot, rel);
    if (!target.startsWith(rootResolved + sep)) continue;
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isFile() || stat?.isSymbolicLink()) {
      const parentReal = realpathSync(dirname(target));
      if (parentReal !== rootReal && !parentReal.startsWith(rootReal + sep)) continue;
      rmSync(target, { force: true });
      console.log("Removed:", target);
      pruneEmptyDirs(dirname(target), dstRoot);
    }
  }
  pruneEmptyDirs(dstRoot, dstRoot);
}

const resDir = findZenResourcesDir();
if (resDir) {
  for (const rel of [join("defaults", "pref", "zen-agent-prefs.js"), "zen-agent-config.js"]) {
    const p = join(resDir, rel);
    if (existsSync(p)) {
      rmSync(p, { force: true });
      console.log("Removed:", p);
    }
  }
  removeOwnedTree(join(resDir, "zen-agent"), DEFAULT_BRIDGE_FILES);
}

const home = homedir();
const bridgeStateDir = join(home, ".zen-agent-bridge");
if (existsSync(join(bridgeStateDir, "bridge.json"))) {
  rmSync(join(bridgeStateDir, "bridge.json"), { force: true });
  console.log("Removed:", join(bridgeStateDir, "bridge.json"));
  pruneEmptyDirs(bridgeStateDir, bridgeStateDir);
}

for (const skillDir of [
  join(home, ".agents", "skills", "zen-browser"),
  join(home, ".codex", "skills", "zen-browser"),
  join(home, ".claude", "skills", "zen-browser"),
  join(home, ".pi", "agent", "skills", "zen-browser"),
  join(home, ".gemini", "antigravity", "skills", "zen-browser"),
]) {
  removeOwnedTree(skillDir, DEFAULT_SKILL_FILES);
}

console.log("Clean rollback complete. Restart Zen Browser if it is currently running.");
