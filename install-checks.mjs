import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function assertNoAutoConfigConflict(prefDir) {
  if (!existsSync(prefDir)) return;
  const conflicts = readdirSync(prefDir, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".js") && entry.name !== "zen-agent-prefs.js")
    .map((entry) => join(prefDir, entry.name))
    .filter((file) => /(?:^|[;{}])\s*(?:pref|defaultPref|lockPref|sticky_pref)\s*\(\s*["'](?:general\.config\.(?:filename|obscure_value|sandbox_enabled)|autoadmin\.global_config_url)["']/m
      .test(readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/[^\n]*/gm, "")));
  if (conflicts.length) throw new Error(`Existing AutoConfig preferences detected; resolve the conflict before installing:\n${conflicts.join("\n")}`);
}
