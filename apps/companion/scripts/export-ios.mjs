// Export twice so the final Hermes payload contains its complete original notices.
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { exportNotices, generateNotices } from "./notices.mjs";

const app = fileURLToPath(new URL("../", import.meta.url));
const destination = process.argv[2];
if (!destination) throw new Error("Pass an explicit output directory: npm run export:ios --workspace @mermaide/companion-app -- /absolute/output/path");
const scratch = mkdtempSync(join(tmpdir(), "mermaide-mobile-notices-"));
function build(output) {
  const child = spawnSync(process.execPath, [join(app, "scripts/expo.mjs"), "export", "--platform", "ios", "--source-maps", "--output-dir", output], { cwd: app, stdio: "inherit" });
  if (child.status !== 0) throw new Error("The iOS Hermes export failed.");
}
try {
  build(scratch);
  const folder = join(scratch, "_expo/static/js/ios"), maps = readdirSync(folder).filter(name => name.endsWith(".map"));
  if (maps.length !== 1) throw new Error("Expected one reviewed iOS Metro bundle.");
  const entries = generateNotices(join(folder, maps[0]), join(app, "src/notices.json"));
  build(destination);
  exportNotices(destination, entries);
  console.log("Original JavaScript/native source notices exported. Device signing and native binary release review remain separate requirements.");
} finally { rmSync(scratch, { recursive: true, force: true }); }
