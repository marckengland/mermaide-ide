import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createCommitMessageService } from "../src/editor-commit.ts";

it("refuses a missing partial-clone blob without invoking a remote helper", async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "commit-no-fetch-"))), previousPath = process.env.PATH;
  try {
    const workspace = path.join(base, "workspace"), bin = path.join(base, "bin"), canary = path.join(base, "helper-invoked"); mkdirSync(workspace); mkdirSync(bin);
    const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    git("init", "-q");
    for (const [key, value] of [["extensions.partialClone", "origin"], ["remote.origin.promisor", "true"], ["remote.origin.partialCloneFilter", "blob:none"], ["remote.origin.url", "canary::local"], ["protocol.canary.allow", "always"]]) git("config", key!, value!);
    git("update-index", "--add", "--cacheinfo", `100644,${"a".repeat(40)},missing.txt`);
    const helper = path.join(bin, "git-remote-canary"); writeFileSync(helper, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(canary)}, "invoked");process.exit(1);\n`); chmodSync(helper, 0o755);
    process.env.PATH = bin + path.delimiter + previousPath;
    let generated = false;
    const service = createCommitMessageService({ workspace, readAllowed: () => true, redact: (text) => text, generate: async () => { generated = true; return { text: "unsafe", model: "fake/cheap" }; } });
    await expect(service.generate({ repository: "." })).rejects.toThrow(/unable to read|missing|failed/i);
    expect(generated).toBe(false); expect(existsSync(canary)).toBe(false);
  } finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; rmSync(base, { recursive: true, force: true }); }
});
