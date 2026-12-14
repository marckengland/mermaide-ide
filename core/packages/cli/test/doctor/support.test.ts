import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DoctorLogs } from "../../src/doctor/logs.ts";
import { DoctorSupport } from "../../src/doctor/support.ts";
import { supportZip } from "../../src/doctor/zip.ts";
const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "mermaide-doctor-support-")); roots.push(root); return root; };
const config = () => ({ connectors: [{ id: "private-connector-name", problems: 1 }], hooks: { count: 2, problems: 1 }, mcp: [{ name: "private-mcp-name", state: "disabled" }], kinds: { skill: 3, "raw-source-canary": 1 }, content: "file-content-canary", token: "low-entropy-canary" });
const report = () => ({ version: 1 as const, at: "2026-11-06T03:00:00.000Z", complete: true, checks: [{ id: "provider.fixture", category: "provider" as const, label: "private-source-canary", fix: "key-canary", status: "pass" as const, code: "ok" as const }] });
it("projects metadata only and exports exactly the immutable reviewed files", async () => {
  const root = temporary(); let now = Date.parse("2026-11-06T03:00:00Z"); let state = config();
  const logs = new DoctorLogs({ root: join(root, "logs"), clock: () => now });
  const service = new DoctorSupport({ report: async () => report(), configuration: () => state, logs, clock: () => now });
  const preview = await service.prepare(); state = { ...state, content: "changed-private-source" };
  const serialized = JSON.stringify(preview);
  for (const canary of ["private-source-canary", "key-canary", "private-connector-name", "private-mcp-name", "raw-source-canary", "file-content-canary", "low-entropy-canary"]) expect(serialized).not.toContain(canary);
  const archive = service.download(preview.id, preview.digest); const file = join(root, "bundle.zip"); writeFileSync(file, Buffer.from(archive.base64, "base64"));
  const opened = spawnSync("python3", ["-c", "import zipfile,json,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps([{'name':n,'contents':z.read(n).decode()} for n in z.namelist()]))", file], { encoding: "utf8" });
  expect(opened.status).toBe(0); expect(JSON.parse(opened.stdout)).toEqual(preview.files);
  expect(() => service.download(preview.id, "0".repeat(64))).toThrow(); now += 5 * 60_000 + 1; expect(() => service.download(preview.id, preview.digest)).toThrow();
});
it("bounds log retention and rejects hostile records and links", () => {
  const root = temporary(); let now = Date.parse("2026-11-01T03:00:00Z"); const directory = join(root, "logs"), logs = new DoctorLogs({ root: directory, clock: () => now });
  for (let day = 0; day < 10; day++) { logs.record({ event: "core_started", pass: 0, warn: 0, fail: 0, complete: true }); now += 24 * 60 * 60_000; }
  expect(readdirSync(directory).length).toBeLessThanOrEqual(7);
  writeFileSync(join(directory, "2026-11-10.json"), JSON.stringify([{ version: 1, at: "2026-11-10T03:00:00.000Z", event: "core_started", pass: 0, warn: 0, fail: 0, complete: true, body: "source-leak" }]));
  const outside = join(root, "secret.txt"); writeFileSync(outside, "private-file-canary"); symlinkSync(outside, join(directory, "2026-11-11.json"));
  const content = JSON.stringify(logs.files()); expect(content).not.toContain("source-leak"); expect(content).not.toContain("private-file-canary");
  expect(readFileSync(outside, "utf8")).toBe("private-file-canary");
});
it("refuses traversing, duplicate and oversized archive members", () => {
  expect(() => supportZip([{ name: "../outside", contents: "x" }])).toThrow();
  expect(() => supportZip([{ name: "doctor.json", contents: "x" }, { name: "doctor.json", contents: "y" }])).toThrow();
  expect(() => supportZip([{ name: "doctor.json", contents: "x".repeat(2 * 1024 * 1024) }])).toThrow();
});
it.skipIf(process.platform === "win32")("does not block on a non-regular dated log", () => {
  const root = temporary(), directory = join(root, "logs"); new DoctorLogs({ root: directory });
  const pipe = spawnSync("mkfifo", [join(directory, "2026-11-06.json")]); expect(pipe.status).toBe(0);
  const script = `import {DoctorLogs} from ${JSON.stringify(new URL("../../src/doctor/logs.ts", import.meta.url).href)};new DoctorLogs({root:process.argv[1],clock:()=>Date.parse('2026-11-06T03:00:00Z')}).files();`;
  const read = spawnSync(process.execPath, ["--input-type=module", "-e", script, directory], { timeout: 1500, encoding: "utf8" });
  expect(read.status, read.stderr).toBe(0);
});
