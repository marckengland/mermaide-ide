// Task 4.2: the Kiro connector against the real Kiro layout (kiro-fixture.ts).
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentToolGroups, ConfigService, KiroConnector, KIRO_TOOL_ALIASES, matchesTool, type ConfigSnapshot } from "../src/index.ts";
import { kiroFixture, treeHashes } from "./kiro-fixture.ts";
import { tempDirs, writeTree, type Dirs } from "./support.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const service = (dirs: Dirs) => new ConfigService({ workspace: dirs.workspace, userConfigDir: dirs.userDir, home: dirs.home, connectors: [new KiroConnector()] });
const fromKiro = (config: ConfigSnapshot, scope: "workspace" | "user") => config.items.filter((item) => item.source.connector === "kiro" && item.scope === scope);

describe("the Kiro connector", () => {
  it("reads steering, specs, hooks, agents, skills, MCP servers, and permissions from the real Kiro layout, in place and read-only", async () => {
    const dirs = kiroFixture(cleanups);
    const kiro = path.join(dirs.workspace, ".kiro");
    const before = { workspace: treeHashes(kiro), home: treeHashes(path.join(dirs.home, ".kiro")) };
    const config = await service(dirs).compile();
    const ids = fromKiro(config, "workspace").map((item) => item.id).sort();
    expect(ids).toEqual(
      [
        "agent:reviewer",
        "agent:worker",
        "hook:check-on-stop",
        "hook:commit-after-task",
        "hook:guard-writes",
        "hook:lint-on-save",
        "hook:python-review",
        "hook:web-audit",
        "hook:write-guard",
        "mcp:docs",
        "mcp:motion",
        "permission:workspace:kiro",
        "skill:defuddle",
        "spec:mermaide-ide",
        "steering:tech-stack",
        "steering:typescript",
        "steering:verification",
      ].sort(),
    );
    const byId = (id: string) => fromKiro(config, "workspace").find((item) => item.id === id);
    // This repo's own spec folder, as Kiro wrote it.
    expect(byId("spec:mermaide-ide")).toMatchObject({ source: { path: path.join(kiro, "specs", "mermaide-ide") }, data: { name: "mermaide-ide", files: ["requirements.md", "design.md", "tasks.md"] } });
    expect(byId("steering:typescript")?.data).toEqual({ inclusion: "fileMatch", fileMatchPattern: ["**/*.ts", "**/*.tsx"] });
    expect(byId("mcp:docs")).toMatchObject({ source: { path: path.join(kiro, "settings", "mcp.json"), line: expect.any(Number) } });
    // This repo's own steering and agent-stop hook load as they are, with nothing unmapped.
    expect(byId("steering:verification")?.data).toEqual({ inclusion: "always" });
    expect(byId("hook:check-on-stop")).toMatchObject({ source: { path: path.join(kiro, "hooks", "check-on-stop.json") }, data: { version: "v1", hooks: [{ trigger: "Stop", action: { type: "command", command: "npm run check", timeout: 900 } }] } });
    expect(config.unmapped.filter((entry) => /check-on-stop|verification\.md/.test(entry.path))).toEqual([]);
    // The IDE hook format becomes v1 hooks.
    expect(byId("hook:commit-after-task")?.data).toEqual({ version: "v1", hooks: [{ name: "Commit after task completion", description: "Commits after each spec task.", trigger: "PostTaskExec", enabled: true, action: { type: "agent", prompt: "A spec task was just completed. Stage and commit." } }] });
    expect(byId("hook:python-review")?.data).toMatchObject({ hooks: [{ trigger: "PostFileSave", matcher: "^(?:.*/)?[^/]*\\.py$|^src/(?:.*/)?[^/]*\\.(?:ts|tsx)$", action: { type: "command", command: "ruff check" } }] });
    expect(byId("hook:write-guard")?.data).toMatchObject({ hooks: [{ trigger: "PreToolUse", matcher: "^(?:shell|write)$", enabled: false }] });
    // A Kiro CLI agent becomes agent front-matter; its tools become Mermaide tool groups.
    expect(byId("agent:worker")?.data).toEqual({ name: "worker", description: "A dispatched worker: does one work item's actual work.", tools: ["read", "write", "shell", "web", "mcp:kirocrew-cron"], mcpServers: { "kirocrew-cron": { command: "kirocrew", args: ["mcp-cron"] } } });
    // Kiro's permission rules, in Mermaide's format, are a policy layer below `.mermaide`'s; the deny is kept.
    expect(byId("permission:workspace:kiro")?.data).toEqual({
      version: 1,
      rules: [
        { kind: "shell", decision: "allow", pattern: "npm *" },
        { kind: "shell", decision: "allow", pattern: "git status *" },
        { kind: "shell", decision: "deny", pattern: "rm -rf *" },
        { kind: "read", decision: "allow", pattern: "/private/tmp/**" },
        { kind: "mcp", decision: "allow", pattern: "docs.search" },
      ],
    });
    expect(config.permissionLayers.filter((layer) => layer.origin === "kiro").map((layer) => [layer.source, layer.file, "error" in layer])).toEqual([["workspace", path.join(kiro, "settings", "permissions.yaml"), false]]);
    expect(fromKiro(config, "user").map((item) => item.id).sort()).toEqual(["hook:check-skills-first", "steering:principles-design"]);
    expect(config.problems.filter((problem) => problem.connector === "kiro")).toEqual([]);
    // Read in place never writes to either Kiro folder.
    expect({ workspace: treeHashes(kiro), home: treeHashes(path.join(dirs.home, ".kiro")) }).toEqual(before);
  });

  it("reports what it can't map, and never drops it silently", async () => {
    const dirs = kiroFixture(cleanups);
    const kiro = path.join(dirs.workspace, ".kiro");
    const config = await service(dirs).compile();
    const reasons = (file: string) => config.unmapped.filter((entry) => entry.path === file).map((entry) => entry.reason);
    expect(reasons(path.join(kiro, "hooks", "http-call-validation.kiro.hook"))).toEqual([expect.stringContaining('"userTriggered"')]);
    expect(reasons(path.join(kiro, "hooks", "web-audit.json"))).toEqual(['the hook "Audit web" matches tools Mermaide doesn\'t have: web_fetch, introspect']);
    expect(reasons(path.join(kiro, "hooks", "guard-writes.json"))).toEqual([]);
    expect(reasons(path.join(kiro, "agents", "worker.json")).sort()).toEqual(["fields Mermaide agents don't have: allowedTools, hooks, includeMcpJson, resources", "tools Mermaide doesn't have: introspect"]);
    expect(reasons(path.join(kiro, "settings", "permissions.yaml"))).toEqual(["rule 3 (web_search, allow) has no Mermaide equivalent", "rule 6 (skill, allow) has no Mermaide equivalent"]);
    expect(reasons(path.join(kiro, "settings", "cli.json"))).toEqual(["Kiro settings with no Mermaide equivalent"]);
    expect(reasons(path.join(kiro, "steering", "notes.txt"))).toEqual(["not a steering file (.md)"]);
    expect(reasons(path.join(dirs.home, ".kiro", "powers", "installed.json"))).toEqual([expect.stringContaining("Kiro powers (1) become pearls")]);
    // Kiro's own state (sessions) isn't config, so it isn't listed.
    expect(config.unmapped.some((entry) => entry.path.includes(`${path.sep}sessions${path.sep}`))).toBe(false);
  });

  it("maps Kiro tool names to Mermaide's, so hook matchers written for Kiro keep matching", () => {
    // `guard-writes.json` matches Kiro's fs_write and execute_bash: Mermaide's write and shell.
    expect(matchesTool({ matcher: "fs_write|execute_bash", tool: "write" })).toBe(true);
    expect(matchesTool({ matcher: "fs_write|execute_bash", tool: "shell" })).toBe(true);
    expect(matchesTool({ matcher: "fs_write|execute_bash", tool: "read" })).toBe(false);
    // Kiro IDE names, anchored.
    expect(matchesTool({ matcher: "^(strReplace|fsWrite)$", tool: "write" })).toBe(true);
    expect(matchesTool({ matcher: "^executeBash$", tool: "shell" })).toBe(true);
    expect(matchesTool({ matcher: "read_file|readCode", tool: "read" })).toBe(true);
    // Mermaide's own names still match, and a broken expression matches nothing.
    expect(matchesTool({ matcher: "^shell$", tool: "shell" })).toBe(true);
    expect(matchesTool({ matcher: "(", tool: "shell" })).toBe(false);
    expect(new KiroConnector().aliases).toBe(KIRO_TOOL_ALIASES);
    expect(KIRO_TOOL_ALIASES.fs_read).toEqual(["read", "ls", "grep"]);
    expect(KIRO_TOOL_ALIASES.web_fetch).toEqual([]);
    expect(agentToolGroups(["*"]).groups).toEqual(["read", "write", "shell", "web"]);
    expect(agentToolGroups(["@github/list_prs", "thinking"])).toEqual({ groups: ["mcp:github"], unmapped: ["thinking"] });
  });

  it("is overridden by the same item in .mermaide, which the UI shows", async () => {
    const dirs = kiroFixture(cleanups);
    writeTree(path.join(dirs.workspace, ".mermaide"), { "steering/tech-stack.md": "---\ninclusion: manual\n---\n# Ours\n" });
    const config = await service(dirs).compile();
    const tech = config.items.filter((item) => item.id === "steering:tech-stack");
    expect(tech.map((item) => [item.source.connector, item.overriddenBy])).toEqual([
      ["mermaide", undefined],
      ["kiro", `mermaide:${path.join(dirs.workspace, ".mermaide", "steering", "tech-stack.md")}`],
    ]);
  });

  it("reads CRLF files (a Windows checkout or editor) to the same items as LF ones", async () => {
    const dirs = kiroFixture(cleanups);
    const summary = (config: ConfigSnapshot) => ({
      items: config.items.map((item) => [item.id, item.scope, item.data]),
      permissions: config.permissionLayers.map((layer) => [layer.source, "error" in layer]),
      problems: config.problems,
      unmapped: config.unmapped,
    });
    const lf = summary(await service(dirs).compile());
    const toCrlf = (dir: string) => {
      for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        writeFileSync(file, readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n"));
      }
    };
    toCrlf(path.join(dirs.workspace, ".kiro"));
    toCrlf(path.join(dirs.home, ".kiro"));
    expect(readFileSync(path.join(dirs.workspace, ".kiro", "steering", "typescript.md"), "utf8")).toContain("---\r\n");
    expect(summary(await service(dirs).compile())).toEqual(lf);
  });
  it("isn't detected without Kiro config, and a broken permissions file is a broken layer", async () => {
    const dirs = tempDirs();
    cleanups.push(() => rmSync(dirs.root, { recursive: true, force: true }));
    writeTree(path.join(dirs.home, ".kiro"), { "logs/today.log": "x" });
    expect(await new KiroConnector().detect(dirs.home)).toBe(false);
    writeTree(path.join(dirs.workspace, ".kiro"), { "settings/permissions.yaml": "rules: [unclosed\n" });
    const config = await service(dirs).compile();
    expect(config.connectors.find((state) => state.scope === "workspace")).toMatchObject({ detected: true, loaded: true });
    expect(config.permissionLayers).toEqual([expect.objectContaining({ origin: "kiro", error: expect.stringContaining("doesn't parse") })]);
  });
});
