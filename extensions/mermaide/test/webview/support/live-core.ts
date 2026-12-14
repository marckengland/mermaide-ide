// Test support: a real Core process behind the real bridge, relay, chat store, and ChatSync,
// with a fake Chat Completions server for the model, and chat webviews made of the real
// webview code (connectHost and the mirror) with messages structured-cloned the way
// postMessage does.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApplySkillUpdateResult, SkillInventory, SkillUpdatePlan, type HostToWebview, type RouteId, type SessionId } from "@mermaide/protocol";
import { CoreBridge } from "../../../src/bridge/bridge.ts";
import type { WebviewPort, WebviewRelay } from "../../../src/bridge/relay.ts";
import { ChatComposer, type ComposerPorts } from "../../../src/chat/composer.ts";
import { ChatStore } from "../../../src/chat/store.ts";
import { ChatSync } from "../../../src/chat/sync.ts";
import { CHAT_ROUTES } from "../../../src/chat/routes.ts";
import { createChatMirror, type ChatMirror } from "../../../webview/chat/mirror.ts";
import { connectHost, type HostChannel } from "../../../webview/shared/host.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", "core", "packages", "cli", "src", "main.ts");

export type Cleanup = () => Promise<void> | void;

export const until = async (check: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

export interface View {
  readonly port: WebviewPort;
  readonly mirror: ChatMirror;
  readonly host: HostChannel;
  readonly sent: unknown[];
  /** While false the view drops what the host sends (a hidden view), so it misses patches. */
  receiving: boolean;
  select(sessionId: SessionId): void;
}

/** A chat webview: the real webview host channel and mirror, attached to the real relay and ChatSync. */
export function openView(cleanups: Cleanup[], relay: WebviewRelay, sync: ChatSync, visible = () => true): View {
  const target = new EventTarget();
  const sent: unknown[] = [];
  const link = { receiving: true };
  const port: WebviewPort = {
    postMessage: (message: HostToWebview) => {
      if (link.receiving) queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data: structuredClone(message) })));
      return true;
    },
  };
  cleanups.push(relay.attach(port, { routes: new Set<RouteId>(CHAT_ROUTES), chat: sync }));
  cleanups.push(sync.attach(port, { visible }));
  const host = connectHost(
    {
      postMessage: (message) => {
        sent.push(message);
        relay.receive(port, structuredClone(message));
      },
    },
    target,
  );
  const mirror = createChatMirror(host);
  cleanups.push(() => mirror.dispose());
  return {
    port,
    mirror,
    host,
    sent,
    get receiving() {
      return link.receiving;
    },
    set receiving(value: boolean) {
      link.receiving = value;
    },
    select: (sessionId) => host.chat({ type: "chat.select", sessionId }),
  };
}

const chunk = (delta: Record<string, unknown> | null, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: delta ?? {}, finish_reason: finish }] });

/** One streamed reply: text pieces (and optional thinking) sent with a pause between them. */
export interface FakeReply {
  readonly pieces: readonly string[];
  readonly reasoning?: readonly string[];
  readonly pauseMs?: number;
  /** Tool calls after the text; the reply then finishes with `tool_calls`. */
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly args: unknown }[];
}

/**
 * A fake Chat Completions server. Each request gets the next reply from `replies` (the last one
 * repeats), and every request body is kept, so tests can check what reached the model.
 */
export async function fakeModel(cleanups: Cleanup[], replies: readonly FakeReply[]): Promise<{ readonly port: number; readonly bodies: unknown[] }> {
  const bodies: unknown[] = [];
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (data: Buffer) => (text += data.toString("utf8")));
    req.on("end", async () => {
      try {
        bodies.push(JSON.parse(text));
      } catch {
        bodies.push(text);
      }
      const reply = replies[Math.min(bodies.length - 1, replies.length - 1)] ?? { pieces: ["ok"] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of reply.reasoning ?? []) res.write(`data: ${JSON.stringify(chunk({ role: "assistant", reasoning_content: piece }))}\n\n`);
      for (const piece of reply.pieces) {
        res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: piece }))}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, reply.pauseMs ?? 40));
      }
      const calls = reply.toolCalls ?? [];
      calls.forEach((call, index) => {
        res.write(`data: ${JSON.stringify(chunk({ role: "assistant", tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }))}\n\n`);
      });
      res.write(`data: ${JSON.stringify(chunk(null, calls.length > 0 ? "tool_calls" : "stop"))}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  return { port: typeof address === "object" && address ? address.port : 0, bodies };
}

export interface LiveCore {
  readonly bridge: CoreBridge;
  readonly chat: ChatStore;
  readonly sync: ChatSync;
  readonly composer: ChatComposer;
  readonly bodies: unknown[];
  readonly workspace: string;
}

/** Explicitly reviews fixture writes through the production config-review flow. */
export async function approvePendingConfig(core: Pick<LiveCore, "bridge">): Promise<void> {
  for (let count = 0; count < 100; count++) {
    const listed = await core.bridge.call("listSkills", {});
    if (!listed.ok) throw new Error(`Fixture config reviews could not be listed: ${listed.error.message}`);
    const review = SkillInventory.parse(listed.value).reviews.find((entry) => entry.status !== "approved");
    if (!review) return;
    const prepared = await core.bridge.call("prepareSkillUpdate", { body: { operation: "review", reviewId: review.reviewId } });
    if (!prepared.ok) throw new Error(`Fixture config review could not be prepared: ${prepared.error.message}`);
    const plan = SkillUpdatePlan.parse(prepared.value);
    const blocks = plan.findings.filter((finding) => finding.severity === "block");
    if (!plan.canApply || plan.conflicts.length || blocks.length) throw new Error(`Fixture config review requires an explicit decision: ${blocks.map((finding) => `${finding.category}: ${finding.message}`).join("; ") || plan.conflicts.join("; ") || "the plan cannot be applied"}`);
    const applied = await core.bridge.call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false } });
    if (!applied.ok) throw new Error(`Fixture config review could not be applied: ${applied.error.message}`);
    if (ApplySkillUpdateResult.parse(applied.value).planId !== plan.id) throw new Error("Fixture config review applied another plan.");
  }
  throw new Error("Fixture config reviews did not settle.");
}

/**
 * A real Core serving a temp workspace, with the fake model as `fake/model-1` (the default
 * role) and `fake/thinker` (with reasoning efforts). `ports` stands in for the VS Code dialogs
 * and workspace reads of the composer.
 */
export async function startCore(
  cleanups: Cleanup[],
  options: {
    readonly replies: readonly FakeReply[];
    readonly ports?: Partial<ComposerPorts>;
    readonly env?: Record<string, string>;
    readonly files?: Record<string, string>;
    /** Replaces the models.yaml below; gets the fake server's `/v1` URL. */
    readonly models?: (api: string) => string;
  },
): Promise<LiveCore> {
  const { port, bodies } = await fakeModel(cleanups, options.replies);
  const dir = mkdtempSync(join(tmpdir(), "mermaide-chat-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const models = join(dir, "models.yaml");
  writeFileSync(
    models,
    options.models?.(`http://127.0.0.1:${port}/v1`) ??
      `version: 1
providers:
  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${port}/v1", env: [FAKE_API_KEY] }
models:
  fake/model-1: { price: { input: 2, output: 8 } }
  fake/thinker: { price: { input: 2, output: 8 }, capabilities: { reasoning: [low, high] } }
roles:
  default: [fake/model-1]
`,
  );
  const dataDir = join(dir, "data");
  const workspace = join(dir, "ws");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true });
  for (const [file, content] of Object.entries(options.files ?? {})) {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    writeFileSync(join(workspace, file), content);
  }
  // A home of its own, so the developer's real ~/.kiro, ~/.claude, and ~/.mermaide (MCP servers,
  // hooks, steering) stay out of the Core. The caller's `env` may still set its own.
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const logs: string[] = [];
  const bridge = new CoreBridge({
    launch: {
      node: process.execPath,
      entry: [main],
      workspace,
      dataDir,
      // MERMAIDE_TEST and MERMAIDE_KEYCHAIN: the Core keeps secrets in memory and never opens the OS keychain.
      env: { HOME: home, USERPROFILE: home, MERMAIDE_MODELS_FILE: models, MERMAIDE_CONFIG_DIR: join(dir, "config"), FAKE_API_KEY: "sk-fake", MERMAIDE_DEFAULT_MODEL: "", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", ...options.env },
    },
    onLog: (line) => logs.push(line),
  });
  const call = (route: RouteId, request: unknown) => bridge.call(route, request);
  const chat = new ChatStore({ call, onLog: (line) => logs.push(line) });
  const composer = new ChatComposer(chat, {
    call,
    resolve: async () => [],
    pick: async () => null,
    chooseExportFormat: async () => "markdown",
    save: async () => null,
    rememberDefaults: () => undefined,
    ...options.ports,
  });
  const sync = new ChatSync(chat, { composer });
  bridge.onEvent((event) => chat.handle(event));
  bridge.onReset(() => void chat.refresh());
  bridge.onState((state) => {
    if (state.kind === "healthy") void chat.refresh();
  });
  cleanups.push(async () => {
    sync.dispose();
    await bridge.dispose();
  });
  bridge.start();
  await until(() => bridge.state.kind === "healthy", "the Core to be healthy");
  // Each legacy fixture explicitly reviews its initial isolated workspace through the same
  // production API as the Skills UI. Later mutations remain subject to the normal write guard.
  const listed = await call("listSkills", {});
  if (!listed.ok) throw new Error(`Initial workspace review could not be listed: ${listed.error.message}`);
  const inventory = SkillInventory.parse(listed.value);
  if (!inventory.workspaceTrusted) {
    const prepared = await call("prepareSkillUpdate", { body: { operation: "review", reviewId: "workspace-trust" } });
    if (!prepared.ok) throw new Error(`Initial workspace review could not be prepared: ${prepared.error.message}`);
    const plan = SkillUpdatePlan.parse(prepared.value);
    const blocks = plan.findings.filter((finding) => finding.severity === "block");
    if (!plan.canApply || plan.conflicts.length || blocks.length) throw new Error(`Initial fixture review requires an explicit decision: ${blocks.map((finding) => `${finding.category}: ${finding.message}`).join("; ") || plan.conflicts.join("; ") || "the plan cannot be applied"}`);
    const applied = await call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false } });
    if (!applied.ok) throw new Error(`Initial workspace review could not be applied: ${applied.error.message}`);
    if (ApplySkillUpdateResult.parse(applied.value).planId !== plan.id) throw new Error("Initial workspace review applied another plan.");
  }
  return { bridge, chat, sync, composer, bodies, workspace };
}
