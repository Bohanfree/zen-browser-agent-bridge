#!/usr/bin/env node
// zen-browser-skill/scripts/runner.mjs
// Single-script heredoc batch runner for Zen Browser (Route B privileged bridge)
// Usage:
//   node runner.mjs <<'EOF'
//   await enterWorkspace('🤖 Agent')
//   await openTab('https://example.com')
//   console.log(await viewportSnapshot())
//   EOF

import { readFileSync } from "node:fs";
import * as helpers from "./lib/helpers.mjs";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const SIGNAL_CLEANUP_TIMEOUT_MS = 3000;
let stopping = false;

async function onSignal(exitCode) {
  if (stopping) return;
  stopping = true;
  let timer;
  try {
    await Promise.race([
      helpers.__autoCleanup(),
      new Promise((resolve) => { timer = setTimeout(resolve, SIGNAL_CLEANUP_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    process.exit(exitCode);
  }
}

process.on("SIGINT", () => void onSignal(130));
process.on("SIGTERM", () => void onSignal(143));

async function main() {
  let code = "";
  if (process.argv[2] && process.argv[2] !== "-") {
    code = readFileSync(process.argv[2], "utf8");
  } else {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    code = Buffer.concat(chunks).toString("utf8");
  }
  if (!code.trim()) {
    console.error("zen-browser runner: pass a script via stdin or file path.");
    process.exit(1);
  }

  const names = Object.keys(helpers).filter((k) => !k.startsWith("__"));
  const values = names.map((k) => helpers[k]);
  const fn = new AsyncFunction(...names, code);
  try {
    const result = await fn(...values);
    if (result !== undefined) {
      console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    }
  } finally {
    await helpers.__autoCleanup();
  }
}

main().catch((err) => {
  if (stopping) return;
  console.error("[zen-browser]", err?.stack || err?.message || err);
  process.exit(1);
});
