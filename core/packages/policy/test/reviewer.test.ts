import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as policy from "../src/index.ts";
import { fixture } from "./support.ts";

const config = (reviewer: unknown = { enabled: true, kinds: ["read", "write", "shell"] }, rules: unknown[] = []) => ({ version: 1, reviewer, defaults: { read: "ask", write: "ask", shell: "ask" }, rules });
const ask = (kind: string, pattern: string) => ({ kind, pattern, decision: "ask" });
const fileInput = (name: "read" | "write" | "edit", target: string) => ({ name, effect: name === "read" ? "read-only" : "idempotent", args: name === "read" ? { path: target } : name === "write" ? { path: target, content: "hello" } : { path: target, oldText: "old", newText: "new" }, actions: name === "read" ? [{ kind: "read" as const, target }] : [{ kind: "read" as const, target }, { kind: "write" as const, target }] });
const shellInput = (command: string) => ({ name: "shell", effect: "side-effect", args: { command }, actions: [{ kind: "shell" as const, target: command }] });

describe("reviewer settings", () => {
  it("keeps review disabled without an explicit native opt-in and kinds", () => {
    expect(policy.reviewerSettings(policy.compilePolicy([]).policy)).toMatchObject({ enabled: false, kinds: [], maxDenials: 3 });
    expect(policy.reviewerSettings(policy.compilePolicy([{ source: "workspace", file: null, config: config({ enabled: true }) }]).policy)).toMatchObject({ enabled: true, kinds: [], maxDenials: 3 });
  });

  it("merges only explicit native fields with user precedence", () => {
    const compiled = policy.compilePolicy([
      { source: "user", file: null, config: config({ kinds: ["read"] }) },
      { source: "workspace", file: null, config: config({ enabled: true, kinds: ["write"], maxDenials: 7 }) },
      { source: "user", origin: "connector", file: null, config: config({ enabled: false, maxDenials: 99 }) },
    ]).policy;
    expect(policy.reviewerSettings(compiled)).toMatchObject({ enabled: true, kinds: ["read"], maxDenials: 7 });
    expect(policy.reviewerSettings(policy.compilePolicy([{ source: "user", origin: "connector", file: null, config: config() }]).policy).enabled).toBe(false);
    const disabled = policy.withLayer(compiled, policy.compileLayer({ source: "user", file: null, config: config({ enabled: false }) }).layer);
    expect(policy.reviewerSettings(disabled).enabled).toBe(false);
  });

  it("disables review for a broken layer and binds identity to rules and settings", () => {
    const base = [{ source: "workspace" as const, file: null, config: config() }];
    const first = policy.reviewerSettings(policy.compilePolicy(base).policy);
    expect(first.identity).toMatch(/^[a-f0-9]{64}$/);
    expect(policy.reviewerSettings(policy.compilePolicy(base).policy).identity).toBe(first.identity);
    expect(policy.reviewerSettings(policy.compilePolicy([{ source: "workspace", file: null, config: config({ enabled: true, kinds: ["read"] }) }]).policy).identity).not.toBe(first.identity);
    expect(policy.reviewerSettings(policy.compilePolicy([{ source: "workspace", file: null, config: config(undefined, [ask("read", "src/*")]) }]).policy).identity).not.toBe(first.identity);
    expect(policy.reviewerSettings(policy.compilePolicy([...base, { source: "user", file: null, error: "bad YAML" }]).policy).enabled).toBe(false);
  });
});

describe("reviewer eligibility", () => {
  it("admits regular workspace reads and ordinary source writes and binds file state", async () => {
    const f = await fixture({ workspace: config() });
    writeFileSync(path.join(f.workspace, "main.ts"), "old");
    const first = policy.reviewerEligibility(f.engine, fileInput("read", "main.ts"));
    expect(first).toMatchObject({ eligible: true, identity: policy.reviewerSettings(f.engine.policy).identity });
    expect(first.actionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(policy.reviewerEligibility(f.engine, fileInput("edit", "main.ts")).eligible).toBe(true);
    expect(policy.reviewerEligibility(f.engine, fileInput("write", "new.ts")).eligible).toBe(true);
    writeFileSync(path.join(f.workspace, "main.ts"), "changed");
    expect(policy.reviewerEligibility(f.engine, fileInput("read", "main.ts")).actionHash).not.toBe(first.actionHash);
  });

  it("requires an enabled kind for every action that asks", async () => {
    const f = await fixture({ workspace: config({ enabled: true, kinds: ["write"] }) });
    writeFileSync(path.join(f.workspace, "main.ts"), "old");
    expect(policy.reviewerEligibility(f.engine, fileInput("edit", "main.ts")).eligible).toBe(false);
    f.engine.setLayers([{ source: "workspace", file: null, config: { ...config({ enabled: true, kinds: ["write"] }), defaults: { read: "allow", write: "ask" } } }]);
    expect(policy.reviewerEligibility(f.engine, fileInput("edit", "main.ts")).eligible).toBe(true);
  });

  it("refuses denies, broken config, absent actions, external and unknown effects", async () => {
    const f = await fixture({ workspace: config(undefined, [{ kind: "read", pattern: "denied.ts", decision: "deny" }]) });
    writeFileSync(path.join(f.workspace, "denied.ts"), "old");
    expect(policy.reviewerEligibility(f.engine, fileInput("read", "denied.ts")).eligible).toBe(false);
    expect(policy.reviewerEligibility(f.engine, { ...fileInput("write", "new.ts"), actions: undefined }).eligible).toBe(false);
    expect(policy.reviewerEligibility(f.engine, { ...fileInput("write", "new.ts"), effect: "unknown" }).eligible).toBe(false);
    expect(policy.reviewerEligibility(f.engine, { name: "mcp_read", effect: "read-only", args: {}, actions: [{ kind: "mcp", target: "server.read" }] }).eligible).toBe(false);
    expect(policy.reviewerEligibility(f.engine, { ...fileInput("write", "new.ts"), actions: [{ kind: "external_directory", target: f.home }] }).eligible).toBe(false);
    f.engine.setLayers([{ source: "workspace", file: null, config: config() }, { source: "user", file: null, error: "bad YAML" }]);
    expect(policy.reviewerEligibility(f.engine, fileInput("write", "new.ts")).eligible).toBe(false);
  });

  it.each([".env", ".env.local", ".git/config", ".mermaide/settings.yaml", ".kiro/settings.json", ".vscode/tasks.json", ".github/workflows/test.yaml", "node_modules/pkg/index.js", ".ssh/id_rsa", "credentials.json", "AGENTS.md", "nested/CLAUDE.md", "SKILL.md", "package.json", "package-lock.json", "Makefile", "vite.config.ts", "scripts/build.sh"])("retains human approval for protected path %s", async (target) => {
    const f = await fixture({ workspace: config(undefined, [ask("read", "*"), ask("write", "*")]) });
    const absolute = path.join(f.workspace, target);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, "text");
    expect(policy.reviewerEligibility(f.engine, fileInput("read", target)).eligible).toBe(false);
    expect(policy.reviewerEligibility(f.engine, fileInput("write", target)).eligible).toBe(false);
  });

  it("refuses symlinked, outside, executable and nonregular file targets", async () => {
    const f = await fixture({ workspace: config() });
    writeFileSync(path.join(f.workspace, "main.ts"), "old");
    symlinkSync(path.join(f.workspace, "main.ts"), path.join(f.workspace, "alias.ts"));
    symlinkSync(f.home, path.join(f.workspace, "outside"));
    mkdirSync(path.join(f.workspace, "directory"));
    chmodSync(path.join(f.workspace, "main.ts"), 0o755);
    for (const target of ["alias.ts", "outside/new.ts", "../escape.ts", "main.ts", "directory"]) expect(policy.reviewerEligibility(f.engine, fileInput("write", target)).eligible, target).toBe(false);
  });

  it("retains human-only shell asks and refuses complex or unknown commands", async () => {
    const f = await fixture({ workspace: config(undefined, [ask("shell", "*")]) });
    writeFileSync(path.join(f.workspace, "main.ts"), "old");
    for (const command of ["pwd", "cat main.ts", "head -n 1 main.ts"]) {
      expect(f.engine.evaluate({ kind: "shell", target: command })).toMatchObject({ decision: "ask", suggestions: [] });
      expect(policy.reviewerEligibility(f.engine, shellInput(command)).eligible, command).toBe(false);
    }
    for (const command of ["npm test", "rm main.ts", "pwd && pwd", "(pwd)", "pwd;", "cat $(pwd)/main.ts", "bash -c 'pwd'", "eval pwd", "X=x pwd", "pwd > out.txt", "cat .env", "cat ../outside", "cat *", "cat main.ts &"]) expect(policy.reviewerEligibility(f.engine, shellInput(command)).eligible, command).toBe(false);
  });

  it("refuses tainted asks even when a broad shell rule provides a suggestion", async () => {
    const f = await fixture({ workspace: config(undefined, [ask("shell", "*")]) });
    const untrusted = policy.extractUntrustedContext(policy.wrapUntrusted("--help"));
    expect(policy.reviewerEligibility(f.engine, { ...shellInput("uname --help"), untrusted }).eligible).toBe(false);
  });
});
