// Loading hooks (R5.1, R5.4): the real config compiler over real folders, the workspace's and
// the user's `.mermaide/hooks/*.json` and Kiro's `.kiro/hooks` (v1 JSON unchanged, `.kiro.hook`
// mapped), with schema problems, a matcher that isn't a regex, a user file the workspace's
// overrides, and Kiro tool names matching Mermaide's tools through the alias table.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { builtInConnectors, ConfigService } from "@mermaide/config";
import { NO_HOOK_CAUSE } from "@mermaide/engine";
import { afterAll, describe, expect, it } from "vitest";
import { compileHooks, HookEngine } from "../src/index.ts";
import { hookItem } from "./support.ts";

// Canonical (the native realpath expands Windows 8.3 short names), as the config compiler reports paths.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mermaide-hook-load-")));
const workspace = join(root, "ws");
const home = join(root, "home");
const userDir = join(home, ".mermaide");
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, content: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

const v1 = (hooks: unknown[]) => ({ version: "v1", hooks });
write(join(workspace, ".mermaide/hooks/lint.json"), v1([{ name: "Lint", trigger: "PostToolUse", matcher: "^write$", action: { type: "command", command: "npm run lint" } }]));
write(join(workspace, ".mermaide/hooks/bad.json"), v1([{ name: "Typo", trigger: "OnSave", action: { type: "command", command: "true" } }]));
write(join(workspace, ".mermaide/hooks/regex.json"), v1([
  { name: "Broken matcher", trigger: "PostFileSave", matcher: "(", action: { type: "command", command: "true" } },
  { name: "Fine", trigger: "PostFileSave", matcher: "\\.md$", action: { type: "agent", prompt: "Check the docs' links." } },
]));
write(join(userDir, "hooks/lint.json"), v1([{ name: "User lint", trigger: "PostToolUse", action: { type: "command", command: "echo user" } }]));
write(join(userDir, "hooks/greet.json"), v1([{ name: "Greet", trigger: "SessionStart", action: { type: "agent", prompt: "Say hello." } }, { name: "Off", trigger: "Stop", enabled: false, action: { type: "command", command: "true" } }]));
write(join(workspace, ".kiro/hooks/cli-gate.json"), v1([{ name: "Kiro gate", trigger: "PreToolUse", matcher: "fs_write|execute_bash", action: { type: "command", command: "./gate.sh" } }]));
write(join(workspace, ".kiro/hooks/format.kiro.hook"), { enabled: true, name: "Format TS", version: "1", when: { type: "fileEdited", patterns: ["src/**/*.ts"] }, then: { type: "askAgent", prompt: "Format the file." } });

const service = new ConfigService({ workspace, userConfigDir: userDir, home, connectors: builtInConnectors() });
const snapshot = await service.compile();
const engine = new HookEngine({ items: () => service.last?.effective ?? [], workspace, run: () => Promise.reject(new Error("not run here")), redact: (text) => text });
const byName = (name: string) => engine.hooks.find((hook) => hook.name === name);

describe("loading hooks", () => {
  it("loads workspace, user, and Kiro hooks, the workspace's file winning over the user's of the same name", () => {
    expect(engine.hooks.map((hook) => `${hook.scope}:${hook.origin}:${hook.name}`).sort()).toEqual(["user:mermaide:Greet", "workspace:kiro:Format TS", "workspace:kiro:Kiro gate", "workspace:mermaide:Fine", "workspace:mermaide:Lint"]);
    expect(byName("Lint")).toMatchObject({ id: "hook:lint/Lint", trigger: "PostToolUse", matcher: "^write$", action: { type: "command", command: "npm run lint" } });
  });

  it("leaves out disabled hooks", () => {
    expect(byName("Off")).toBeUndefined();
  });

  it("reports a file that fails the v1 schema as a config problem, with its path, and loads nothing from it", () => {
    expect(snapshot.problems).toContainEqual(expect.objectContaining({ file: join(workspace, ".mermaide/hooks/bad.json"), path: "/hooks/0/trigger" }));
    expect(byName("Typo")).toBeUndefined();
  });

  it("reports a matcher that isn't a regular expression and still loads the file's other hooks", () => {
    expect(engine.problems).toEqual([{ file: join(workspace, ".mermaide/hooks/regex.json"), path: "/hooks/0/matcher", message: expect.stringContaining("isn't a regular expression") }]);
    expect(byName("Broken matcher")).toBeUndefined();
    expect(byName("Fine")).toBeDefined();
  });

  it("matches a Kiro hook's tool names against Mermaide's tools through the alias table", () => {
    const pre = (toolName: string) => engine.matching({ trigger: "PreToolUse", sessionId: null, cause: NO_HOOK_CAUSE, toolName }).map((hook) => hook.name);
    expect(pre("write")).toEqual(["Kiro gate"]);
    expect(pre("shell")).toEqual(["Kiro gate"]);
    expect(pre("read")).toEqual([]);
  });

  it("maps a Kiro IDE file hook's patterns to a path matcher, tested against the workspace-relative path", () => {
    const saved = (filePath: string) => engine.matching({ trigger: "PostFileSave", sessionId: null, cause: NO_HOOK_CAUSE, filePath }).map((hook) => hook.name);
    expect(saved("src/app/main.ts")).toEqual(["Format TS"]);
    expect(saved(join(workspace, "src/app/main.ts"))).toEqual(["Format TS"]);
    expect(saved("docs/guide.md")).toEqual(["Fine"]);
    expect(saved("docs/guide.txt")).toEqual([]);
  });

  it("follows config edits once the config recompiles", async () => {
    write(join(workspace, ".mermaide/hooks/lint.json"), v1([{ name: "Lint", trigger: "PostToolUse", enabled: false, action: { type: "command", command: "npm run lint" } }]));
    write(join(workspace, ".mermaide/hooks/test.json"), v1([{ name: "Test", trigger: "Stop", action: { type: "command", command: "npm test" } }]));
    await service.compile();
    expect(byName("Lint")).toBeUndefined();
    // The user's lint.json is still overridden by the workspace's (now disabled) file.
    expect(byName("User lint")).toBeUndefined();
    expect(byName("Test")).toMatchObject({ trigger: "Stop" });
  });
});

describe("CRLF hook files", () => {
  it("loads Mermaide v1 hook files and Kiro .kiro.hook files written with CRLF", async () => {
    const ws = join(root, "crlf-ws");
    const crlf = (value: unknown) => JSON.stringify(value, null, 2).replace(/\n/g, "\r\n").concat("\r\n");
    write(join(ws, ".mermaide/hooks/lint.json"), crlf(v1([{ name: "Lint", trigger: "PostToolUse", matcher: "^write$", action: { type: "command", command: "npm run lint" } }])));
    write(join(ws, ".kiro/hooks/format.kiro.hook"), crlf({ enabled: true, name: "Format TS", version: "1", when: { type: "fileEdited", patterns: ["src/**/*.ts"] }, then: { type: "askAgent", prompt: "Format the file." } }));
    const crlfService = new ConfigService({ workspace: ws, userConfigDir: join(root, "crlf-home", ".mermaide"), home: join(root, "crlf-home"), connectors: builtInConnectors() });
    const compiled = await crlfService.compile();
    const crlfEngine = new HookEngine({ items: () => crlfService.last?.effective ?? [], workspace: ws, run: () => Promise.reject(new Error("not run here")), redact: (text) => text });
    expect(compiled.problems).toEqual([]);
    expect(crlfEngine.problems).toEqual([]);
    expect(crlfEngine.hooks.map((hook) => [hook.origin, hook.name, hook.trigger, hook.matcher])).toEqual(
      expect.arrayContaining([
        ["mermaide", "Lint", "PostToolUse", "^write$"],
        ["kiro", "Format TS", "PostFileSave", expect.any(String)],
      ]),
    );
    expect(crlfEngine.matching({ trigger: "PostFileSave", sessionId: null, cause: NO_HOOK_CAUSE, filePath: "src/app/main.ts" }).map((hook) => hook.name)).toEqual(["Format TS"]);
  });
});
describe("compiling hook items", () => {
  it("gives repeated names stable, distinct ids and reports entries that don't parse", () => {
    const compiled = compileHooks([hookItem("pair", [{ name: "Same", trigger: "Stop", action: { type: "agent", prompt: "a" } }, { name: "Same", trigger: "Stop", action: { type: "agent", prompt: "b" } }, { name: "No action", trigger: "Stop" }]), { ...hookItem("old", []), data: { version: "v0" } }]);
    expect(compiled.hooks.map((hook) => hook.id)).toEqual(["hook:pair/Same", "hook:pair/Same#2"]);
    expect(compiled.problems).toEqual([
      { file: "/ws/.mermaide/hooks/pair.json", path: "/hooks/2", message: expect.stringContaining("action") },
      { file: "/ws/.mermaide/hooks/old.json", path: "", message: expect.stringContaining("not a v1 hook file") },
    ]);
  });
});
