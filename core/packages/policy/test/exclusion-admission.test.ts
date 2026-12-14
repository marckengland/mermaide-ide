import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Exclusion } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function workspace() { const root = realpathSync(mkdtempSync(join(tmpdir(), "exclusion-admission-"))); roots.push(root); return root; }

it("refreshes admission identities for added, deleted and nested hard-deny rules without cached walks", () => {
  const root = workspace(); mkdirSync(join(root, "nested"));
  const exclusion = new Exclusion({ workspace: root, walkTtlMs: 60_000 });
  const initial = exclusion.admissionIdentity();
  writeFileSync(join(root, ".mermaideignore"), "private.txt\n");
  const added = exclusion.admissionIdentity(); expect(added.complete).toBe(true); expect(added.identity).not.toBe(initial.identity);
  writeFileSync(join(root, "nested/.mermaideignore"), "child.txt\n");
  const nested = exclusion.admissionIdentity(); expect(nested.identity).not.toBe(added.identity);
  unlinkSync(join(root, "nested/.mermaideignore")); expect(exclusion.admissionIdentity()).toEqual(added);
  unlinkSync(join(root, ".mermaideignore")); expect(exclusion.admissionIdentity()).toEqual(initial);
});

it("does not reuse stat-cached parsed rules when bytes change under an unchanged timestamp", () => {
  const root = workspace(); const file = join(root, ".mermaideignore"); writeFileSync(file, "first.txt\n"); utimesSync(file, 1_700_000_000, 1_700_000_000);
  const exclusion = new Exclusion({ workspace: root });
  const before = exclusion.admissionIdentity(); const stat = statSync(file);
  writeFileSync(file, "other.txt\n"); utimesSync(file, stat.atime, stat.mtime);
  expect(exclusion.admissionIdentity().identity).not.toBe(before.identity);
});

it("fails closed on a bounded incomplete admission scan", () => {
  const root = workspace(); writeFileSync(join(root, "a"), "a"); writeFileSync(join(root, "b"), "b");
  expect(new Exclusion({ workspace: root, maxWalkEntries: 1 }).admissionIdentity().complete).toBe(false);
});

it("fails closed when an exclusion rule source is not a readable regular file", () => {
  const root = workspace(); mkdirSync(join(root, ".mermaideignore"));
  expect(new Exclusion({ workspace: root }).admissionIdentity().complete).toBe(false);
});
