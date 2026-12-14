// Task 4.1: the `.mermaide/` layout, schema validation with file and path, the resolution order
// with a fixture connector, the MCP and permission merges, and recompiling on request.
import { rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compilePolicy, decideByRules, type LayerInput } from "@mermaide/policy";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigService, type ConfigScope, type ConnectorLoad } from "../src/index.ts";
import { FixtureConnector, reported, tempDirs, writeTree, type Dirs } from "./support.ts";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function dirs(): Dirs {
  const made = tempDirs();
  cleanups.push(made.root);
  return made;
}

const steering = (inclusion = "always") => `---\ninclusion: ${inclusion}\n---\n# Rules\n`;
const hookFile = (trigger: string) => ({ version: "v1", hooks: [{ name: "lint", trigger, action: { type: "command", command: "npm run lint" } }] });

describe("the .mermaide/ layout", () => {
  it("loads every kind with its provenance", async () => {
    const { workspace, home, userDir } = dirs();
    const ws = path.join(workspace, ".mermaide");
    writeTree(ws, {
      "steering/tech.md": steering(),
      "steering/notes.txt": "not steering",
      "hooks/lint.json": hookFile("PostFileSave"),
      "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\n---\nYou review.\n",
      "commands/ship.md": "---\ndescription: Ship it\n---\nShip $ARGUMENTS\n",
      "skills/pdf/SKILL.md": "---\nname: pdf\ndescription: Work with PDF files\n---\nBody\n",
      "pearls/gh/PEARL.md": "---\nname: gh\ndescription: GitHub\nkeywords: [github]\n---\n",
      "specs/login/requirements.md": "# Requirements\n",
      "specs/login/tasks.md": "# Tasks\n",
      "settings/mcp.json": `{\n  "mcpServers": {\n    "github": { "command": "gh-mcp", "sandbox": true, "sandboxAllowHosts": ["api.github.com"] }\n  }\n}\n`,
      "permissions.yaml": "version: 1\nrules:\n  - { kind: shell, pattern: \"npm test*\", decision: allow }\n",
      "project.json": { version: 1 },
    });
    const service = new ConfigService({ workspace, userConfigDir: userDir, home });
    const config = await service.compile();
    expect(config.problems).toEqual([]);
    expect(config.effective.map((item) => item.id)).toEqual(["steering:tech", "spec:login", "hook:lint", "agent:reviewer", "skill:pdf", "pearl:gh", "mcp:github", "permission:workspace:mermaide", "command:ship"]);
    for (const item of config.effective) expect(item).toMatchObject({ scope: "workspace", source: { connector: "mermaide" } });
    expect(config.effective.find((item) => item.id === "steering:tech")).toMatchObject({ source: { path: path.join(ws, "steering", "tech.md") }, data: { inclusion: "always" } });
    expect(config.effective.find((item) => item.id === "spec:login")).toMatchObject({ source: { path: path.join(ws, "specs", "login") }, data: { name: "login", files: ["requirements.md", "tasks.md"] } });
    expect(config.mcpServers).toEqual([{ name: "github", scope: "workspace", source: { connector: "mermaide", path: path.join(ws, "settings", "mcp.json"), line: 3 }, config: { command: "gh-mcp", sandbox: true, sandboxAllowHosts: ["api.github.com"] }, overridden: [] }]);
    expect(config.permissionLayers).toEqual([{ source: "workspace", origin: "mermaide", file: path.join(ws, "permissions.yaml"), config: { version: 1, rules: [{ kind: "shell", pattern: "npm test*", decision: "allow" }] } }]);
    expect(config.roots).toEqual([
      { scope: "workspace", path: ws, present: true },
      { scope: "user", path: userDir, present: true },
    ]);
    // Relative paths with `/`, whatever the OS's separator.
    expect(config.files.map((file) => path.relative(ws, file.path).split(path.sep).join("/")).sort()).toEqual(["agents/reviewer.md", "commands/ship.md", "hooks/lint.json", "pearls/gh/PEARL.md", "permissions.yaml", "project.json", "settings/mcp.json", "skills/pdf/SKILL.md", "steering/tech.md"]);
  });

  it("reports schema and parse errors with the file and the path, and doesn't load those items", async () => {
    const { workspace, home, userDir } = dirs();
    const ws = path.join(workspace, ".mermaide");
    writeTree(ws, {
      "hooks/bad.json": hookFile("OnSave"),
      "hooks/broken.json": "{ \"version\": \"v1\",\n  \"hooks\": [\n",
      "steering/tech.md": "---\ninclusion: always\nfileMatchPattern: [\n---\nbody\n",
      "agents/nameless.md": "---\ndescription: No name\n---\n",
      "settings/mcp.json": { mcpServers: { both: { command: "x", url: "https://example.com" } } },
      "permissions.yaml": "version: 1\nrules:\n  - { kind: shell, pattern: \"make *\", decision: maybe }\n",
      "connectors.yaml": { version: 1, connectors: { nope: { mode: "read" } } },
    });
    writeTree(userDir, { "models.yaml": "version: 2\n" });
    const config = await new ConfigService({ workspace, userConfigDir: userDir, home }).compile();
    const byFile = (relative: string) => config.problems.filter((problem) => problem.file === path.join(ws, ...relative.split("/")));
    expect(byFile("hooks/bad.json")).toContainEqual(expect.objectContaining({ path: "/hooks/0/trigger", message: expect.stringMatching(/must be equal to one of the allowed values: PreToolUse, .*PostFileSave/), scope: "workspace", connector: "mermaide" }));
    expect(byFile("hooks/broken.json")).toEqual([expect.objectContaining({ path: "", message: expect.stringMatching(/^doesn't parse/) })]);
    expect(byFile("steering/tech.md")).toEqual([expect.objectContaining({ path: "", message: expect.stringMatching(/^doesn't parse/), line: expect.any(Number) })]);
    expect(byFile("agents/nameless.md")).toContainEqual(expect.objectContaining({ path: "", message: expect.stringMatching(/must have required property 'name'/) }));
    expect(byFile("settings/mcp.json")).toContainEqual(expect.objectContaining({ path: "/mcpServers/both", message: expect.stringMatching(/must match exactly one schema in oneOf/) }));
    expect(byFile("permissions.yaml")).toContainEqual(expect.objectContaining({ path: "/rules/0/decision", message: expect.stringMatching(/allowed values: allow, ask, deny/) }));
    expect(byFile("connectors.yaml")).toContainEqual(expect.objectContaining({ path: "/connectors", message: expect.stringMatching(/property name must be valid|must be equal to one of the allowed values/) }));
    expect(config.problems).toContainEqual(expect.objectContaining({ file: path.join(userDir, "models.yaml"), path: "/version", scope: "user" }));
    // None of the broken files' items are loaded; the broken permissions file is a broken layer.
    expect(config.effective).toEqual([]);
    expect(config.permissionLayers).toEqual([{ source: "workspace", origin: "mermaide", file: path.join(ws, "permissions.yaml"), error: expect.stringMatching(/\/rules\/0\/decision/) }]);
    const { policy } = compilePolicy(config.permissionLayers);
    expect(policy.layers[0]?.broken).toMatch(/decision/);
  });
});

/** A Kiro-like fixture connector with items in the workspace and the home folder. */
function kiroFixture(input: { readonly workspace: string; readonly home: string }) {
  const at = (root: string, scope: ConfigScope): ConnectorLoad => ({
    items: [
      reported({ kind: "steering", name: "tech", file: path.join(root, ".kiro", "steering", "tech.md"), data: { inclusion: "manual" }, connector: "kiro" }),
      reported({ kind: "steering", name: scope === "workspace" ? "kiro-only" : "kiro-user", file: path.join(root, ".kiro", "steering", "extra.md"), data: {}, connector: "kiro" }),
      reported({ kind: "mcp", name: "github", file: path.join(root, ".kiro", "settings", "mcp.json"), data: { command: `kiro-${scope}-github` }, connector: "kiro" }),
      reported({ kind: "hook", name: "broken", file: path.join(root, ".kiro", "hooks", "broken.kiro.hook"), data: { version: "v1", hooks: [] }, connector: "kiro" }),
    ],
    unmapped: [{ connector: "kiro", path: path.join(root, ".kiro", "hooks", "odd.kiro.hook"), reason: `the trigger "onPaste" has no Mermaide equivalent (${scope})` }],
  });
  return new FixtureConnector("kiro", new Map([[input.workspace, (scope: ConfigScope) => at(input.workspace, scope)], [input.home, (scope: ConfigScope) => at(input.home, scope)]]));
}

describe("resolution order", () => {
  it("workspace .mermaide, workspace connectors, user .mermaide, user connectors; losers are marked, unmapped items listed", async () => {
    const { workspace, home, userDir } = dirs();
    const ws = path.join(workspace, ".mermaide");
    writeTree(ws, { "steering/tech.md": steering() });
    writeTree(userDir, { "steering/tech.md": steering("manual"), "steering/kiro-only.md": steering(), "steering/kiro-user.md": steering(), "settings/mcp.json": { mcpServers: { github: { command: "user-github" }, slack: { url: "https://slack.example/mcp" } } } });
    const config = await new ConfigService({ workspace, userConfigDir: userDir, home, connectors: [kiroFixture({ workspace, home })] }).compile();
    const group = (id: string) => config.items.filter((item) => item.id === id).map((item) => ({ scope: item.scope, connector: item.source.connector, overriddenBy: item.overriddenBy }));
    const wsWinner = `mermaide:${path.join(ws, "steering", "tech.md")}`;
    expect(group("steering:tech")).toEqual([
      { scope: "workspace", connector: "mermaide", overriddenBy: undefined },
      { scope: "workspace", connector: "kiro", overriddenBy: wsWinner },
      { scope: "user", connector: "mermaide", overriddenBy: wsWinner },
      { scope: "user", connector: "kiro", overriddenBy: wsWinner },
    ]);
    // A workspace connector beats the user's .mermaide (workspace is more specific)…
    expect(group("steering:kiro-only").map((entry) => `${entry.scope}:${entry.connector}:${entry.overriddenBy === undefined}`)).toEqual(["workspace:kiro:true", "user:mermaide:false"]);
    // …and the user's .mermaide beats the user's connector.
    expect(group("steering:kiro-user").map((entry) => `${entry.scope}:${entry.connector}:${entry.overriddenBy === undefined}`)).toEqual(["user:mermaide:true", "user:kiro:false"]);
    // MCP merges per server name in the same order.
    expect(config.mcpServers.map((server) => [server.name, server.scope, server.source.connector, server.config, server.overridden.length])).toEqual([
      ["github", "workspace", "kiro", { command: "kiro-workspace-github" }, 2],
      ["slack", "user", "mermaide", { url: "https://slack.example/mcp" }, 0],
    ]);
    // A connector item that fails its schema is a problem, not an item; unmapped entries are listed for both scopes.
    expect(config.problems).toContainEqual(expect.objectContaining({ file: path.join(workspace, ".kiro", "hooks", "broken.kiro.hook"), path: "/hooks", connector: "kiro", scope: "workspace" }));
    expect(config.items.some((item) => item.id === "hook:broken")).toBe(false);
    // Sorted by connector and path: <root>/home sorts before <root>/workspace.
    expect(config.unmapped).toEqual([
      { connector: "kiro", path: path.join(home, ".kiro", "hooks", "odd.kiro.hook"), reason: 'the trigger "onPaste" has no Mermaide equivalent (user)' },
      { connector: "kiro", path: path.join(workspace, ".kiro", "hooks", "odd.kiro.hook"), reason: 'the trigger "onPaste" has no Mermaide equivalent (workspace)' },
    ]);
    expect(config.connectors).toEqual([
      { id: "kiro", scope: "workspace", root: workspace, detected: true, mode: "read", active: "read", loaded: true },
      { id: "kiro", scope: "user", root: home, detected: true, mode: "read", active: "read", loaded: true },
    ]);
  });

  it("connectors.yaml sets connector priority and turns a connector off", async () => {
    const { workspace, home, userDir } = dirs();
    const claude = new FixtureConnector("claude", new Map([[workspace, () => ({ items: [reported({ kind: "steering", name: "tech", file: path.join(workspace, "CLAUDE.md"), data: {}, connector: "claude" })], unmapped: [] })]]));
    const kiro = kiroFixture({ workspace, home });
    const service = new ConfigService({ workspace, userConfigDir: userDir, home, connectors: [kiro, claude] });
    expect((await service.compile()).effective.find((item) => item.id === "steering:tech")?.source.connector).toBe("kiro");
    writeTree(path.join(workspace, ".mermaide"), { "connectors.yaml": "version: 1\npriority: [claude]\n" });
    const reordered = await service.compile();
    expect(reordered.priority.slice(0, 2)).toEqual(["claude", "kiro"]);
    expect(reordered.effective.find((item) => item.id === "steering:tech")?.source.connector).toBe("claude");
    writeTree(path.join(workspace, ".mermaide"), { "connectors.yaml": "version: 1\nconnectors:\n  kiro: { mode: off }\n" });
    const off = await service.compile();
    expect(off.connectors.filter((state) => state.id === "kiro").map((state) => [state.scope, state.mode, state.loaded])).toEqual([["workspace", "off", false], ["user", "off", false]]);
    expect(off.items.some((item) => item.source.connector === "kiro")).toBe(false);
    expect(off.unmapped).toEqual([]);
  });
});

describe("permissions merge", () => {
  it("every file is a layer: connector files below .mermaide, the user's .mermaide on top, and a deny from any file survives", async () => {
    const { workspace, home, userDir } = dirs();
    writeTree(path.join(workspace, ".mermaide"), { "permissions.yaml": "version: 1\nrules:\n  - { kind: network, pattern: \"*.example.com\", decision: ask }\n" });
    writeTree(userDir, { "permissions.yaml": "version: 1\nrules:\n  - { kind: network, pattern: \"api.example.com\", decision: allow }\n" });
    const kiroPermissions = (root: string, rules: unknown[]) => reported({ kind: "permission", name: root === workspace ? "workspace" : "user", file: path.join(root, ".kiro", "permissions.yaml"), data: { version: 1, rules }, connector: "kiro" });
    const kiro = new FixtureConnector("kiro", new Map([
      [workspace, () => ({ items: [kiroPermissions(workspace, [{ kind: "network", pattern: "*", decision: "allow" }, { kind: "network", pattern: "evil.example.com", decision: "deny" }])], unmapped: [] })],
      [home, () => ({ items: [kiroPermissions(home, [{ kind: "network", pattern: "docs.example.com", decision: "allow" }])], unmapped: [] })],
    ]));
    const config = await new ConfigService({ workspace, userConfigDir: userDir, home, connectors: [kiro] }).compile();
    expect(config.permissionLayers.map((layer: LayerInput) => `${layer.source}:${layer.origin}`)).toEqual(["workspace:kiro", "user:kiro", "workspace:mermaide", "user:mermaide"]);
    const { policy, problems } = compilePolicy([{ source: "builtin", file: null, config: { version: 1 } }, ...config.permissionLayers]);
    expect(problems).toEqual([]);
    const decide = (host: string) => decideByRules(policy, "network", { kind: "name", value: host })?.decision;
    expect(decide("api.example.com")).toBe("allow"); // the user's .mermaide beats the workspace's ask
    expect(decide("docs.example.com")).toBe("ask"); // the workspace's .mermaide ask beats a connector's allow
    expect(decide("evil.example.com")).toBe("deny"); // the connector's deny survives every later layer
    expect(decide("registry.npmjs.org")).toBe("allow");
  });
});

describe("recompiling on request", () => {
  it("picks up changed files, reuses unchanged ones, and tells listeners when permissions change", async () => {
    const { workspace, home, userDir } = dirs();
    const file = path.join(workspace, ".mermaide", "permissions.yaml");
    writeTree(path.join(workspace, ".mermaide"), { "permissions.yaml": "version: 1\n", "steering/tech.md": steering() });
    const service = new ConfigService({ workspace, userConfigDir: userDir, home });
    const changes: (readonly LayerInput[])[] = [];
    service.onPermissionsChanged((layers) => changes.push(layers));
    const [first, second] = await Promise.all([service.compile(), service.compile()]);
    expect(second).toBe(first);
    expect((await service.compile()).effective).toEqual(first.effective);
    expect(changes).toEqual([]);
    writeFileSync(file, "version: 1\nrules:\n  - { kind: shell, pattern: \"make *\", decision: deny }\n");
    // Same second on coarse clocks: move the mtime so the cache sees the change.
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const updated = await service.compile();
    expect(updated.permissionLayers).toEqual([{ source: "workspace", origin: "mermaide", file, config: { version: 1, rules: [{ kind: "shell", pattern: "make *", decision: "deny" }] } }]);
    expect(changes).toEqual([updated.permissionLayers]);
    expect(service.last).toBe(updated);
  });
});
