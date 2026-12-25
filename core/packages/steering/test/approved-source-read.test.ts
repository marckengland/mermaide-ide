import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ConfigItem } from "@mermaide/config";
import type { PromptInput } from "@mermaide/engine";
import { SessionId } from "@mermaide/protocol";
import { SteeringEngine } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const input: PromptInput = { sessionId: SessionId.parse("ses_00000000000000000000000000"), turnId: null, agent: { name: "build", description: "Test", system: "System", tools: "all" }, prompt: "Continue", files: [], folders: [], tools: new Set(["steering_load"]) };
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "approved-steering-"))); roots.push(root);
  mkdirSync(path.join(root, ".mermaide/steering"), { recursive: true });
  const steering = path.join(root, ".mermaide/steering/rules.md"), agents = path.join(root, "AGENTS.md");
  const approved = "---\ninclusion: always\n---\nApproved rules.\n";
  writeFileSync(steering, approved); writeFileSync(agents, "Approved agents.\n");
  const items: ConfigItem[] = [{ kind: "steering", id: "steering:rules", scope: "workspace", source: { connector: "mermaide", path: steering }, data: { inclusion: "always" } }, { kind: "instructions", id: "instructions:AGENTS.md", scope: "workspace", source: { connector: "agents-md", path: agents }, data: { dir: "", depth: 0 } }];
  const hashes = new Map([[steering, hash(approved)], [agents, hash("Approved agents.\n")]]);
  return { root, steering, agents, items, hashes };
}

it("rejects steering and AGENTS bytes changed after the admitted item list was captured", () => {
  const f = fixture();
  const engine = new SteeringEngine({ workspace: f.root, items: () => { writeFileSync(f.steering, "Unchecked replacement rules."); writeFileSync(f.agents, "Unchecked agent instructions."); return f.items; }, approvedHash: (item) => f.hashes.get(item.source.path), readAccess: () => ({ allowed: true }) });
  const result = engine.sections(input);
  expect(result.sections).toHaveLength(0);
  expect(result.problems.join(" ")).toMatch(/approval|approved/i);
  expect(result.problems.join(" ")).toContain("AGENTS.md");
  expect(engine.load("rules").ok).toBe(false);
});

it("checks exact bytes even if a changed file retains its approved size and timestamp", () => {
  const f = fixture();
  const engine = new SteeringEngine({ workspace: f.root, items: () => f.items, approvedHash: (item) => f.hashes.get(item.source.path), readAccess: () => ({ allowed: true }) });
  expect(engine.sections(input).sections).toHaveLength(2);
  expect(engine.load("rules")).toMatchObject({ ok: true });
  const prior = statSync(f.steering); const changed = "---\ninclusion: always\n---\nUnproven rules.\n";
  writeFileSync(f.steering, changed); utimesSync(f.steering, prior.atime, prior.mtime);
  expect(statSync(f.steering).size).toBe(prior.size);
  expect(engine.load("rules").ok).toBe(false);
});

it("fails closed for revoked approval and hashes CRLF before normalizing its prompt text", () => {
  const f = fixture(); const content = "---\r\ninclusion: always\r\n---\r\nApproved CRLF.\r\n";
  writeFileSync(f.steering, content); f.hashes.set(f.steering, hash(content));
  const engine = new SteeringEngine({ workspace: f.root, items: () => f.items, approvedHash: (item) => f.hashes.get(item.source.path), readAccess: () => ({ allowed: true }) });
  const loaded = engine.load("rules"); expect(loaded.ok && loaded.text).toContain("Approved CRLF."); if (loaded.ok) expect(loaded.text).not.toContain("\r");
  f.hashes.clear(); expect(engine.sections(input).sections).toHaveLength(0); expect(engine.load("rules").ok).toBe(false);
});

it("does not follow a source symlink swapped in after approval, even to matching text", () => {
  const f = fixture(); const other = path.join(f.root, "other.md"); writeFileSync(other, "---\ninclusion: always\n---\nApproved rules.\n"); rmSync(f.steering); symlinkSync(other, f.steering);
  const engine = new SteeringEngine({ workspace: f.root, items: () => f.items, approvedHash: (item) => f.hashes.get(item.source.path), readAccess: () => ({ allowed: true }) });
  expect(engine.load("rules").ok).toBe(false);
});

it("checks always steering once at each prompt read and keeps inventory admission separate", () => {
  const f = fixture();
  let listings = 0;
  let approvals = 0;
  let allowed = true;
  const engine = new SteeringEngine({
    workspace: f.root,
    items: (select) => f.items.filter((item) => {
      if (select && !select(item)) return false;
      if (item.source.path === f.steering) listings++;
      return f.hashes.has(item.source.path);
    }),
    alwaysCandidates: () => f.items,
    approvedHash: (item) => {
      if (item.source.path === f.steering) approvals++;
      return f.hashes.get(item.source.path);
    },
    readAccess: (file) => file === f.steering && !allowed
      ? { allowed: false, reason: "Denied by the fixture read policy." }
      : { allowed: true },
  });
  expect(engine.sections(input).sections.map((section) => section.slot)).toEqual(["steering-always", "agents-md"]);
  expect({ listings, approvals }).toEqual({ listings: 0, approvals: 1 });
  expect(engine.list().map((file) => file.name)).toEqual(["rules"]);
  expect({ listings, approvals }).toEqual({ listings: 1, approvals: 1 });

  allowed = false;
  const denied = engine.sections(input);
  expect(denied.sections.map((section) => section.slot)).toEqual(["agents-md"]);
  expect(denied.problems).toEqual(["steering rules: The approved source is no longer admitted for reading."]);

  allowed = true;
  f.hashes.delete(f.steering);
  const revoked = engine.sections(input);
  expect(revoked.sections.map((section) => section.slot)).toEqual(["agents-md"]);
  expect(revoked.problems).toEqual([]);
  expect({ listings, approvals }).toEqual({ listings: 1, approvals: 3 });
});

it("still verifies exact always steering bytes after the approval proof", () => {
  const f = fixture();
  const engine = new SteeringEngine({
    workspace: f.root,
    items: (select) => f.items.filter((item) => select?.(item) ?? true),
    alwaysCandidates: () => f.items,
    approvedHash: (item) => {
      if (item.source.path === f.steering) {
        const before = statSync(f.steering);
        writeFileSync(f.steering, "---\ninclusion: always\n---\nUnproven rules.\n");
        utimesSync(f.steering, before.atime, before.mtime);
      }
      return f.hashes.get(item.source.path);
    },
    readAccess: () => ({ allowed: true }),
  });
  const result = engine.sections(input);
  expect(result.sections.map((section) => section.slot)).toEqual(["agents-md"]);
  expect(result.problems).toEqual(["steering rules: The source content no longer matches its approval."]);
});
