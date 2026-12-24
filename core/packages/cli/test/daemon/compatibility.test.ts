import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servicePlan } from "../../src/daemon/service.ts";
import { assertServiceSettings, DaemonSettingsError } from "../../src/daemon/compatibility.ts";
const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it("refuses proxy/CA and local-only mismatches before any service activation", () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "md-compat-"))); roots.push(root); const workspace = join(root, "repo"), home = join(root, "home"); mkdirSync(workspace); mkdirSync(home);
 const plan = servicePlan({ platform: "darwin", home, workspace, dataDir: join(root, "data"), node: process.execPath, entry: [join(root, "core.mjs")], environment: { HTTPS_PROXY: "http://proxy.invalid:3128", MERMAIDE_CA_FILES: "/cert.pem", MERMAIDE_LOCAL_ONLY: "1" } });
 expect(() => assertServiceSettings(plan, { HTTPS_PROXY: "http://elsewhere.invalid:3128" })).toThrow(/proxy|network|settings/i);
 expect(() => assertServiceSettings(plan, { HTTPS_PROXY: "http://elsewhere.invalid:3128" })).toThrow(DaemonSettingsError);
 expect(() => assertServiceSettings(plan, { HTTPS_PROXY: "http://elsewhere.invalid:3128" })).toThrow(/HTTPS_PROXY/);
 expect(() => assertServiceSettings(plan, { MERMAIDE_CA_FILES: "/other.pem" })).toThrow();
 expect(() => assertServiceSettings({ ...plan, environment: {} }, { MERMAIDE_LOCAL_ONLY: "1" })).toThrow();
 expect(() => assertServiceSettings(plan, { HTTPS_PROXY: "http://proxy.invalid:3128/", MERMAIDE_LOCAL_ONLY: "1" })).not.toThrow();
});
it("does not silently drop explicit loop, edit or shell limits", () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "md-limits-"))); roots.push(root); const workspace = join(root, "repo"), home = join(root, "home"); mkdirSync(workspace); mkdirSync(home);
 const plan = servicePlan({ platform: "darwin", home, workspace, dataDir: join(root, "data"), node: process.execPath, entry: [join(root, "core.mjs")] });
 expect(() => assertServiceSettings(plan, { MERMAIDE_MAX_REWRITE_TOKENS: "50" })).toThrow();
 expect(() => assertServiceSettings(plan, { MERMAIDE_MAX_REWRITE_TOKENS: "50" })).toThrow(/MERMAIDE_MAX_REWRITE_TOKENS/);
 expect(() => assertServiceSettings(plan, { MERMAIDE_LOOP_READ_ONLY_LIMIT: "1" })).toThrow();
 expect(() => assertServiceSettings(plan, { MERMAIDE_SHELL_TIMEOUT_SEC: "30" })).toThrow();
 expect(() => assertServiceSettings(plan, { MERMAIDE_MAX_REWRITE_TOKENS: "10000", MERMAIDE_SHELL_TIMEOUT_SEC: "120" })).not.toThrow();
});
