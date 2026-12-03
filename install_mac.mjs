#!/usr/bin/env node
// install_mac.mjs - Lossless installer for Zen Agent Bridge (Route B) + zen-browser-skill on macOS

import { existsSync, mkdirSync, copyFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoAutoConfigConflict } from "./install-checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC = join(HERE, "bridge");
const SKILL_SRC = join(HERE, "skill");
const MANIFEST_NAME = ".zen-browser-patch-manifest.json";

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
  throw new Error("Could not find Zen.app/Contents/Resources; pass --zen-dir <path-to-Zen.app>");
}

function collectFiles(srcRoot, cur = srcRoot, out = []) {
  for (const entry of readdirSync(cur)) {
    const full = join(cur, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFiles(srcRoot, full, out);
    } else if (st.isFile()) {
      out.push(relative(srcRoot, full).split("\\").join("/"));
    }
  }
  return out;
}

function copyTreeWithManifest(srcRoot, dstRoot) {
  const files = collectFiles(srcRoot);
  for (const rel of files) {
    const src = join(srcRoot, rel);
    const dst = join(dstRoot, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
  const manifest = {
    ownedBy: "zen-browser-patch",
    files: [...files, MANIFEST_NAME],
  };
  writeFileSync(join(dstRoot, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

const resDir = findZenResourcesDir();
console.log("Zen Browser Resources dir:", resDir);

const prefDir = join(resDir, "defaults", "pref");
assertNoAutoConfigConflict(prefDir);
console.warn("macOS: adding resources to Zen.app can affect code-signature verification and Gatekeeper. Keep the original app available for rollback.");
mkdirSync(prefDir, { recursive: true });
copyFileSync(
  join(BRIDGE_SRC, "defaults", "pref", "zen-agent-prefs.js"),
  join(prefDir, "zen-agent-prefs.js")
);
copyFileSync(
  join(BRIDGE_SRC, "zen-agent-config.js"),
  join(resDir, "zen-agent-config.js")
);
copyTreeWithManifest(join(BRIDGE_SRC, "zen-agent"), join(resDir, "zen-agent"));
console.log("Installed Route-B bridge into:", resDir);

const home = homedir();
const skillTargets = [
  join(home, ".agents", "skills", "zen-browser"),
  join(home, ".codex", "skills", "zen-browser"),
  join(home, ".claude", "skills", "zen-browser"),
  join(home, ".pi", "agent", "skills", "zen-browser"),
  join(home, ".gemini", "antigravity", "skills", "zen-browser"),
];
for (const dst of skillTargets) {
  mkdirSync(dst, { recursive: true });
  copyTreeWithManifest(SKILL_SRC, dst);
  console.log("Installed skill ->", dst);
}

console.log("Done. Restart (or launch) Zen Browser to activate Zen Agent Bridge.");
