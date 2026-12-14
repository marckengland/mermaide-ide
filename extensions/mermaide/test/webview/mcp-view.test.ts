// Task 4.7 below the UI, against a real Core: the MCP view's model with real stdio servers (the
// mcp package's fixture) from the workspace's and the user's settings/mcp.json: servers grouped by
// scope with their status (connected with its tool count, failed with its error, disabled), the
// sandbox flag, tools as children, an entry that can't be used, the actions (disable, enable,
// reconnect, sign in refused for stdio), and the list loaded again on `mcp.status` events alone.
// Stage 3: the schema token meter (per-server tokens, the total, suggestions over the threshold,
// disabling from a suggestion) and adding a starter pack entry through the Core.
import { readFileSync, realpathSync } from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { describeNode, McpModel, serverActions, stateLabel, type McpNode } from "../../src/mcp/model.ts";
import { approvePendingConfig, startCore, until, type Cleanup } from "./support/live-core.ts";
import { ROSETTA, ROSETTA_WATCHER } from "../../../../core/packages/sandbox/test/support/rosetta.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** English l10n: `{0}`… replaced, as vscode.l10n.t does with no bundle. */
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

const FIXTURE = fileURLToPath(new URL("../../../../core/packages/mcp/test/fixtures/stdio-server.mjs", import.meta.url));
const fixture = (extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [FIXTURE], ...extra });
const WORKSPACE_MCP = JSON.stringify({
  mcpServers: {
    local: fixture({ autoApprove: ["echo"] }),
    off: fixture({ disabled: true }),
    broken: { command: process.execPath, args: ["-e", "process.stderr.write('boom: no database\\n'); process.exit(1)"] },
    ftp: { url: "ftp://example.com/mcp" },
  },
});

/** A home and a user config folder of their own, with one sandboxed user-scope server. */
function userDirs(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-home-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "config");
  mkdirSync(join(config, "settings"), { recursive: true });
  writeFileSync(join(config, "settings", "mcp.json"), JSON.stringify({ mcpServers: { boxed: fixture({ sandbox: true }) } }));
  return { HOME: dir, MERMAIDE_CONFIG_DIR: config };
}

function walk(model: McpModel): { readonly node: McpNode; readonly depth: number }[] {
  const out: { node: McpNode; depth: number }[] = [];
  const visit = (node: McpNode, depth: number) => {
    out.push({ node, depth });
    for (const child of model.children(node)) visit(child, depth + 1);
  };
  for (const root of model.roots()) visit(root, 0);
  return out;
}
const labels = (model: McpModel) => walk(model).map(({ node, depth }) => `${"  ".repeat(depth)}${describeNode(t, node).label}`);
const itemFor = (model: McpModel, name: string) => {
  const server = model.server(name);
  return server ? describeNode(t, { kind: "server", server }) : undefined;
};
const settled = (model: McpModel) => (model.list?.servers.length ?? 0) === 4 && (model.list?.servers ?? []).every((server) => server.state.kind !== "connecting");

describe("the MCP view", () => {
  it("shows servers by scope with status, tools, and the sandbox flag; its actions work; mcp.status events reload it", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    const core = await startCore(cleanups, { replies: [], env: userDirs(), files: { ".mermaide/settings/mcp.json": WORKSPACE_MCP } });
    const model = new McpModel({ call: (route, request) => core.bridge.call(route, request) });
    cleanups.push(() => model.dispose());
    // Only events load it again after this first load, so the waits below test the SSE path.
    cleanups.push(core.bridge.onEvent((event) => model.handle(event)));
    await model.refresh();
    expect(model.error).toBeUndefined();
    await until(() => settled(model), "the MCP servers to settle through mcp.status events");

    expect(labels(model)).toEqual(["Schema tokens", "Workspace", "  broken", "  local", "    echo", "    token", "    fail", "    exit", "  off", "User", "  boxed", "    echo", "    token", "    fail", "    exit", "Problems", "  ftp"]);
    expect(describeNode(t, { kind: "scope", scope: "workspace", servers: model.list?.servers.filter((server) => server.scope === "workspace") ?? [] })).toMatchObject({ description: "3 servers", collapsible: true });
    expect(itemFor(model, "local")).toMatchObject({ description: expect.stringMatching(/^connected · 4 tools · ~\d+ tokens$/), icon: "pass", contextValue: "mermaide.mcpServer;connected;stdio", collapsible: true, tooltip: expect.stringContaining("Auto-approved: echo") });
    expect(itemFor(model, "local")?.tooltip).toContain(join(".mermaide", "settings", "mcp.json"));
    expect(itemFor(model, "boxed")).toMatchObject({ description: expect.stringMatching(/^connected · 4 tools · ~\d+ tokens · sandboxed$/), contextValue: "mermaide.mcpServer;connected;stdio" });
    expect(itemFor(model, "off")).toMatchObject({ description: "disabled", icon: "circle-slash", contextValue: "mermaide.mcpServer;disabled;stdio", collapsible: false });
    const broken = itemFor(model, "broken");
    expect(broken).toMatchObject({ icon: "error", contextValue: "mermaide.mcpServer;failed;stdio", description: expect.stringMatching(/^failed: /) });
    expect(broken?.tooltip).toContain("boom: no database");
    const tool = walk(model).find(({ node }) => node.kind === "tool" && node.tool.name === "echo");
    expect(tool && describeNode(t, tool.node)).toMatchObject({ label: "echo", description: "Echo the text back.", contextValue: "mermaide.mcpTool" });
    expect(walk(model).find(({ node }) => node.kind === "problem")?.node).toMatchObject({ problem: { name: "ftp", message: expect.stringContaining("ftp:") } });

    // Disable and enable from the view: the list shows the result at once.
    const local = model.server("local");
    if (!local) throw new Error("local isn't listed");
    expect(serverActions(local)).toEqual({ enable: false, disable: true, reconnect: true, signIn: false });
    expect(await model.setEnabled(local, false)).toMatchObject({ ok: true });
    expect(itemFor(model, "local")).toMatchObject({ description: "disabled", contextValue: "mermaide.mcpServer;disabled;stdio" });
    expect(model.children({ kind: "server", server: model.server("local") ?? local })).toEqual([]);
    expect(await model.setEnabled(local, true)).toMatchObject({ ok: true });
    expect(model.server("local")?.state.kind).toBe("connected");
    expect(await model.reconnect(local)).toMatchObject({ ok: true });
    expect(itemFor(model, "local")?.description).toMatch(/^connected · 4 tools · ~\d+ tokens$/);
    // Sign-in is for remote servers; reconnecting a disabled one can't apply.
    expect(await model.signIn(local)).toMatchObject({ ok: false, error: { status: 400 } });
    const off = model.server("off");
    if (!off) throw new Error("off isn't listed");
    expect(await model.reconnect(off)).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await model.setEnabled({ name: "nope" }, true)).toMatchObject({ ok: false, error: { status: 404 } });

    // A change made elsewhere (another window, the palette): the event alone brings it in.
    expect(await core.bridge.call("enableMcpServer", { params: { name: "off" } })).toMatchObject({ ok: true });
    expect(await core.bridge.call("disableMcpServer", { params: { name: "boxed" } })).toMatchObject({ ok: true });
    await until(() => model.server("off")?.state.kind === "connected" && model.server("boxed")?.state.kind === "disabled", "mcp.status to reload the view");
    expect(itemFor(model, "off")?.description).toMatch(/^connected · 4 tools · ~\d+ tokens$/);
  }, 20_000);

  it("words each status, and offers sign-in only for enabled remote servers", () => {
    const base = { schemaTokens: 0, name: "remote", scope: "workspace" as const, source: { connector: "mermaide", path: "/ws/.mermaide/settings/mcp.json", line: 3 }, overridden: [], transport: "http" as const, sandboxed: false, autoApprove: [], enabled: true, enabledOverride: null, tools: [] };
    expect(stateLabel(t, { ...base, state: { kind: "needs_auth" } })).toBe("needs sign-in");
    expect(describeNode(t, { kind: "server", server: { ...base, state: { kind: "needs_auth" } } })).toMatchObject({ description: "needs sign-in · remote", icon: "key", contextValue: "mermaide.mcpServer;needs_auth;http" });
    expect(stateLabel(t, { ...base, state: { kind: "failed", error: "HTTP 500\nmore", at: "2026-09-28T12:00:00.000Z" } })).toBe("failed: HTTP 500");
    expect(serverActions({ ...base, state: { kind: "needs_auth" } })).toEqual({ enable: false, disable: true, reconnect: true, signIn: true });
    expect(serverActions({ ...base, enabled: false, state: { kind: "disabled" } })).toEqual({ enable: true, disable: false, reconnect: false, signIn: false });
  });

  it("meters schema tokens, suggests disabling unused servers over the threshold, and adds a starter server", async () => {
    const env = userDirs();
    const core = await startCore(cleanups, { replies: [], env, files: { ".mermaide/settings/mcp.json": JSON.stringify({ mcpServers: { local: fixture(), other: fixture() } }) } });
    let threshold: number | undefined;
    const model = new McpModel({ call: (route, request) => core.bridge.call(route, request), meterThreshold: () => threshold });
    cleanups.push(() => model.dispose());
    cleanups.push(core.bridge.onEvent((event) => model.handle(event)));
    await model.refresh();
    await until(() => ["local", "other", "boxed"].every((name) => model.server(name)?.state.kind === "connected"), "the MCP servers to connect");
    await model.refresh();
    const tokens = model.server("local")?.schemaTokens ?? 0;
    expect(tokens).toBeGreaterThan(0);
    expect(itemFor(model, "local")?.tooltip).toContain(`about ${tokens} tokens to every request`);
    // Under the default 8k: the meter shows the total, with nothing to suggest.
    const meter = model.meter;
    expect(meter).toMatchObject({ totalTokens: tokens * 3, thresholdTokens: 8000, overThreshold: false, suggestions: [] });
    const root = model.roots()[0];
    expect(root?.kind).toBe("meter");
    if (root?.kind !== "meter") throw new Error("no meter node");
    expect(describeNode(t, root)).toMatchObject({ label: "Schema tokens", description: `${tokens * 3} of 8000 tokens per request (approx.)`, icon: "dashboard", collapsible: false });
    // A lower threshold (the setting): every server is unused, so each is suggested.
    threshold = tokens;
    await model.refresh();
    expect(model.meter).toMatchObject({ overThreshold: true, thresholdTokens: tokens });
    const over = model.roots()[0];
    if (over?.kind !== "meter") throw new Error("no meter node");
    expect(describeNode(t, over)).toMatchObject({ icon: "warning", contextValue: "mermaide.mcpMeter;over", collapsible: true });
    const suggestions = model.children(over);
    expect(suggestions.map((node) => describeNode(t, node))).toEqual(
      ["boxed", "local", "other"].map((name) =>
        expect.objectContaining({ label: `Disable ${name}?`, description: `~${tokens} tokens · never used`, icon: "lightbulb", contextValue: "mermaide.mcpSuggestion", accessibilityLabel: expect.stringContaining(`disable ${name}`) }),
      ),
    );
    // Disabling from a suggestion (the menu runs mermaide.mcp.disable on its server).
    const suggested = suggestions[0];
    if (suggested?.kind !== "suggestion") throw new Error("no suggestion");
    const server = model.server(suggested.suggestion.name);
    if (!server) throw new Error("the suggested server isn't listed");
    expect(await model.setEnabled(server, false)).toMatchObject({ ok: true });
    await model.refresh();
    expect(model.meter?.totalTokens).toBe(tokens * 2);

    // The starter pack: GitHub into the user's settings/mcp.json. Its key isn't set, so it fails by name (no network).
    const starters = await model.starters();
    if (!starters.ok) throw new Error(starters.error.message);
    expect(starters.value.map((starter) => starter.id)).toEqual(["github", "playwright", "dbhub", "context7"]);
    const installed = await model.installStarter({ id: "github", scope: "user" });
    if (!installed.ok) throw new Error(installed.error.message);
    await approvePendingConfig(core);
    await model.refresh();
    // The Core reports the canonical path: the native realpath expands Windows 8.3 short names.
    const file = join(realpathSync.native(env.MERMAIDE_CONFIG_DIR ?? ""), "settings", "mcp.json");
    expect(installed.value).toEqual({ id: "github", scope: "user", path: file });
    expect(JSON.parse(readFileSync(file, "utf8")).mcpServers).toMatchObject({ boxed: expect.any(Object), github: { url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer $env:GITHUB_PERSONAL_ACCESS_TOKEN" } } });
    await until(() => model.server("github")?.state.kind === "failed", "the new server to show up through mcp.status");
    expect(itemFor(model, "github")?.tooltip).toContain("$env:GITHUB_PERSONAL_ACCESS_TOKEN");
    expect(await model.installStarter({ id: "github", scope: "user" })).toMatchObject({ ok: false, error: { status: 409 } });
    const again = await model.starters();
    expect(again.ok && again.value.find((starter) => starter.id === "github")?.installed).toEqual(["user"]);
  }, 20_000);
});
