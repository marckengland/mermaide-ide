import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { registryFixture } from "./support.ts";

it("ships a standalone offline registry tool with schemas/notices and preserves existing output", () => {
  const h = registryFixture(), root = resolve("."), kit = join(h.root, "kit"), site = join(h.root, "site"), key = join(h.root, "release-private.key");
  try {
    const built = spawnSync(process.execPath, [join(root, "scripts/build-registry.mjs"), "--output", kit], { cwd: root, encoding: "utf8" });
    expect(built.status, built.stderr).toBe(0);
    expect(existsSync(join(kit, "registry-tool.mjs.LEGAL.txt"))).toBe(true);
    expect(existsSync(join(kit, "schemas/v1/package.schema.json"))).toBe(true);
    expect(existsSync(join(kit, ".github/workflows/scan.yml"))).toBe(true);
    const tool = join(kit, "registry-tool.mjs");
    const scanned = JSON.parse(execFileSync(process.execPath, [tool, "scan", "--source", h.source], { cwd: h.root, encoding: "utf8" }));
    expect(scanned.reports).toMatchObject([{ status: "passed", complete: true }]);
    writeFileSync(key, h.marketplace.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const released = JSON.parse(execFileSync(process.execPath, [tool, "release", "--source", h.source, "--output", site, "--key-file", key], { cwd: h.root, encoding: "utf8" }));
    expect(released.sequence).toBe(1); expect(released.packages).toHaveLength(1);
    const verified = JSON.parse(execFileSync(process.execPath, [tool, "verify", "--source", h.source, "--site", site, "--minimum-sequence", "1"], { cwd: h.root, encoding: "utf8" }));
    expect(verified.packages[0].manifest.name).toBe("hello");
    const before = readFileSync(tool);
    expect(spawnSync(process.execPath, [join(root, "scripts/build-registry.mjs"), "--output", kit], { cwd: root }).status).not.toBe(0);
    expect(readFileSync(tool)).toEqual(before);
    const privateBytes = h.marketplace.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(JSON.stringify(released)).not.toContain(privateBytes);
  } finally { rmSync(h.root, { recursive: true, force: true }); }
}, 30_000);

it("keeps signing authority out of proposal jobs and requires a protected main-branch release", async () => {
  const { parse } = await import("yaml");
  const scan = parse(readFileSync("registry/git-index/.github/workflows/scan.yml", "utf8")), release = parse(readFileSync("registry/git-index/.github/workflows/release.yml", "utf8"));
  expect(scan.permissions).toEqual({ contents: "read" }); expect(scan.jobs.scan.environment).toBeUndefined();
  expect(JSON.stringify(scan)).not.toContain("secrets.");
  const checkout = scan.jobs.scan.steps.find((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@"));
  expect(checkout.with.ref).toBe("${{ github.event.pull_request.base.sha }}"); expect(checkout.with["persist-credentials"]).toBe(false);
  expect(release.jobs.release.environment).toBe("registry-release"); expect(release.jobs.release.if).toBe("github.ref == 'refs/heads/main'"); expect(release.jobs.release.needs).toBe("scan");
  expect(release.permissions).toEqual({ contents: "read" }); expect(release.jobs.release.permissions).toEqual({ contents: "write", pages: "write" });
  expect(release.concurrency["cancel-in-progress"]).toBe(false);
});
