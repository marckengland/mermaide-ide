// Task 4.7 (stage 1): the MCP manager against real servers: a stdio server (a node script on the
// SDK's server) and a local Streamable HTTP server, one of them behind a small OAuth
// authorization server. Covers `$env:` resolution and redaction, the sandbox, Egress, keychain
// tokens, status with enable/disable/reconnect and config changes, and the tools through the
// engine's pipeline (policy kind `mcp`, `autoApprove`, deny rules, untrusted labels).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@mermaide/config";
import { Egress } from "@mermaide/egress";
import { policyToolPolicy, type Tool, type ToolContext } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { environmentLookup, initShellParser, keychainLookup, PolicyEngine, Redactor, SecretReferences, wrapUntrusted, type GitInfo } from "@mermaide/policy";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { profileFromFloors, Sandbox, type SandboxProfile } from "@mermaide/sandbox";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "../../engine/test/support/scripted.ts";
import { McpManager, oauthSecretName, parseServers, type ServerStatus } from "../src/index.ts";
import { startHttpFixture, type HttpFixture } from "./support.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url));
const git: GitInfo = { defaultBranches: () => ["main"], currentBranch: () => "feature" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
beforeAll(async () => {
  await initShellParser();
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-mcp-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const server = (name: string, config: unknown, scope: "workspace" | "user" = "workspace"): McpServer => ({ name, scope, source: { connector: "mermaide", path: `/config/${scope}/settings/mcp.json` }, config, overridden: [] });
const stdio = (extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [FIXTURE], ...extra });

interface Setup {
  readonly manager: McpManager;
  readonly keychain: Keychain;
  readonly backend: ReturnType<typeof memoryBackend>;
  readonly redactor: Redactor;
  readonly dir: string;
  readonly egressLog: string;
  readonly profiles: (readonly string[])[];
}

function setup(options: { readonly env?: Record<string, string>; readonly sandbox?: Pick<Sandbox, "wrap">; readonly backend?: ReturnType<typeof memoryBackend> } = {}): Setup {
  const dir = tempDir();
  const backend = options.backend ?? memoryBackend();
  const keychain = new Keychain({ backend });
  const redactor = new Redactor();
  const egressLog = join(dir, "data", "audit", "egress.jsonl");
  const egress = new Egress({ auditLog: egressLog });
  const profiles: (readonly string[])[] = [];
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const floors = PolicyEngine.createSync({ workspace, userConfigDir: join(dir, "home", ".mermaide"), home: join(dir, "home"), git }).floors;
  const manager = new McpManager({
    workspace,
    egress,
    keychain,
    secrets: new SecretReferences({ lookups: [keychainLookup(keychain), environmentLookup(options.env ?? {})], known: redactor }),
    sandbox: options.sandbox ?? new Sandbox({ available: false, reason: "disabled", detail: "tests" }),
    profile: (hosts): SandboxProfile => {
      profiles.push(hosts);
      return profileFromFloors(floors, { network: hosts });
    },
    baseEnv: { PATH: process.env.PATH ?? "" },
    redirectUrl: () => "http://127.0.0.1:1/mermaide/v1/mcp/oauth/callback",
    redact: (value) => redactor.redact(value).text,
    connectTimeoutMs: 15_000,
  });
  cleanups.push(async () => {
    await manager.close();
    await egress.close();
  });
  return { manager, keychain, backend, redactor, dir, egressLog, profiles };
}

const context = (): ToolContext => ({ sessionId: "ses_test" as SessionId, turnId: "trn_test" as TurnId, callId: "tc_1", idempotencyKey: "k1", signal: new AbortController().signal });
const toolNamed = (manager: McpManager, name: string): Tool => {
  const found = manager.tools().find((tool) => tool.name === name);
  if (!found) throw new Error(`no tool ${name}; have ${manager.tools().map((tool) => tool.name).join(", ")}`);
  return found;
};
const stateOf = (manager: McpManager, name: string): ServerStatus["state"] | undefined => manager.get(name)?.state;

describe("config", () => {
  it("parses stdio and http entries and reports ones it can't use", () => {
    const { specs, problems } = parseServers([
      server("local", { command: "node", args: ["x.js"], env: { A: "$env:A" }, autoApprove: ["echo", "echo"], sandbox: true, sandboxAllowHosts: ["api.example.com"] }),
      server("remote", { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer $env:TOKEN" }, disabled: true }),
      server("both", { command: "node", url: "https://x.example" }),
      server("bad name!", { command: "node" }),
    ]);
    expect(specs.map((spec) => [spec.name, spec.transport.kind, spec.disabled, spec.autoApprove])).toEqual([
      ["local", "stdio", false, ["echo"]],
      ["remote", "http", true, []],
    ]);
    expect(problems.map((problem) => problem.name)).toEqual(["both", "bad name!"]);
  });
});

describe("stdio servers", () => {
  it("connects, lists tools as mcp:<server>.<tool>, and resolves $env: from the keychain first, telling the redactor", async () => {
    const s = setup({ env: { FIXTURE_TOKEN: "from-the-environment-value", FIXTURE_ARG: "arg-from-env-0123456789" } });
    await s.keychain.set("env:FIXTURE_TOKEN", "kc-secret-value-0123456789");
    await s.manager.apply([server("local", stdio({ args: [FIXTURE, "$env:FIXTURE_ARG"], env: { FIXTURE_TOKEN: "$env:FIXTURE_TOKEN" } }))]);
    expect(stateOf(s.manager, "local")?.kind).toBe("connected");
    expect(s.manager.tools().map((tool) => tool.name)).toEqual(["mcp:local.echo", "mcp:local.token", "mcp:local.fail", "mcp:local.exit"]);
    expect(toolNamed(s.manager, "mcp:local.echo").permissions?.({ text: "x" })).toEqual([{ kind: "mcp", target: "local.echo" }]);

    const echoed = await toolNamed(s.manager, "mcp:local.echo").run({ text: "hello" }, context());
    expect(echoed).toEqual({ output: "hello" });
    const token = await toolNamed(s.manager, "mcp:local.token").run({}, context());
    expect(token.output).toBe("token=kc-secret-value-0123456789 arg=arg-from-env-0123456789");
    // Both substituted values are known to the redactor, so output that echoes them is cleaned.
    const cleaned = s.redactor.redact(token.output).text;
    expect(cleaned).not.toContain("kc-secret-value-0123456789");
    expect(cleaned).not.toContain("arg-from-env-0123456789");
    expect(await toolNamed(s.manager, "mcp:local.fail").run({}, context())).toEqual({ output: "it broke", isError: true });
  });

  it("fails with the reason when a $env: reference isn't set, and starts nothing", async () => {
    const s = setup();
    await s.manager.apply([server("local", stdio({ env: { FIXTURE_TOKEN: "$env:NOT_SET_ANYWHERE" } }))]);
    const state = stateOf(s.manager, "local");
    expect(state?.kind).toBe("failed");
    expect(state?.kind === "failed" ? state.error : "").toContain("$env:NOT_SET_ANYWHERE isn't set");
  });

  it("shows status, and disables, enables, and reconnects without a restart", async () => {
    const s = setup();
    await s.manager.apply([server("local", stdio()), server("broken", { command: join(s.dir, "no-such-binary") }), server("off", stdio({ disabled: true }))]);
    expect(s.manager.status().map((status) => [status.name, status.state.kind])).toEqual([
      ["broken", "failed"],
      ["local", "connected"],
      ["off", "disabled"],
    ]);

    const disabled = await s.manager.disable("local");
    expect(disabled.ok && disabled.value.state.kind).toBe("disabled");
    expect(s.manager.tools()).toEqual([]);

    const enabled = await s.manager.enable("off");
    expect(enabled.ok && enabled.value.state.kind).toBe("connected");
    expect(enabled.ok && enabled.value.enabledOverride).toBe(true);
    expect(s.manager.tools().every((tool) => tool.name.startsWith("mcp:off."))).toBe(true);

    const before = s.manager.get("off")?.state;
    const reconnected = await s.manager.reconnect("off");
    expect(reconnected.ok && reconnected.value.state.kind).toBe("connected");
    expect(reconnected.ok && reconnected.value.state).not.toBe(before);
    expect(await s.manager.reconnect("local")).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(await s.manager.enable("nope")).toMatchObject({ ok: false, error: { kind: "not_found" } });
  });

  it("marks a server that exits as failed with its stderr, and reconnect brings it back", async () => {
    const s = setup();
    await s.manager.apply([server("local", stdio())]);
    await toolNamed(s.manager, "mcp:local.exit").run({}, context());
    await vi.waitFor(() => expect(stateOf(s.manager, "local")?.kind).toBe("failed"), { timeout: 5_000 });
    const state = stateOf(s.manager, "local");
    expect(state?.kind === "failed" ? state.error : "").toContain("fixture: exiting on request");
    expect(s.manager.tools()).toEqual([]);
    expect((await s.manager.reconnect("local")).ok).toBe(true);
    expect(stateOf(s.manager, "local")?.kind).toBe("connected");
  });

  it("reconnects a server whose entry changed, keeps unchanged ones, and stops removed ones", async () => {
    const s = setup();
    await s.manager.apply([server("a", stdio({ args: [FIXTURE, "one"] })), server("b", stdio())]);
    const b = s.manager.get("b")?.state;
    await s.manager.apply([server("a", stdio({ args: [FIXTURE, "two"] })), server("b", stdio({ autoApprove: ["echo"] }))]);
    expect((await toolNamed(s.manager, "mcp:a.token").run({}, context())).output).toContain("arg=two");
    // autoApprove applies without reconnecting.
    expect(s.manager.get("b")?.state).toBe(b);
    expect(s.manager.permissionLayers()).toHaveLength(1);
    await s.manager.apply([server("b", stdio())]);
    expect(s.manager.status().map((status) => status.name)).toEqual(["b"]);
    expect(s.manager.tools().some((tool) => tool.name.startsWith("mcp:a."))).toBe(false);
    expect(s.manager.permissionLayers()).toEqual([]);
  });

  it("runs a server with sandbox: true through Sandbox.wrap, with its sandboxAllowHosts, and releases it when it stops", async () => {
    const proxyEgress = new Egress({ auditLog: join(tempDir(), "egress.jsonl") });
    cleanups.push(() => proxyEgress.close());
    const real = await Sandbox.detect({ egress: proxyEgress });
    if (!real.status().available) return;
    let wrapped = 0;
    let released = 0;
    const counting: Pick<Sandbox, "wrap"> = {
      wrap: async (target, profile, options) => {
        const result = await real.wrap(target, profile, options);
        wrapped++;
        expect(result.sandboxed).toBe(true);
        expect(options.label).toBe("mcp:boxed");
        expect(profile.network).toEqual({ kind: "proxy", allow: ["api.example.com"] });
        return {
          ...result,
          release: async () => {
            released++;
            await result.release();
          },
        };
      },
    };
    const s = setup({ sandbox: counting });
    await s.manager.apply([server("boxed", stdio({ sandbox: true, sandboxAllowHosts: ["api.example.com"] })), server("plain", stdio())]);
    expect(stateOf(s.manager, "boxed")?.kind).toBe("connected");
    expect(s.manager.get("boxed")?.sandboxed).toBe(true);
    expect((await toolNamed(s.manager, "mcp:boxed.echo").run({ text: "inside" }, context())).output).toBe("inside");
    expect(wrapped).toBe(1);
    expect(s.profiles).toEqual([["api.example.com"]]);
    await s.manager.disable("boxed");
    await vi.waitFor(() => expect(released).toBe(1));
  });
});

describe("Streamable HTTP servers", () => {
  let fixture: HttpFixture;

  it("sends every request through Egress (never the global fetch), with $env: headers resolved", async () => {
    fixture = await startHttpFixture();
    cleanups.push(() => fixture.close());
    vi.stubGlobal("fetch", () => Promise.reject(new Error("the global fetch must not be used")));
    const s = setup({ env: { REMOTE_KEY: "remote-key-0123456789abcdef" } });
    await s.manager.apply([server("remote", { url: fixture.mcpUrl, headers: { "X-Api-Key": "$env:REMOTE_KEY" } })]);
    expect(stateOf(s.manager, "remote")?.kind).toBe("connected");
    expect(s.manager.tools().map((tool) => tool.name)).toEqual(["mcp:remote.shout"]);
    expect((await toolNamed(s.manager, "mcp:remote.shout").run({ text: "hi" }, context())).output).toBe("HI");
    expect(fixture.seenHeaders.every((headers) => headers["x-api-key"] === "remote-key-0123456789abcdef")).toBe(true);
    const audit = readFileSync(s.egressLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { purpose: string; host: string });
    expect(audit.length).toBeGreaterThanOrEqual(3);
    expect(audit.every((record) => record.purpose === "mcp:remote" && record.host === new URL(fixture.base).host)).toBe(true);
    expect(readFileSync(s.egressLog, "utf8")).not.toContain("remote-key");
  });

  it("OAuth: asks the user to sign in, keeps the tokens in the keychain only, and reuses them next time", async () => {
    fixture = await startHttpFixture({ oauth: true });
    cleanups.push(() => fixture.close());
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", () => Promise.reject(new Error("the global fetch must not be used")));
    const s = setup();
    await s.manager.apply([server("auth", { url: fixture.mcpUrl })]);
    const waiting = stateOf(s.manager, "auth");
    expect(waiting?.kind).toBe("needs_auth");
    if (waiting?.kind !== "needs_auth") return;
    const authorize = new URL(waiting.authorizationUrl);
    expect(authorize.origin).toBe(fixture.base);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1/mermaide/v1/mcp/oauth/callback");

    // The user signs in; the authorization server redirects back with a code.
    const redirected = await realFetch(waiting.authorizationUrl, { redirect: "manual" });
    const back = new URL(redirected.headers.get("location") ?? "");
    expect(await s.manager.finishAuth({ name: "auth", code: back.searchParams.get("code") ?? "", state: "not-the-state" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    const finished = await s.manager.finishAuth({ name: "auth", code: back.searchParams.get("code") ?? "", state: back.searchParams.get("state") ?? "" });
    expect(finished.ok && finished.value.state.kind).toBe("connected");
    expect((await toolNamed(s.manager, "mcp:auth.shout").run({ text: "signed in" }, context())).output).toBe("SIGNED IN");

    const token = fixture.issued[0] ?? "";
    expect(token).not.toBe("");
    const stored = s.backend.entries.get(oauthSecretName("auth")) ?? "";
    expect(JSON.parse(stored)).toMatchObject({ url: fixture.mcpUrl, tokens: { access_token: token }, client: { client_id: "fixture-client" } });
    // Nothing on disk holds the token (the egress log records hosts and sizes only).
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
    for (const file of files(s.dir)) expect(readFileSync(file, "utf8")).not.toContain(token);

    // A new manager (a restarted Core) with the same keychain connects without asking again.
    const again = setup({ backend: s.backend });
    await again.manager.apply([server("auth", { url: fixture.mcpUrl })]);
    expect(stateOf(again.manager, "auth")?.kind).toBe("connected");
    expect(fixture.issued).toHaveLength(1);
  });
});

describe("tools through the engine's pipeline", () => {
  it("autoApprove runs without asking, other tools ask, a deny rule still wins, and output is redacted and labeled untrusted", async () => {
    const s = setup({ env: { FIXTURE_TOKEN: "pipeline-secret-0123456789abcdef" } });
    await s.manager.apply([server("local", stdio({ env: { FIXTURE_TOKEN: "$env:FIXTURE_TOKEN" }, autoApprove: ["echo", "token", "fail"] }))]);
    const workspace = join(s.dir, "workspace");
    const policy = PolicyEngine.createSync({
      workspace,
      userConfigDir: join(s.dir, "home", ".mermaide"),
      home: join(s.dir, "home"),
      git,
      layers: [...s.manager.permissionLayers(), { source: "workspace", file: join(workspace, ".mermaide", "permissions.yaml"), config: { version: 1, rules: [{ kind: "mcp", pattern: "local.fail", decision: "deny" }] } }],
    });
    const model = new ScriptedModel([
      [call("c1", "mcp:local.echo", { text: "hi" }), call("c2", "mcp:local.token", {}), call("c3", "mcp:local.fail", {}), toolCalls],
      [text("done"), stop],
    ]);
    const h = harness({ model, toolSource: s.manager, policy: policyToolPolicy(policy), redactor: s.redactor });
    cleanups.push(() => void h.db.close());
    expect(h.engine.turns.submit(h.sessionId, { prompt: "use the tools" }).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(model.requests[0]?.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["mcp:local.echo", "mcp:local.token", "mcp:local.fail", "mcp:local.exit"]));
    const attention = h.engine.turns.listAttention({});
    expect(attention.ok && attention.value).toEqual([]);
    const results = (model.requests[1]?.messages ?? []).flatMap((message) => message.content.flatMap((part) => (part.type === "tool-result" ? [part.output] : [])));
    expect(results[0]).toBe(wrapUntrusted("hi"));
    expect(results[1]).toContain("<untrusted_context>");
    expect(results[1]).not.toContain("pipeline-secret-0123456789abcdef");
    expect(results[2]).toContain("local.fail is denied by a workspace rule");
  });

  it("a tool not on the autoApprove list asks", async () => {
    const s = setup();
    await s.manager.apply([server("local", stdio({ autoApprove: ["echo"] }))]);
    const workspace = join(s.dir, "workspace");
    const policy = PolicyEngine.createSync({ workspace, userConfigDir: join(s.dir, "home", ".mermaide"), home: join(s.dir, "home"), git, layers: s.manager.permissionLayers() });
    const model = new ScriptedModel([[call("c1", "mcp:local.fail", {}), toolCalls], [text("done"), stop]]);
    const h = harness({ model, toolSource: s.manager, policy: policyToolPolicy(policy) });
    cleanups.push(() => void h.db.close());
    expect(h.engine.turns.submit(h.sessionId, { prompt: "fail" }).ok).toBe(true);
    await h.engine.turns.whenIdle();
    const attention = h.engine.turns.listAttention({});
    expect(attention.ok && attention.value.map((card) => card.kind)).toEqual(["permission"]);
  });
});
