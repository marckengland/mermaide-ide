import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Exclusion, localGitInfo, PolicyEngine } from "@mermaide/policy";
import { policyReadAccess } from "@mermaide/steering";
import { createCommitMessageService } from "../src/editor-commit.ts";

it("refuses an external staged index reached through a workspace gitdir pointer before model egress", async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "commit-metadata-")));
  try {
    const workspace = path.join(base, "workspace"), privateRepo = path.join(base, "private"); mkdirSync(workspace); mkdirSync(privateRepo);
    execFileSync("git", ["-C", privateRepo, "init", "-q"]); writeFileSync(path.join(privateRepo, "plain.txt"), "PRIVATE_EXTERNAL_INDEX_CANARY\n"); execFileSync("git", ["-C", privateRepo, "add", "plain.txt"]);
    writeFileSync(path.join(workspace, ".git"), `gitdir: ${path.join(privateRepo, ".git")}\n`);
    let calls = 0;
    const service = createCommitMessageService({ workspace, readAllowed: (file) => file.startsWith(workspace + path.sep), redact: (text) => text, generate: async () => { calls++; return { text: "unsafe", model: "fake/cheap" }; } });
    await expect(service.generate({ repository: "." })).rejects.toThrow(/metadata|outside|git/i); expect(calls).toBe(0);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it("admits ordinary Git metadata through the production policy and exclusion adapter", async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "commit-normal-")));
  try {
    const workspace = path.join(base, "workspace"), home = path.join(base, "home"); mkdirSync(workspace); mkdirSync(home);
    execFileSync("git", ["-C", workspace, "init", "-q"]); writeFileSync(path.join(workspace, "plain.txt"), "Ordinary staged change\n"); execFileSync("git", ["-C", workspace, "add", "plain.txt"]);
    const policy = await PolicyEngine.create({ workspace, home, userConfigDir: path.join(home, ".mermaide"), layers: [], git: localGitInfo({ git: "git" }) });
    const read = policyReadAccess({ policy, exclusion: new Exclusion({ workspace }) });
    const service = createCommitMessageService({ workspace, readAllowed: (file) => read(file).allowed, redact: (text) => text, generate: async ({ prompt }) => { expect(prompt).toContain("Ordinary staged change"); return { text: "Describe staged changes", model: "fake/cheap" }; } });
    expect((await service.generate({ repository: "." })).message).toBe("Describe staged changes");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it.each(["index", "objects"] as const)("refuses external %s indirection inside an otherwise admitted Git directory", async (kind) => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "commit-indirection-")));
  try {
    const workspace = path.join(base, "workspace"), privateRepo = path.join(base, "private"); mkdirSync(workspace); mkdirSync(privateRepo);
    for (const directory of [workspace, privateRepo]) execFileSync("git", ["-C", directory, "init", "-q"]);
    writeFileSync(path.join(privateRepo, "plain.txt"), "PRIVATE_OBJECT_CANARY\n"); execFileSync("git", ["-C", privateRepo, "add", "plain.txt"]);
    if (kind === "index") symlinkSync(path.join(privateRepo, ".git/index"), path.join(workspace, ".git/index"));
    else {
      writeFileSync(path.join(workspace, ".git/objects/info/alternates"), path.join(privateRepo, ".git/objects") + "\n");
      const hash = execFileSync("git", ["-C", privateRepo, "rev-parse", ":plain.txt"], { encoding: "utf8" }).trim();
      execFileSync("git", ["-C", workspace, "update-index", "--add", "--cacheinfo", `100644,${hash},plain.txt`]);
    }
    let calls = 0;
    const service = createCommitMessageService({ workspace, readAllowed: (file) => file.startsWith(workspace + path.sep), redact: (text) => text, generate: async () => { calls++; return { text: "unsafe", model: "fake/cheap" }; } });
    await expect(service.generate({ repository: "." })).rejects.toThrow(/metadata|outside|git/i); expect(calls).toBe(0);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
