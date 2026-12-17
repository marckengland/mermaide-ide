import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installService, readInstallation, removeInstallation, renderService, servicePlan } from "../../src/daemon/service.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const root = realpathSync(mkdtempSync(join(tmpdir(), "md-service-"))); roots.push(root); const home = join(root, "home"), workspace = join(root, "workspace"), dataDir = join(root, "data"); for (const directory of [home, workspace, dataDir]) mkdirSync(directory, { mode: 0o700 }); return { platform: "darwin" as const, home, workspace, dataDir, node: process.execPath, entry: [join(root, 'entry & "quoted".ts')] }; }
it("renders argument vectors and escaping without credentials or a shell", () => {
 const input = fixture(), plan = servicePlan(input), text = renderService(plan);
 expect(text).toContain("&amp;"); expect(text).toContain("&quot;quoted&quot;"); expect(text).toContain("<string>daemon</string>"); expect(text).toContain("<string>run</string>"); expect(text).not.toContain("MERMAIDE_CORE_TOKEN"); expect(text).not.toContain("/bin/sh");
 const linux = renderService(servicePlan({ ...input, platform: "linux", entry: ['/tmp/a% "b".mjs'] })); expect(linux).toContain("--user"); expect(linux).toContain("a%% \\\"b\\\""); expect(linux).toContain("Restart=on-failure");
 expect(() => servicePlan({ ...input, platform: "win32" })).toThrow(/Windows|verified/i);
});
it("installs idempotently and rolls back only unchanged owned files", () => {
 const input = fixture(), installed = installService(input); expect(readInstallation(input)).toEqual(installed); expect(installService(input)).toEqual(installed);
 const unrelated = join(input.dataDir, "keep.txt"); writeFileSync(unrelated, "history");
 removeInstallation(installed); removeInstallation(installed); expect(existsSync(installed.file)).toBe(false); expect(readFileSync(unrelated, "utf8")).toBe("history"); expect(readInstallation(input)).toBeUndefined();
});
it("refuses changed descriptors and linked installation metadata", () => {
 const input = fixture(), installed = installService(input); writeFileSync(installed.file, "foreign service"); expect(() => readInstallation(input)).toThrow(); expect(() => removeInstallation(installed)).toThrow(); expect(readFileSync(installed.file, "utf8")).toBe("foreign service");
 rmSync(installed.manifest); const outside = join(input.home, "outside"); writeFileSync(outside, "private"); symlinkSync(outside, installed.manifest); expect(() => readInstallation(input)).toThrow(); expect(readFileSync(outside, "utf8")).toBe("private");
});
it("keeps literal dollar paths and refuses relative executable metadata or secrets", () => {
 const input = fixture();
 const plan = servicePlan({ ...input, platform: "linux", node: "/tmp/$node", environment: { HOME: "/tmp/$home" } });
 const unit = renderService(plan); expect(unit).toContain('ExecStart="/tmp/$$node"'); expect(unit).toContain('Environment="HOME=/tmp/$home"');
 expect(() => servicePlan({ ...input, node: "node" })).toThrow();
 expect(() => servicePlan({ ...input, environment: { API_KEY: "canary-secret" } })).toThrow();
});
it("renders a literal systemd working directory with spaces, specifiers and a trailing backslash", () => {
 const plan = servicePlan({ ...fixture(), platform: "linux" });
 const workspace = "/tmp/percent %/trailing \\";
 const directive = renderService({ ...plan, workspace }).split("\n").find(line => line.startsWith("WorkingDirectory="));
 expect(directive).toBe("WorkingDirectory=/tmp/percent %%/trailing \\/.");
});
it("can uninstall the exact legacy Linux unit while refusing to activate or remove changed bytes", () => {
 const input = { ...fixture(), platform: "linux" as const }, plan = installService(input);
 const legacy = renderService(plan).replace(/^WorkingDirectory=.*$/m, 'WorkingDirectory="' + plan.workspace + '"');
 writeFileSync(plan.file, legacy);
 writeFileSync(plan.manifest, JSON.stringify({ ...plan, sha256: createHash("sha256").update(legacy).digest("hex") }));
 expect(() => readInstallation(input)).toThrow();
 expect(readInstallation(input, { allowMissingUnit: true })).toEqual(plan);
 writeFileSync(plan.file, legacy + "\n");
 expect(() => removeInstallation(plan)).toThrow();
 writeFileSync(plan.file, legacy);
 removeInstallation(plan);
 expect(readInstallation(input)).toBeUndefined();
});
it("recovers an interrupted uninstall without deleting unrelated data", () => {
 const input = fixture(), plan = installService(input); rmSync(plan.file);
 expect(() => removeInstallation(plan)).not.toThrow(); expect(readInstallation(input)).toBeUndefined(); removeInstallation(plan);
});
it("canonicalizes data-directory aliases into the same service identity", () => {
 const input = fixture(), alias = join(input.home, "data-alias"); symlinkSync(input.dataDir, alias);
 expect(servicePlan({ ...input, dataDir: alias })).toEqual(servicePlan(input));
});
