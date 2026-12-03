#!/usr/bin/env node
// install_win.mjs - Lossless installer for Zen Agent Bridge (Route B) + zen-browser-skill

import { existsSync, mkdirSync, copyFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoAutoConfigConflict } from "./install-checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC = join(HERE, "bridge");
const SKILL_SRC = join(HERE, "skill");
const MANIFEST_NAME = ".zen-browser-patch-manifest.json";

function isValidZenDir(dir) {
  return Boolean(dir && existsSync(join(dir, "zen.exe")));
}

function findZenDir() {
  const argIdx = process.argv.indexOf("--zen-dir");
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    const dir = resolve(process.argv[argIdx + 1]);
    if (!isValidZenDir(dir)) {
      throw new Error(`Invalid --zen-dir (zen.exe not found): ${dir}`);
    }
    return dir;
  }
  const candidates = [
    "D:\\Program Files\\Zen Browser",
    "C:\\Program Files\\Zen Browser",
    "C:\\Program Files (x86)\\Zen Browser",
    join(process.env.LOCALAPPDATA || "", "Programs", "Zen Browser"),
  ];
  for (const dir of candidates) {
    if (isValidZenDir(dir)) return dir;
  }
  throw new Error("Could not find zen.exe; pass --zen-dir <path>");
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

const zenDir = findZenDir();
console.log("Zen Browser dir:", zenDir);

const prefDir = join(zenDir, "defaults", "pref");
assertNoAutoConfigConflict(prefDir);
mkdirSync(prefDir, { recursive: true });
copyFileSync(
  join(BRIDGE_SRC, "defaults", "pref", "zen-agent-prefs.js"),
  join(prefDir, "zen-agent-prefs.js")
);
copyFileSync(
  join(BRIDGE_SRC, "zen-agent-config.js"),
  join(zenDir, "zen-agent-config.js")
);
copyTreeWithManifest(join(BRIDGE_SRC, "zen-agent"), join(zenDir, "zen-agent"));
console.log("Installed Route-B bridge into:", zenDir);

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
