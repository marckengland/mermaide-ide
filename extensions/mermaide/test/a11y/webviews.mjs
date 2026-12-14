#!/usr/bin/env node
import { verifyChatQuality } from "./chat-quality.mjs";
import { verifyMarketplace } from "./marketplace.mjs";
import { verifyLocalization } from "./localization.mjs";
import { verifyResearch } from "./research.mjs";
import { verifyReviews } from "./reviews.mjs";
// Webview accessibility and behavior check (R41.1, R41.2; task 3.1). Every built webview
// (chat, usage, settings, connectors, hooks, privacy) runs in headless Chromium under its real CSP, with the real
// @vscode-elements, Shiki, and Mermaid, and with the color variables a built Mermaide gives
// webviews in each default theme (themes.json, see capture-themes.mjs). A fake host answers
// the postMessage contract with fixtures. It fails on any axe-core violation, and checks the
// chat's streaming render, live region, keyboard use, reduced motion, and a 2,000-message
// session. Automated checks don't replace testing with assistive technologies.
//
// Usage: npm run build:extension && node extensions/mermaide/test/a11y/webviews.mjs
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AxeBuilder } from "@axe-core/playwright";
import { chromium } from "@playwright/test";
import { panelHtml } from "../../src/webviews/html.ts";
import { verifyMemory } from "./memory.mjs";
import { verifySpecMap } from "./spec-map.mjs";
import { verifyCompanion } from "./companion.mjs";
import { verifyGoals } from "./goals.mjs";
import { verifyBilling } from "./billing.mjs";
import { verifyBudgets } from "./budgets.mjs";
import { verifyDecisions } from "./decisions.mjs";
import { verifyStorage } from "./storage.mjs";
import { verifyFocus } from "./focus.mjs";
import { verifyBoard } from "./board.mjs";
import { verifyContextGauge } from "./context-gauge.mjs";
import { verifyEditorLinks } from "./editor-links.mjs";
import { verifyCommands } from "./commands.mjs";
import { verifyCustomAgentPicker } from "./custom-agents.mjs";
import { verifyCustomCommands } from "./custom-commands.mjs";
import { verifySkills } from "./skills.mjs";
import { verifyPearls } from "./pearls.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "..", "dist", "webview");
const themes = JSON.parse(readFileSync(join(here, "themes.json"), "utf8"));
const ORIGIN = "https://webview.test";
const BODY_CLASS = { dark: "vscode-dark", light: "vscode-light", "high-contrast": "vscode-high-contrast", "high-contrast-light": "vscode-high-contrast-light" };
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".map": "application/json" };

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

// ---- Fixtures -------------------------------------------------------------------------------

const SESSION = "ses_0000000000000000000000000a";
const OTHER_SESSION = "ses_0000000000000000000000000b";
const turnId = (n) => `trn_${String(n).padStart(26, "0")}`;
const user = (n, text) => ({ id: `${turnId(n)}:user`, turnId: turnId(n), ordinal: n, role: "user", parts: [{ type: "text", text }], state: null, error: null });
const reply = (n, parts, state = "completed", error = null) => ({ id: `${turnId(n)}:assistant`, turnId: turnId(n), ordinal: n, role: "assistant", parts, state, error });

const RICH = `## How the build works

The build runs **three** steps, each in \`build/scripts\`. See the [README](https://example.com/readme) for details.

1. Fetch the pinned Code-OSS release
2. Apply the patch set
3. Compile and package

| Step | Script | Time |
|---|---|---|
| Fetch | \`get-upstream.mjs\` | 2 min |
| Build | \`build.mjs\` | 10 min |

\`\`\`ts
export function greet(name: string): string {
  return \`Hello, \${name}\`;
}
\`\`\`

\`\`\`mermaid
flowchart LR
  A[Fetch] --> B[Patch] --> C[Build]
\`\`\`

- [x] Patches apply
- [ ] Signed builds`;

const summary = (id, title, status, extra = {}) => ({ id, title, status, pinned: false, createdAt: "2026-09-26T10:00:00.000Z", agent: "build", model: null, effort: null, mode: "autopilot", ...extra });
const sessions = [
  summary(SESSION, "Explain the build", "awaiting_user", { pinned: true, model: "anthropic/claude-sonnet-4-5", effort: "high" }),
  summary(OTHER_SESSION, "Another session", "awaiting_user", { mode: "supervised" }),
];
const DEFAULTS = { agent: "build", model: null, effort: null, mode: "autopilot" };

// Attention cards (task 3.3): a question and a review in the session shown, and a permission ask in another one.
const cardId = (n) => `att_${String(n).padStart(32, "0")}`;
const card = (n, sessionId, body) => ({ id: cardId(n), sessionId, turnId: turnId(1), status: "pending", summary: "s", allowText: false, answer: null, createdAt: "2026-09-26T10:05:00.000Z", resolvedAt: null, ...body });
const QUESTION_CARD = card(1, SESSION, { kind: "question", allowText: true, options: [{ id: "o1", label: "SQLite" }, { id: "o2", label: "Postgres", description: "Needs a server" }], detail: { toolCallId: "tc_1", question: "Which database should the build cache use?" } });
const PERMISSION_CARD = card(2, OTHER_SESSION, {
  kind: "permission",
  options: ["allow", "deny", "always_workspace", "always_user"].map((id) => ({ id, label: id })),
  // Task 3.6: the policy's reason and the rules "Always allow" would save.
  detail: { approvalId: `apr_${"a".repeat(32)}`, toolCallId: "tc_2", toolName: "shell", args: { command: "npm run build -- --sign" }, reason: 'Needs approval: no rule allows "npm run build -- --sign".', rules: [{ kind: "shell", pattern: "npm run build *", decision: "allow" }] },
});
const REVIEW_CARD = card(3, SESSION, { kind: "review", options: [{ id: "approve", label: "Approve changes" }], detail: { files: ["build/build.mjs", "build/patches/00-brand.patch"] } });
const CARDS = [PERMISSION_CARD, QUESTION_CARD, REVIEW_CARD];
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function chatFixture() {
  return {
    rev: 1,
    sessions,
    activeSessionId: SESSION,
    loading: false,
    defaults: DEFAULTS,
    attention: CARDS,
    messages: [
      { ...user(1, "How does the build work?"), parts: [{ type: "text", text: "How does the build work?" }, { type: "reference", kind: "file", label: "#File build/build.mjs", source: "build/build.mjs" }, { type: "image", name: "screenshot.png", mediaType: "image/png", bytes: 20480 }] },
      reply(1, [
        { type: "reasoning", text: "The user wants the build steps. Read build.mjs first." },
        { type: "tool", toolCallId: "call_1", name: "read_file", status: "completed" },
        { type: "steer", steerId: "stq_1", text: "Mention the patch step", status: "injected" },
        { type: "text", text: RICH },
        { type: "notice", kind: "provider_error_retry", message: "The provider was busy, so the call was retried." },
        { type: "steer", steerId: "stq_2", text: "And the signing step", status: "dropped" },
      ]),
      user(2, "Draw it with a mistake"),
      reply(2, [{ type: "text", text: "Here it is:\n\n```mermaid\nflowchart LR\n  A -->\n```\n" }]),
      user(3, "And this one fails"),
      reply(3, [], "failed", "The provider refused the key (401 Unauthorized)."),
      // A turn a loop guard stopped (task 3.4): its summary card.
      user(20, "Find the flaky test"),
      {
        ...reply(20, [{ type: "notice", kind: "loop_warning", message: "The agent made 15 read-only calls in a row, so it was reminded to act or answer." }], "failed", "Stopped: 30 read-only calls without progress."),
        stop: {
          kind: "loop_guard",
          guard: "read_only_churn",
          readOnlyStreak: 30,
          tool: null,
          detail: "30 read-only tool calls in a row",
          summary: { modelCalls: 31, toolCalls: 32, readOnlyCalls: 30, tools: [{ name: "read_file", calls: 22 }, { name: "grep", calls: 8 }, { name: "edit", calls: 2 }], editedFiles: ["test/flaky.test.ts"], editedFileCount: 1 },
        },
      },
    ],
  };
}

function longChatFixture(turns) {
  const messages = [];
  for (let n = 1; n <= turns; n++) messages.push(user(n, `Question ${n}`), reply(n, [{ type: "text", text: `Answer ${n}: a short paragraph with **some** Markdown.` }]));
  return { rev: 1, sessions, activeSessionId: SESSION, loading: false, defaults: DEFAULTS, attention: [], messages };
}

const usageRow = (key) => ({
  key,
  calls: 3,
  incompleteCalls: 0,
  unpricedCalls: 0,
  tokens: { input: 1200, cacheRead: 3400, cacheWrite5m: 500, cacheWrite1h: 0, output: 900, reasoning: 0 },
  costUsd: { input: 0.0036, cacheRead: 0.001, cacheWrite5m: 0.0019, cacheWrite1h: 0, output: 0.0135, reasoning: 0, total: 0.02 },
  providerCost: { calls: 0, providerUsd: 0, oursUsd: 0 },
  cacheHitRate: 0.6,
  firstAt: "2026-09-26T10:00:00.000Z",
  lastAt: "2026-09-26T10:12:00.000Z",
});
const ROW_KEYS = { model: "anthropic/claude-sonnet-4-5", day: "2026-09-26", session: SESSION, turn: turnId(1), spec: "mermaide-ide", task: "3.1", role: "default" };

const WS = "/work/app";
const connectorScope = (scope, extra) => ({ id: "kiro", scope, root: scope === "workspace" ? WS : "/home/me", detected: true, mode: "sync", active: scope === "workspace" ? "sync" : "read", loaded: true, items: 4, overridden: 1, problems: 0, unmapped: [], ...extra });
const CONNECTORS = {
  priority: ["kiro", "agents-md"],
  conflicts: 1,
  connectors: [
    { id: "kiro", modes: ["off", "read", "import", "sync"], mode: "sync", conflicts: 1, scopes: [connectorScope("workspace", { unmapped: [{ connector: "kiro", path: `${WS}/.kiro/hooks/review.kiro.hook`, reason: 'the "userTriggered" (run by hand) event has no Mermaide equivalent: Mermaide hooks run on events' }] }), connectorScope("user", { items: 2, overridden: 0 })] },
    { id: "agents-md", modes: ["off", "read"], mode: "read", conflicts: 0, scopes: [{ id: "agents-md", scope: "workspace", root: WS, detected: true, mode: "read", active: "read", loaded: true, items: 2, overridden: 0, problems: 0, unmapped: [] }, { id: "agents-md", scope: "user", root: "/home/me", detected: false, mode: "off", active: "off", loaded: false, items: 0, overridden: 0, problems: 0, unmapped: [] }] },
  ],
};
const CONFLICT = {
  id: "sync:kiro:steering/tech.md",
  connector: "kiro",
  mermaidePath: `${WS}/.mermaide/steering/tech.md`,
  toolPath: `${WS}/.kiro/steering/tech.md`,
  base: "# Tech\n- Node 24\n- Vitest\n",
  ours: "# Tech\n- Node 24.21\n- Vitest\n",
  theirs: "# Tech\n- Node 22\n- Vitest\n- Playwright\n",
  diff: { baseKnown: true, conflicts: 1, chunks: [{ kind: "same", lines: ["# Tech"] }, { kind: "conflict", base: ["- Node 24"], ours: ["- Node 24.21"], theirs: ["- Node 22"] }, { kind: "same", lines: ["- Vitest"] }, { kind: "theirs", base: [], lines: ["- Playwright"] }] },
};

// The guided hook form (task 4.6): one editable hook, one Kiro hook read in place (not offered for editing).
const HOOK_LIST = {
  hooks: [
    { id: "hook:lint/Lint on save", name: "Lint on save", description: null, trigger: "PostFileSave", matcher: "\\.(ts|tsx)$", action: { type: "command", command: "npm run lint", timeout: 60 }, enabled: true, scope: "workspace", origin: "mermaide", file: `${WS}/.mermaide/hooks/lint.json`, index: 0, readOnly: null, lastRun: { at: "2026-09-26T10:00:00.000Z", result: "passed", code: 0, ms: 420, trigger: "PostFileSave" } },
    { id: "hook:kiro/Review", name: "Review", description: null, trigger: "Stop", matcher: null, action: { type: "agent", prompt: "Review the diff." }, enabled: true, scope: "workspace", origin: "kiro", file: `${WS}/.kiro/hooks/kiro.json`, index: 0, readOnly: "The kiro connector reads this file in place (Read in place).", lastRun: null },
  ],
  problems: [],
  folders: { workspace: `${WS}/.mermaide/hooks`, user: "/home/me/.mermaide/hooks" },
  starters: [],
  project: { source: "none", files: [], commands: {}, problem: null },
  tools: [
    { name: "write", aliases: ["fs_write", "fsWrite", "str_replace"] },
    { name: "shell", aliases: ["executeBash"] },
  ],
};

/** Local-only mode as the fake Core has it; `network.set` changes it. */
const NETWORK = { localOnly: false, allowHosts: ["gpu.lan"] };
const egressRecord = (minutes, overrides = {}) => ({ at: new Date(Date.parse("2026-09-26T10:00:00.000Z") + minutes * 60_000).toISOString(), host: "api.anthropic.com", method: "POST", purpose: "model:anthropic", sessionId: SESSION, status: 200, bytesOut: 2048, bytesIn: 8192, durationMs: 900, outcome: "ok", ...overrides });
function egressPage(query) {
  if (query?.cursor !== undefined) return { records: [egressRecord(0, { host: "registry.npmjs.org:443", purpose: "sandbox:shell", method: "CONNECT", status: 200 })], nextCursor: null, malformed: 0, logBytes: 4096, scannedBytes: 512, summary: null, summaryComplete: true };
  return {
    records: [egressRecord(3), egressRecord(2, { host: "api.github.com", purpose: "mcp:github", outcome: "blocked", status: null, bytesIn: 0, durationMs: 0, error: "api.github.com is blocked in local-only mode." }), egressRecord(1, { host: "localhost:11434", purpose: "model:ollama", sessionId: null })],
    nextCursor: 512,
    malformed: 1,
    logBytes: 4096,
    scannedBytes: 3584,
    summary: [
      { host: "api.anthropic.com", purpose: "model:anthropic", requests: 12, blocked: 0, failed: 1, bytesIn: 98304, bytesOut: 24576, lastAt: egressRecord(3).at },
      { host: "api.github.com", purpose: "mcp:github", requests: 1, blocked: 1, failed: 0, bytesIn: 0, bytesOut: 2048, lastAt: egressRecord(2).at },
    ],
    summaryComplete: true,
  };
}

function answerRoute(route, request) {
  switch (route) {
    case "getEgressLog":
      return { ok: true, value: egressPage(request.query) };
    case "getNetworkMode":
      return { ok: true, value: { ...NETWORK, allowHosts: [...NETWORK.allowHosts] } };
    case "listHooks":
      return { ok: true, value: HOOK_LIST };
    case "changeHooks": {
      const body = request.body ?? {};
      const file = `${WS}/.mermaide/hooks/${body.file ?? "lint"}.json`;
      const name = body.hook?.name ?? "hook";
      return { ok: true, value: { list: HOOK_LIST, file, id: `hook:${body.file ?? "lint"}/${name}` } };
    }
    case "listConnectors":
      return { ok: true, value: CONNECTORS };
    case "listConnectorConflicts":
      return { ok: true, value: { conflicts: [CONFLICT] } };
    case "putConnectorMode":
      return { ok: true, value: { connectors: { ...CONNECTORS, connectors: CONNECTORS.connectors.map((entry) => (entry.id === request.params?.id ? { ...entry, mode: request.body?.mode } : entry)) }, imported: null } };
    case "importConnector":
      return { ok: true, value: { connectors: CONNECTORS, imported: { connector: "kiro", copied: [{ scope: "workspace", from: `${WS}/.kiro/steering/tech.md`, to: `${WS}/.mermaide/steering/tech.md` }], unchanged: [], skipped: [{ scope: "workspace", from: `${WS}/.kiro/hooks/review.kiro.hook`, to: `${WS}/.mermaide/hooks/review.json`, reason: "couldn't be converted: run by hand" }] } } };
    case "resolveConnectorConflict":
      return { ok: true, value: { conflicts: [] } };
    case "getUsage": {
      const group = request.query?.group ?? "day";
      return { ok: true, value: { group, rows: [usageRow(ROW_KEYS[group] ?? "row")], truncated: false } };
    }
    case "getCacheHealth":
      return { ok: true, value: { session: SESSION, calls: 12, rate: 0.25, warning: true, cause: "model_switch", idleMisses: 0, switchMisses: 4 } };
    case "listProviders":
      return {
        ok: true,
        value: {
          providers: [
            { id: "anthropic", name: "Anthropic", sdk: "anthropic", local: false, docs: "https://docs.anthropic.com", secretName: "provider.anthropic", env: ["ANTHROPIC_API_KEY"], credential: "keychain", models: 12 },
            { id: "openai", name: "OpenAI", sdk: "openai", local: false, docs: null, secretName: "provider.openai", env: ["OPENAI_API_KEY"], credential: "missing", models: 20 },
            { id: "ollama", name: "Ollama", sdk: "openai-compatible", local: true, docs: null, secretName: "provider.ollama", env: [], credential: "not_needed", models: 4 },
          ],
        },
      };
    case "listPresets":
      return { ok: true, value: { presets: ["balanced", "budget", "frontier", "local-only"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), summary: `The ${id} preset.`, roles: { default: ["anthropic/claude-sonnet-4-5"] } })) } };
    case "listCatalogModels":
      return {
        ok: true,
        value: {
          layers: ["bundled"],
          models: [
            { id: "anthropic/claude-sonnet-4-5", provider: "anthropic", layer: "bundled", displayName: "Claude Sonnet 4.5", hasSchedule: false, hasCliffs: false, capabilities: { reasoning: ["low", "medium", "high"] } },
            { id: "ollama/qwen3", provider: "ollama", layer: "bundled", displayName: "Qwen 3", hasSchedule: false, hasCliffs: false },
            { id: "openai/gpt-5", provider: "openai", layer: "bundled", hasSchedule: false, hasCliffs: false },
          ],
        },
      };
    case "listAgents":
      return { ok: true, value: { agents: [{ name: "build", description: "The default agent.", builtIn: true, tools: "all" }, { name: "plan", description: "Plans without changes.", builtIn: true, tools: "read-only" }] } };
    case "searchSessions":
      return {
        ok: true,
        value: {
          results: [
            { session: { id: SESSION, title: "Explain the build", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: true, model: null, effort: null, agent: "build", createdAt: "2026-09-26T10:00:00.000Z", updatedAt: "2026-09-26T10:00:00.000Z" }, match: { in: "message", turnId: turnId(1), role: "assistant", snippet: "The build runs three steps", ranges: [[4, 5]] } },
            { session: { id: OTHER_SESSION, title: "Another build", titleSource: "user", type: "vibe", mode: "autopilot", status: "completed", pinned: false, model: null, effort: null, agent: "build", createdAt: "2026-09-26T10:00:00.000Z", updatedAt: "2026-09-26T10:00:00.000Z" }, match: { in: "title" } },
          ],
        },
      };
    case "getRoles":
      return { ok: true, value: { roles: { default: ["anthropic/claude-sonnet-4-5"] }, resolved: { default: "anthropic/claude-sonnet-4-5" } } };
    default:
      return { ok: false, error: { status: 503, code: "unavailable", message: "Not in this fixture." } };
  }
}

// ---- The fake webview host ------------------------------------------------------------------

async function openWebview(context, { entry, theme, surface, chat, answer, l10n = {}, language = "en" }) {
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  const sent = [];
  const host = {
    page,
    problems,
    sent,
    rev: chat?.rev ?? 0,
    post: (message) => page.evaluate((data) => window.postMessage(data, "*"), message),
    async patch(ops) {
      const base = host.rev;
      host.rev++;
      await host.post({ type: "chat.patch", base, rev: host.rev, ops });
    },
  };
  await page.exposeBinding("__mermaideHost", async (_source, message) => {
    sent.push(message);
    switch (message.type) {
      case "subscribe":
      case "core.status.get":
        await host.post({ type: "core.status", state: { kind: "healthy", version: "0.0.0", protocol: 1, pid: 1 } });
        break;
      case "core.call":
        await host.post({ type: "result", id: message.id, result: await (answer?.(message.route, message.request) ?? answerRoute(message.route, message.request)) });
        break;
      case "chat.sync":
        await host.post({ type: "chat.snapshot", snapshot: { ...chat, rev: host.rev } });
        await host.post({ type: "chat.announcer", announce: true });
        break;
      case "chat.openLink":
        await host.post({ type: "result", id: message.id, result: { ok: true, value: null } });
        break;
      case "chat.pickReference": {
        const chips = { file: { kind: "file", label: "#File src/main.ts", source: "src/main.ts" }, folder: { kind: "folder", label: "#Folder src", source: "src" } };
        await host.post({ type: "result", id: message.id, result: { ok: true, value: chips[message.kind] ?? { kind: message.kind, label: `#${message.kind}`, source: "workspace" } } });
        break;
      }
      case "crew.action":
      case "chat.openInCli":
        await host.post({ type: "result", id: message.id, result: { ok: true, value: null } });
        break;
      case "chat.send":
        if (host.sendBarrier) await host.sendBarrier;
        if (host.commandReply && !host.failSend && message.text.trimStart().startsWith("/")) { await host.post({ type: "result", id: message.id, result: { ok: true, value: host.commandReply } }); break; }
        await host.post({ type: "result", id: message.id, result: host.failSend ? { ok: false, error: { status: 400, code: "bad_request", message: "The Core refused it." } } : { ok: true, value: host.fellBack ? { kind: "queued", sessionId: SESSION, turnId: turnId(10), fellBack: true } : { kind: message.mode === "steer" ? "steered" : "queued", sessionId: SESSION } } });
        break;
      case "network.set": {
        const cut = message.localOnly && !NETWORK.localOnly ? 1 : 0;
        NETWORK.localOnly = message.localOnly;
        NETWORK.allowHosts = [...message.allowHosts];
        await host.post({ type: "result", id: message.id, result: { ok: true, value: { mode: { ...NETWORK, allowHosts: [...NETWORK.allowHosts] }, cut } } });
        break;
      }
      case "chat.updateSession":
      case "chat.export":
        await host.post({ type: "result", id: message.id, result: { ok: true, value: null } });
        break;
      case "chat.answerAttention": {
        const answered = CARDS.find((candidate) => candidate.id === message.attentionId) ?? chat?.attention?.find((candidate) => candidate.id === message.attentionId);
        await host.post({ type: "result", id: message.id, result: answered ? { ok: true, value: { ...answered, status: "answered", answer: { optionId: message.answer.optionId ?? null, text: message.answer.text ?? null } } } : { ok: false, error: { status: 404, code: "not_found", message: "No such card" } } });
        break;
      }
      default:
        break;
    }
  });
  const variables = { ...themes[theme], "--vscode-font-family": "system-ui, sans-serif", "--vscode-font-size": "13px", "--vscode-editor-font-family": "monospace", "--vscode-editor-font-size": "13px" };
  await page.addInitScript((vars) => {
    window.acquireVsCodeApi = () => ({ postMessage: (message) => window.__mermaideHost(message), getState: () => undefined, setState: () => undefined });
    // VS Code sets the theme's variables on <html> from outside the page; CSSOM isn't subject to the CSP.
    const apply = () => {
      for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
    };
    if (document.documentElement) apply();
    else new MutationObserver((_records, observer) => {
      if (!document.documentElement) return;
      observer.disconnect();
      apply();
    }).observe(document, { childList: true });
  }, variables);
  const html = panelHtml({ cspSource: ORIGIN, scriptUri: `${ORIGIN}/${entry}.js`, styleUri: `${ORIGIN}/${entry}.css`, nonce: "harness-nonce-0123456789", title: `Mermaide ${entry}`, language, l10n, chunks: entry === "chat", inlineStyles: entry === "chat", ...(surface ? { surface } : {}) }).replace(
    "<body>",
    `<body class="${BODY_CLASS[theme]}" data-vscode-theme-kind="${BODY_CLASS[theme]}">`,
  );
  await page.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/index.html") return route.fulfill({ contentType: "text/html", body: html });
    const file = normalize(join(dist, path));
    if (!file.startsWith(dist + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ contentType: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });
  await page.goto(`${ORIGIN}/index.html`);
  return host;
}

/** What each webview shows once its data has loaded. */
const READY = {
  usage: "table tbody tr",
  settings: "tbody tr",
  connectors: "tbody tr",
  hooks: "#hook-edit option:nth-child(2)",
  privacy: "table tbody tr",
  chat: "figure.mermaid img",
};

async function axe(page) {
  const result = await new AxeBuilder({ page }).analyze();
  return result.violations.map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.length} nodes, ${violation.nodes.slice(0, 3).map((node) => node.target.join(" ")).join(" | ")}`);
}

/** Rendered messages that overlap the one before them (positions come from measured heights). */
const overlaps = (page) =>
  page.$$eval("article.message", (nodes) => {
    const boxes = nodes.map((node) => ({ key: node.dataset.key, top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom })).sort((a, b) => a.top - b.top);
    return boxes.filter((box, index) => index > 0 && box.top < (boxes[index - 1]?.bottom ?? 0) - 1).map((box) => box.key);
  });

const liveTexts = (page) => page.$$eval("[data-testid=chat-live] p", (nodes) => nodes.map((node) => node.textContent));

// ---- Checks ---------------------------------------------------------------------------------

const browser = await chromium.launch();
try {
  await verifyChatQuality({ browser, themes, check, axe, openChat: (context, theme, text) => openWebview(context, { entry: "chat", theme, surface: "editor", chat: { ...chatFixture(), attention: [], messages: [user(1, "Read the supplied counts."), reply(1, [{ type: "text", text }])] } }) });
  await verifyCompanion({ browser, themes, check, axe });
  await verifySpecMap({ browser, themes, check, axe });
  await verifySkills({ browser, themes, check, axe, openSkills: (context, theme, answer) => openWebview(context, { entry: "skills", theme, surface: "editor", answer }) });
  await verifyPearls({ browser, themes, check, axe, openSkills: (context, theme, answer) => openWebview(context, { entry: "skills", theme, surface: "editor", answer }) });
  await verifyCustomCommands({ browser, themes, check, axe, openChat: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: chatFixture(), answer }) });
  await verifyCustomAgentPicker({ browser, themes, check, axe, openChat: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: chatFixture(), answer }) });
  await verifyLocalization({ browser, themes, check, axe, openTranslated: (context, theme, l10n) => {
    const chat = chatFixture(); chat.messages = [reply(998, [{ type: "sources", sources: [{ url: "https://example.test/localization", title: "Source title", kind: "page" }] }])];
    return openWebview(context, { entry: "chat", theme, surface: "sidebar", chat, l10n, language: "fr" });
  } });
  await verifyResearch({ browser, themes, check, axe, openChat: (context, theme) => {
    const chat = chatFixture(); chat.messages.push(reply(999, [{ type: "sources", sources: [
      { url: "https://example.test/guide", title: "Search title", kind: "search" },
      { url: "https://example.test/guide", title: "<script>source title</script>", kind: "page" },
    ] }]));
    return openWebview(context, { entry: "chat", theme, surface: "sidebar", chat });
  } });
  await verifyCommands({ browser, themes, check, axe, openChat: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: chatFixture(), answer }) });
  await verifyEditorLinks({ browser, themes, check, axe, openChat: (context, theme, text) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: { ...chatFixture(), messages: [reply(1, [{ type: "text", text }])] } }) });
  await verifyGoals({ browser, themes, check, axe, openChat: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: chatFixture(), answer }) });
  await verifyBilling({ browser, themes, check, axe, openUsage: (context, theme, answer) => openWebview(context, { entry: "usage", theme, chat: chatFixture(), answer }) });
  await verifyBudgets({ browser, themes, check, axe, openUsage: (context, theme, answer) => openWebview(context, { entry: "usage", theme, chat: chatFixture(), answer }), openChat: (context, theme, card) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: { ...chatFixture(), attention: [card] } }) });
  await verifyStorage({ browser, themes, check, axe, openStorage: (context, theme, answer) => openWebview(context, { entry: "storage", theme, surface: "editor", answer }) });
  await verifyFocus({ browser, themes, check, axe, openFocus: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "editor", chat: chatFixture(), answer }) });
  await verifyBoard({ browser, themes, check, axe, openBoard: (context, theme, answer) => openWebview(context, { entry: "board", theme, surface: "editor", answer }) });
  await verifyReviews({browser,themes,check,axe,openReviews:(context,theme,answer)=>openWebview(context,{entry:"reviews",theme,surface:"editor",answer})});
  await verifyDecisions({ browser, themes, check, axe, openDecisions: (context, theme, answer) => openWebview(context, { entry: "decisions", theme, surface: "editor", answer }), openChat: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: { ...chatFixture(), attention: [], sessions: [summary(SESSION, "Decision review fixture", "working")], messages: [reply(1, [{ type: "text", text: "Decision review fixture." }]), reply(2, [], "calling_model")] }, answer }) });
  await verifyMarketplace({ browser, themes, check, axe, openMarketplace: (context, theme, answer) => openWebview(context, { entry: "marketplace", theme, surface: "editor", answer }) });
  await verifyMemory({browser,themes,check,axe,openMemory:(context,theme,answer)=>openWebview(context,{entry:"memory",theme,surface:"editor",answer})});
  await verifyContextGauge({ browser, themes, check, axe, openChat: (context, theme, answer) => openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: chatFixture(), answer }) });
  // 1. axe-core on every webview in every default theme, with and without reduced motion.
  for (const theme of Object.keys(BODY_CLASS)) {
    for (const entry of ["chat", "usage", "settings", "connectors", "hooks", "privacy"]) {
      const context = await browser.newContext({ reducedMotion: theme === "dark" ? "no-preference" : "reduce", viewport: { width: 900, height: 900 } });
      const host = await openWebview(context, { entry, theme, surface: "editor", chat: chatFixture() });
      // A <select>'s options are never "visible", so the hook form waits for them to be there.
      const ready = await host.page.waitForSelector(READY[entry], { timeout: 20_000, ...(entry === "hooks" ? { state: "attached" } : {}) }).catch(() => undefined);
      check(ready !== undefined, `${entry} (${theme}) renders its content`);
      if (entry === "chat") {
        // Wait for the highlighted code and the rejected diagram too, so axe sees the final page.
        await host.page.waitForSelector(".code-block pre code span.line span", { timeout: 20_000 }).catch(() => undefined);
        await host.page.waitForSelector(".code-note", { timeout: 20_000 }).catch(() => undefined);
      }
      const violations = await axe(host.page);
      check(violations.length === 0, `axe-core finds no violations in ${entry} (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(host.problems.length === 0, `${entry} (${theme}) runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
      await context.close();
    }
  }

  // 2. The chat's streaming render, the Mermaid guard, and the live region.
  {
    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const host = await openWebview(context, { entry: "chat", theme: "dark", surface: "sidebar", chat: chatFixture() });
    const { page } = host;
    await page.waitForSelector(READY.chat, { timeout: 20_000 });
    check((await page.$$eval("figure.mermaid img", (images) => images.map((image) => image.getAttribute("alt")))).join() === "Mermaid diagram: flowchart", "a closed, valid Mermaid block is drawn as an image named for its diagram type");
    check((await page.textContent(".code-note")) === "This diagram has a Mermaid syntax error, so it's shown as source.", "a closed Mermaid block that doesn't parse shows its source with a note");
    check((await page.$$eval(".markdown table th", (cells) => cells.map((cell) => cell.textContent))).join("|") === "Step|Script|Time", "GitHub tables render");
    check((await page.$$eval(".markdown input[type=checkbox]", (boxes) => boxes.length)) === 2, "task lists render");
    check((await page.textContent(".turn-error")) === "The provider refused the key (401 Unauthorized).", "a failed turn shows its error");
    check((await page.textContent(".turn-stop-title")) === "Stopped: 30 read-only calls without progress." && (await page.$$eval(".turn-stop-summary > li", (items) => items.length)) === 4, "a turn a loop guard stopped shows its summary card");
    await page.waitForTimeout(300);
    const overlapping = await overlaps(page);
    check(overlapping.length === 0, `messages of different heights are laid out without overlapping${overlapping.length ? `: ${overlapping.join(", ")}` : ""}`);

    const t4 = turnId(4);
    const id = `${t4}:assistant`;
    await host.patch([{ op: "upsert", message: user(4, "Stream something") }, { op: "upsert", message: reply(4, [], "calling_model") }]);
    await host.patch([{ op: "append", id, text: "First paragraph " }]);
    await host.patch([{ op: "append", id, text: "is still streaming" }]);
    await page.waitForFunction((key) => document.querySelector(`article[data-key="${key}"]`)?.textContent?.includes("still streaming"), id);
    check((await liveTexts(page)).length === 0, "nothing is announced while the first paragraph is still streaming");
    await host.patch([{ op: "append", id, text: ".\n\nSecond" }]);
    await page.waitForFunction(() => document.querySelectorAll("[data-testid=chat-live] p").length > 0);
    check(JSON.stringify(await liveTexts(page)) === JSON.stringify(["First paragraph is still streaming."]), "the live region announces a paragraph once it's finished, as one update");
    await host.patch([{ op: "append", id, text: " paragraph.\n\n```mermaid\nflowchart TD\n  X-->Y\n" }]);
    await host.patch([{ op: "append", id, text: "```" }]);
    await page.waitForFunction((key) => document.querySelector(`article[data-key="${key}"]`)?.textContent?.includes("X-->Y"), id);
    await page.waitForTimeout(500);
    const article = `article[data-key="${id}"]`;
    check((await page.$$(`${article} figure.mermaid img`)).length === 0, "an open Mermaid fence shows as source, not a diagram (even with ``` typed but its line unfinished)");
    await host.patch([{ op: "append", id, text: "\n" }]);
    const drawn = await page.waitForSelector(`${article} figure.mermaid img`, { timeout: 15_000 }).catch(() => undefined);
    check(drawn !== undefined, "the diagram is drawn once its fence closes");
    await host.patch([{ op: "upsert", message: { ...reply(4, [{ type: "text", text: "First paragraph is still streaming.\n\nSecond paragraph.\n\n```mermaid\nflowchart TD\n  X-->Y\n```\n" }], "completed") } }]);
    await page.waitForTimeout(200);
    check(JSON.stringify(await liveTexts(page)) === JSON.stringify(["First paragraph is still streaming.", "Second paragraph.", "Diagram"]), `each paragraph is announced exactly once, a diagram by name (${JSON.stringify(await liveTexts(page))})`);

    // A paragraph that ends at a tool call is read on its own, when the tool call starts.
    const t5 = turnId(5);
    await host.patch([{ op: "upsert", message: user(5, "Check something") }, { op: "upsert", message: reply(5, [{ type: "text", text: "Let me check." }], "calling_model") }]);
    await host.patch([{ op: "upsert", message: reply(5, [{ type: "text", text: "Let me check." }, { type: "tool", toolCallId: "call_5", name: "read_file", status: "running" }], "running_tools") }]);
    await page.waitForTimeout(200);
    check((await liveTexts(page)).at(-1) === "Let me check.", `a paragraph cut off by a tool call is announced by itself (${JSON.stringify((await liveTexts(page)).at(-1))})`);
    await host.patch([{ op: "upsert", message: reply(5, [{ type: "text", text: "Let me check." }, { type: "tool", toolCallId: "call_5", name: "read_file", status: "completed" }, { type: "text", text: "Found it." }], "completed") }]);
    await page.waitForTimeout(200);
    check((await liveTexts(page)).at(-1) === "Found it.", "the text after the tool call is announced separately");

    // Switching sessions doesn't read the other session's history (its failures included).
    const heardBefore = (await liveTexts(page)).length;
    await host.patch([{ op: "sessions", sessions, activeSessionId: OTHER_SESSION }, { op: "messages", messages: [] }, { op: "loading", loading: true }]);
    await host.patch([{ op: "messages", messages: [user(7, "Old question"), reply(7, [{ type: "text", text: "An old answer.\n\nWith two paragraphs." }]), user(8, "Old failure"), reply(8, [], "failed", "An old error.")] }, { op: "loading", loading: false }]);
    await page.waitForFunction(() => document.querySelector(".chat-body")?.textContent?.includes("An old error."));
    await page.waitForTimeout(200);
    check((await liveTexts(page)).length === heardBefore, `switching sessions doesn't announce the other session's history (${JSON.stringify((await liveTexts(page)).slice(heardBefore))})`);
    await host.patch([{ op: "sessions", sessions, activeSessionId: SESSION }, { op: "messages", messages: chatFixture().messages }]);

    // A patch that doesn't follow the last one makes the view ask for a snapshot.
    const syncs = host.sent.filter((message) => message.type === "chat.sync").length;
    host.rev += 5;
    await host.post({ type: "chat.patch", base: host.rev - 1, rev: host.rev, ops: [] });
    await page.waitForTimeout(200);
    check(host.sent.filter((message) => message.type === "chat.sync").length === syncs + 1, "a gap in the patches makes the view ask for a snapshot");

    // Picking a session goes to the host store, which every view follows.
    await page.evaluate((session) => {
      const select = document.querySelector("vscode-single-select");
      select.value = session;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, OTHER_SESSION);
    await page.waitForTimeout(200);
    check(host.sent.some((message) => message.type === "chat.select" && message.sessionId === OTHER_SESSION), "picking a session sends chat.select to the host");
    await page.click("vscode-button");
    await page.waitForTimeout(100);
    check(host.sent.some((message) => message.type === "command.run" && message.command === "mermaide.chat.openInEditor"), "the sidebar view's Open in Editor button asks the host to dock the chat as an editor tab");

    // 3. Keyboard: Tab reaches the list; the page and arrow keys move between messages.
    await page.focus("body");
    let tabs = 0;
    while (tabs < 20 && !(await page.evaluate(() => document.activeElement?.tagName === "ARTICLE"))) {
      await page.keyboard.press("Tab");
      tabs++;
    }
    const position = () => page.evaluate(() => ({ at: Number(document.activeElement?.getAttribute("aria-posinset")), of: Number(document.activeElement?.getAttribute("aria-setsize")) }));
    const first = await position();
    // The resync above replaced the view's state with the host's snapshot (the fixture's 8 messages).
    check(first.at === first.of && first.of === 8, `Tab reaches the newest message (${JSON.stringify(first)})`);
    await page.keyboard.press("PageUp");
    check((await position()).at === first.at - 1, "Page Up moves to the previous message");
    await page.keyboard.press("Home");
    check((await position()).at === 1, "Home moves to the first message");
    await page.keyboard.press("ArrowDown");
    check((await position()).at === 2, "Arrow Down moves to the next message");
    await page.keyboard.press("End");
    check((await position()).at === first.of, "End moves to the newest message");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    check((await position()).at === first.of, "the list keeps one tab stop, on the message last visited");
    check(host.problems.length === 0, `streaming runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }

  // 6. The composer and session controls (task 3.2): axe with each popup open in every theme,
  // then the keyboard and what each control sends the host.
  {
    const runningChat = () => {
      const chat = chatFixture();
      chat.messages.push(user(9, "Keep going"), reply(9, [{ type: "text", text: "Working on it." }], "calling_model"));
      return chat;
    };
    const pickersLoaded = (page) => page.waitForFunction(() => [...document.querySelectorAll(".composer-pickers vscode-option, .composer-pickers option")].some((option) => option.textContent?.includes("Claude Sonnet")), undefined, { timeout: 20_000 });
    for (const theme of Object.keys(BODY_CLASS)) {
      const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
      const host = await openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: runningChat() });
      const { page } = host;
      await page.waitForSelector(READY.chat, { timeout: 20_000 });
      const loaded = await pickersLoaded(page).catch(() => undefined);
      check(loaded !== undefined, `the model picker lists models that have credentials (${theme})`);
      let violations = await axe(page);
      check(violations.length === 0, `axe-core finds no violations in the composer with pickers and the queue/steer toggle (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await page.click("textarea.composer-input");
      await page.keyboard.type("Look at #");
      await page.waitForSelector(".reference-menu [role=option]");
      violations = await axe(page);
      check(violations.length === 0, `axe-core finds no violations with the # reference list open (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await page.keyboard.press("Escape");
      await page.click("button.tool-button:text-is('Search')");
      await page.fill(".session-search input[type=search]", "build");
      await page.waitForSelector(".search-results mark");
      violations = await axe(page);
      check(violations.length === 0, `axe-core finds no violations with session search results (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await page.keyboard.press("Escape");
      await page.click("button.tool-button:text-is('Rename')");
      await page.waitForSelector(".rename-form input");
      violations = await axe(page);
      check(violations.length === 0, `axe-core finds no violations with the rename form open (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(host.problems.length === 0, `the composer (${theme}) runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
      await context.close();
    }

    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const host = await openWebview(context, { entry: "chat", theme: "dark", surface: "sidebar", chat: runningChat() });
    const { page } = host;
    await page.waitForSelector(READY.chat, { timeout: 20_000 });
    await pickersLoaded(page);
    const sent = (type) => host.sent.filter((message) => message.type === type);
    const box = "textarea.composer-input";

    const blank = await openWebview(context, { entry: "chat", theme: "dark", surface: "sidebar", chat: { ...chatFixture(), activeSessionId: null, sessions: [], messages: [], attention: [] } });
    const rejected = Promise.withResolvers();
    blank.failSend = true;
    blank.sendBarrier = rejected.promise;
    await blank.page.waitForSelector("textarea.composer-input:enabled");
    await blank.page.fill(box, "Keep my first draft");
    await blank.page.press(box, "Enter");
    await blank.page.waitForSelector("button.send-button:disabled");
    await blank.post({ type: "chat.bindDraft", sessionId: SESSION });
    await blank.patch([{ op: "sessions", sessions, activeSessionId: SESSION }]);
    await blank.page.waitForSelector("#session-tab-" + SESSION);
    rejected.resolve();
    await blank.page.waitForSelector(".composer-error[role=alert]");
    check((await blank.page.inputValue(box)) === "Keep my first draft" && (await blank.page.textContent(".composer-error")) === "The Core refused it.", "a refused first turn keeps its draft and error after creating the session");
    await blank.patch([{ op: "sessions", sessions, activeSessionId: null }]);
    await blank.page.waitForFunction(() => document.querySelector("textarea.composer-input")?.value === "");
    check(!(await blank.page.$(".composer-error")), "a separate new chat clears the previous draft and error");
    await blank.page.close();

    // Typing #fo filters the list to #Folder; Enter picks it, and the #fo is taken out of the text.
    await page.click(box);
    await page.keyboard.type("Look at #fo");
    const listed = await page.$$eval(".reference-menu [role=option] .reference-name", (nodes) => nodes.map((node) => node.textContent));
    check(JSON.stringify(listed) === JSON.stringify(["#Folder"]), `typing #fo narrows the reference list to #Folder (${JSON.stringify(listed)})`);
    check((await page.getAttribute(box, "aria-activedescendant"))?.endsWith("-folder") === true, "the text box points at the highlighted reference (aria-activedescendant)");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".composer-chips .chip");
    check(sent("chat.pickReference").at(-1)?.kind === "folder", "Enter on #Folder asks the host to pick the folder");
    check((await page.inputValue(box)) === "Look at ", `the #word that opened the list is removed (${JSON.stringify(await page.inputValue(box))})`);
    check((await page.textContent(".composer-chips .chip")).includes("#Folder src"), "the picked folder shows as a chip with a remove button");
    // The Add context button opens the same list with focus in it; arrows and Enter pick.
    await page.click("button.tool-button:text-is('Add context')");
    await page.waitForFunction(() => document.activeElement?.classList.contains("reference-menu"));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll(".composer-chips .chip").length === 2);
    check(sent("chat.pickReference").at(-1)?.kind === "file" && (await page.$$(".composer-chips .chip")).length === 2, "Add context, then the arrows and Enter, picks #File from the button too");
    await page.click(`.composer-chips button[aria-label="Remove #Folder src"]`);
    check((await page.$$(".composer-chips .chip")).length === 1, "a chip's remove button takes it off the message");

    // An image from the file picker shows as a chip with a thumbnail (a data: image, allowed by the CSP).
    await page.setInputFiles("input[type=file]", { name: "shot.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") });
    await page.waitForSelector(".image-chip img");
    check((await page.textContent(".image-chip")).includes("shot.png"), "an attached image shows as a chip");

    // While a turn runs, Enter queues (the default) with the attachments.
    await page.fill(box, "Explain src");
    await page.press(box, "Enter");
    await page.waitForFunction(() => document.querySelectorAll(".composer-chips .chip").length === 0);
    const queued = sent("chat.send").at(-1);
    check(queued?.mode === "queue" && queued.text === "Explain src" && queued.references.length === 1 && queued.images.length === 1 && queued.images[0].data === PNG && queued.sessionId === SESSION, `Enter queues the message with its references and images (${JSON.stringify({ ...queued, images: queued?.images.length })})`);
    check((await page.inputValue(box)) === "", "a sent message clears the composer");
    const ack = Promise.withResolvers();
    host.sendBarrier = ack.promise;
    await page.fill(box, "Sending now");
    await page.press(box, "Enter");
    await page.waitForSelector("button.send-button:disabled");
    await page.fill(box, "Unsent follow-up");
    await page.setInputFiles("input[type=file]", { name: "later.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") });
    await page.waitForSelector(".image-chip img");
    await host.post({ type: "chat.compose", references: [{ kind: "file", label: "#File later.ts", source: "later.ts" }] });
    await page.waitForSelector('.composer-chips button[aria-label="Remove #File later.ts"]');
    ack.resolve();
    host.sendBarrier = undefined;
    await page.waitForSelector("button.send-button:enabled");
    check((await page.inputValue(box)) === "Unsent follow-up" && (await page.$$(".composer-chips .chip")).length === 2, "a delayed acknowledgement keeps later text, references and images");
    await page.click('button[aria-label="Remove image later.png"]');
    await page.click('button[aria-label="Remove #File later.ts"]');

    // Ctrl+Enter sends the other way: it steers.
    await page.fill(box, "Also cover signing");
    await page.press(box, "Control+Enter");
    await page.waitForFunction(() => document.querySelector("textarea.composer-input")?.value === "");
    check(sent("chat.send").at(-1)?.mode === "steer", "Ctrl+Enter steers the running turn instead");
    // A steer that arrived after the turn ended was queued instead, and the composer says so.
    host.fellBack = true;
    await page.fill(box, "Too late to steer");
    await page.press(box, "Control+Enter");
    await page.waitForFunction(() => document.querySelector(".composer-note")?.textContent?.length > 0);
    check((await page.textContent(".composer-note[role=status]")) === "The turn had already finished, so your message was sent as the next turn.", "a steer that became the next turn is announced in the composer's status line");
    host.fellBack = false;
    await page.click(".mode-toggle button:text-is('Steer')");
    check((await page.getAttribute(".mode-toggle button:text-is('Steer')", "aria-pressed")) === "true" && (await page.textContent("button.send-button")) === "Steer", "the Steer toggle is pressed and the send button says Steer");
    // A refused send keeps the text and says why.
    host.failSend = true;
    await page.fill(box, "This one fails");
    await page.press(box, "Enter");
    await page.waitForSelector(".composer-error[role=alert]");
    check((await page.textContent(".composer-error")) === "The Core refused it." && (await page.inputValue(box)) === "This one fails", "a refused message stays in the composer, with the reason as an alert");
    host.failSend = false;

    // The model picker sends the pick to the host, which remembers it.
    await page.evaluate(() => {
      const select = document.querySelectorAll(".composer-pickers vscode-single-select")[1];
      select.value = "ollama/qwen3";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(100);
    const picked = sent("chat.updateSession").at(-1);
    check(picked?.sessionId === SESSION && picked.patch.model === "ollama/qwen3", `picking a model updates the session (${JSON.stringify(picked)})`);
    check((await page.$$(".composer-pickers vscode-single-select")).length === 3, "the effort picker shows for a model with effort levels");

    // Thinking is collapsed until opened; a steering message that never arrived can be sent again.
    check((await page.$eval("details.reasoning", (node) => node.open)) === false, "thinking starts collapsed");
    await page.click("details.reasoning summary");
    check((await page.$eval("details.reasoning", (node) => node.open)) === true && (await page.isVisible(".reasoning-text")), "clicking Thinking opens it");
    await page.click("button.link-button:text-is('Send as a new turn')");
    await page.waitForTimeout(100);
    check(sent("chat.send").at(-1)?.text === "And the signing step" && sent("chat.send").at(-1)?.mode === "queue", "Send as a new turn queues the undelivered steering message");

    // Pin, export, and search.
    await page.click("button.tool-button:text-is('Pin')");
    await page.waitForTimeout(100);
    check(sent("chat.updateSession").at(-1)?.patch.pinned === false, "Pin on a pinned session unpins it");
    await page.click("button.tool-button:text-is('Export…')");
    await page.waitForTimeout(100);
    check(sent("chat.export").at(-1)?.sessionId === SESSION, "Export asks the host to export the session");
    await page.click("button.tool-button:text-is('Search')");
    await page.fill(".session-search input[type=search]", "build");
    await page.waitForSelector(".search-results mark");
    check((await page.textContent(".search-results mark")) === "build" && sent("core.call").some((message) => message.route === "searchSessions" && message.request.query.q === "build"), "search asks the Core and marks the matched words");
    await page.click(".search-result:has-text('Another build')");
    await page.waitForTimeout(100);
    check(sent("chat.select").at(-1)?.sessionId === OTHER_SESSION && (await page.$(".session-search")) === null, "picking a result shows that session and closes the search");
    // Rename: Enter saves, Escape cancels.
    await page.click("button.tool-button:text-is('Rename')");
    await page.fill(".rename-form input", "The build, explained");
    await page.press(".rename-form input", "Enter");
    await page.waitForTimeout(100);
    check(sent("chat.updateSession").at(-1)?.patch.title === "The build, explained" && (await page.$(".rename-form")) === null, "the rename form saves on Enter and closes");
    check(host.problems.length === 0, `the composer checks run without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }


  // 7. Session tabs and attention cards (task 3.3, R2.5, R2.12): axe in every theme with the
  // cards open, the tab keys, answering by button and by text, a card of another session, the
  // live region for a new card, focus after a card goes away, and the mode picker.
  for (const theme of Object.keys(BODY_CLASS)) {
    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const host = await openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: chatFixture() });
    await host.page.waitForSelector(".attention-card", { timeout: 20_000 });
    const violations = await axe(host.page);
    check(violations.length === 0, `axe-core finds no violations with the session tabs and three attention cards (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
    await context.close();
  }
  {
    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const host = await openWebview(context, { entry: "chat", theme: "dark", surface: "sidebar", chat: chatFixture() });
    const { page } = host;
    await page.waitForSelector(".attention-card", { timeout: 20_000 });
    const sent = (type) => host.sent.filter((message) => message.type === type);

    const tabs = await page.$$eval("[role=tablist] [role=tab]", (nodes) => nodes.map((node) => ({ text: node.textContent, selected: node.getAttribute("aria-selected"), tabIndex: node.tabIndex })));
    check(tabs.length === 2 && tabs[0].selected === "true" && tabs[0].tabIndex === 0 && tabs[1].tabIndex === -1, `each open session has a tab, with one tab stop on the session shown (${JSON.stringify(tabs)})`);
    check(tabs[0].text.includes("Waiting on you") && tabs[0].text.includes("2 cards") && tabs[1].text.includes("1 card"), `a tab says its session's status and waiting cards in words (${JSON.stringify(tabs.map((tab) => tab.text))})`);
    await page.focus("[role=tab][aria-selected=true]");
    await page.keyboard.press("ArrowRight");
    const focusedTab = await page.evaluate(() => document.activeElement?.textContent ?? "");
    check(focusedTab.includes("Another session") && sent("chat.select").length === 0, "Arrow Right moves focus to the next tab without switching sessions");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    check(sent("chat.select").at(-1)?.sessionId === OTHER_SESSION, "Enter on a tab shows that session");
    await page.keyboard.press("Home");
    check((await page.evaluate(() => document.activeElement?.textContent ?? "")).includes("Explain the build"), "Home moves focus to the first tab");

    const headings = await page.$$eval(".attention-card .attention-heading", (nodes) => nodes.map((node) => node.textContent));
    check(JSON.stringify(headings) === JSON.stringify(["The agent asks", "Review the changes", "Permission needed"]), `the session shown's cards come first (${JSON.stringify(headings)})`);
    check((await page.textContent(".attention-tray-heading")) === "Needs your attention (3)", "the tray says how many cards wait");
    check((await page.textContent(".attention-card.permission .attention-session")).includes("In Another session"), "a card of another session says where it's from");
    await page.click(".attention-card.permission button:text-is('Open session')");
    await page.waitForTimeout(100);
    check(sent("chat.select").at(-1)?.sessionId === OTHER_SESSION, "Open session on another session's card shows that session");

    // A typed answer to the question.
    await page.fill(".attention-card.question input", "SQLite, in the build folder");
    await page.press(".attention-card.question input", "Enter");
    await page.waitForTimeout(100);
    const typed = sent("chat.answerAttention").at(-1);
    check(typed?.attentionId === QUESTION_CARD.id && typed.answer.text === "SQLite, in the build folder" && typed.answer.optionId === undefined, `Enter in a question's answer box sends the typed answer (${JSON.stringify(typed)})`);
    // A button answer, then the card leaves (answered here or anywhere): focus moves to the next card.
    await page.focus(".attention-card.question button:has-text('SQLite')");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    check(sent("chat.answerAttention").at(-1)?.answer.optionId === "o1", "an option button sends that option");
    await host.patch([{ op: "attention", attention: { ...QUESTION_CARD, status: "answered", answer: { optionId: "o1", text: null }, resolvedAt: "2026-09-26T10:06:00.000Z" } }]);
    await page.waitForFunction(() => document.querySelectorAll(".attention-card").length === 2);
    const focused = await page.evaluate(() => ({ inCard: document.activeElement?.closest(".attention-card")?.className ?? null, text: document.activeElement?.textContent ?? "" }));
    check(focused.inCard?.includes("review") === true && focused.text === "Approve changes", `focus moves to the next card when the focused one is answered (${JSON.stringify(focused)})`);
    check((await page.textContent(".attention-tray-heading")) === "Needs your attention (2)", "the answered card leaves the tray");

    // A new card is announced once, with its session when it's another one.
    const hook = card(4, OTHER_SESSION, { kind: "hook", options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }], detail: { hook: "lint", event: "PreToolUse", toolName: "shell", reason: "It runs outside the workspace." } });
    await host.patch([{ op: "attention", attention: hook }]);
    await page.waitForFunction(() => document.querySelectorAll(".attention-card").length === 3);
    await page.waitForTimeout(100);
    check((await liveTexts(page)).at(-1) === "Needs your attention in Another session: The lint hook asks before shell.", `a new card is announced with its session (${JSON.stringify((await liveTexts(page)).at(-1))})`);
    const violations = await axe(page);
    check(violations.length === 0, `axe-core finds no violations after cards come and go${violations.length ? `: ${violations.join("; ")}` : ""}`);

    // The last cards go: focus falls back to the composer.
    await page.focus(".attention-card.review button");
    await host.patch([{ op: "attentionAll", attention: [] }]);
    await page.waitForFunction(() => document.querySelector(".attention-tray") === null);
    check(await page.evaluate(() => document.activeElement?.classList.contains("composer-input") === true), "when the last card goes, focus moves to the composer");

    // The mode picker switches the session between Autopilot and Supervised.
    await page.evaluate(() => {
      const select = document.querySelector(".session-mode vscode-single-select");
      select.value = "supervised";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(100);
    const mode = sent("chat.updateSession").at(-1);
    check(mode?.sessionId === SESSION && mode.patch.mode === "supervised", `the mode picker sets the session's mode (${JSON.stringify(mode)})`);
    check(host.problems.length === 0, `the tabs and cards run without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }
  // 8. Restore to here (task 3.5, R11.2): a finished session offers it on each prompt, and a
  // restored one shows the banner with Undo restore. axe in every theme, and the keyboard.
  const restoreFixture = (restored) => ({
    rev: 1,
    sessions: [summary(SESSION, "Explain the build", "completed", restored ? { revert: { turnId: turnId(2), files: ["build/build.mjs", "README.md"] } } : {})],
    activeSessionId: SESSION,
    loading: false,
    defaults: DEFAULTS,
    attention: [],
    messages: [user(1, "Edit the build"), reply(1, [{ type: "tool", toolCallId: "call_w", name: "write", status: "completed" }, { type: "text", text: "Edited build.mjs." }])],
  });
  for (const theme of Object.keys(BODY_CLASS)) {
    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const host = await openWebview(context, { entry: "chat", theme, surface: "sidebar", chat: restoreFixture(true) });
    await host.page.waitForSelector(".restore-banner", { timeout: 20_000 });
    const violations = await axe(host.page);
    check(violations.length === 0, `axe-core finds no violations with Restore to here and the restore banner (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
    await context.close();
  }
  {
    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const host = await openWebview(context, { entry: "chat", theme: "dark", surface: "sidebar", chat: restoreFixture(false) });
    const { page } = host;
    await page.waitForSelector(".message-actions button", { timeout: 20_000 });
    const sent = (type) => host.sent.filter((message) => message.type === type);
    await page.focus(".message-actions button");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    const reverted = sent("chat.revert").at(-1);
    check(reverted?.sessionId === SESSION && reverted.turnId === turnId(1), `Enter on Restore to here asks the host to restore to that prompt (${JSON.stringify(reverted)})`);
    await host.patch([{ op: "sessions", activeSessionId: SESSION, sessions: restoreFixture(true).sessions }]);
    await page.waitForSelector(".restore-banner", { timeout: 10_000 });
    const banner = await page.textContent(".restore-banner");
    check(banner?.includes("2 files were put back") === true && (await page.getAttribute(".restore-banner", "role")) === "status", `the banner says what was restored, as a status (${JSON.stringify(banner)})`);
    await page.focus(".restore-banner button");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    check(sent("chat.unrevert").at(-1)?.sessionId === SESSION, "Enter on Undo restore asks the host to undo it");
    await page.click(".restore-banner button:text-is('Show changes')");
    await page.waitForTimeout(100);
    check(host.sent.some((message) => message.type === "command.run" && message.command === "mermaide.changes.focus"), "Show changes opens the Changes view");
    check(host.problems.length === 0, `Restore to here runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }

  // The Usage panel with a session's receipt open.
  for (const theme of Object.keys(BODY_CLASS)) {
    const context = await browser.newContext();
    const host = await openWebview(context, { entry: "usage", theme, chat: chatFixture() });
    const { page } = host;
    await page.waitForSelector(READY.usage, { timeout: 20_000 });
    // Loads run once per real input change, not once per render: the fetches settle, and a new
    // grouping is one more load (three getUsage calls, the latest session already known).
    const usageCalls = () => host.sent.filter((message) => message.type === "core.call" && message.route === "getUsage").length;
    await page.waitForTimeout(1_000);
    const settled = usageCalls();
    await page.waitForTimeout(1_000);
    check(settled > 0 && usageCalls() === settled, `usage (${theme}) stops fetching once loaded (${settled} then ${usageCalls()} getUsage calls)`);
    await page.evaluate(() => {
      const select = document.querySelector("vscode-single-select");
      select.value = "session";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(1_000);
    check(usageCalls() - settled === 3, `usage (${theme}) loads once when the grouping changes (${usageCalls() - settled} getUsage calls)`);
    const button = await page.waitForSelector(`button[aria-label="Show the receipt for ${SESSION}"]`, { timeout: 20_000 }).catch(() => undefined);
    await button?.click();
    const receipt = await page.waitForSelector(".receipt", { timeout: 20_000 }).catch(() => undefined);
    check(receipt !== undefined, `usage (${theme}) opens a session's receipt`);
    const violations = await axe(page);
    check(violations.length === 0, `axe-core finds no violations in usage with a receipt open (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
    await context.close();
  }

  // 8. Connectors (task 4.2): the three-way diff of a sync conflict, with axe in every theme, and
  // the keyboard: open it, pick a side for the conflicting lines, and save the merge.
  for (const theme of Object.keys(BODY_CLASS)) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const host = await openWebview(context, { entry: "connectors", theme, chat: chatFixture() });
    const { page } = host;
    await page.waitForSelector(READY.connectors, { timeout: 20_000 });
    const compare = page.locator("vscode-button", { hasText: "Compare" });
    await compare.focus();
    await page.keyboard.press("Enter");
    const opened = await page.waitForSelector(".conflict-view fieldset.conflict", { timeout: 20_000 }).catch(() => undefined);
    check(opened !== undefined, `connectors (${theme}) opens the three-way diff from the keyboard`);
    const columns = await page.$$eval(".conflict-view fieldset.conflict pre", (nodes) => nodes.map((node) => node.textContent));
    check(JSON.stringify(columns) === JSON.stringify(["- Node 24", "- Node 24.21", "- Node 22"]), `the conflict shows base, .mermaide, and Kiro lines side by side (${JSON.stringify(columns)})`);
    check((await page.$$eval(".chunk.changed", (nodes) => nodes.map((node) => node.textContent))).some((text) => text.includes("Changed in Kiro only") && text.includes("- Playwright")), "a change on one side only is shown as merging cleanly");
    const violations = await axe(page);
    check(violations.length === 0, `axe-core finds no violations in connectors with a three-way diff open (${theme})${violations.length ? `: ${violations.join("; ")}` : ""}`);
    if (theme === "dark") {
      await page.focus(".conflict-view input[type=radio]");
      await page.keyboard.press("Space");
      const save = page.locator("vscode-button", { hasText: "Save the merge to both sides" });
      await save.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector(".conflict-view") === null, undefined, { timeout: 20_000 }).catch(() => undefined);
      const resolved = host.sent.find((message) => message.type === "core.call" && message.route === "resolveConnectorConflict");
      check(resolved?.request?.body?.take === "merged" && resolved.request.body.content === "# Tech\n- Node 24.21\n- Vitest\n- Playwright\n", `picking .mermaide's lines and saving sends the merged file (${JSON.stringify(resolved?.request?.body)})`);
      check((await page.textContent("main"))?.includes("Resolved. Both copies now match.") === true, "the view says the conflict is resolved");
      const importButton = page.locator("vscode-button", { hasText: "Import once" });
      await importButton.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector("ul.skipped li", { timeout: 20_000 }).catch(() => undefined);
      check((await page.textContent("main"))?.includes("Imported Kiro: 1 files copied, 0 already there, 1 not copied") === true, "Import once reports what it copied and lists what it didn't");
      const afterImport = await axe(page);
      check(afterImport.length === 0, `axe-core finds no violations after an import${afterImport.length ? `: ${afterImport.join("; ")}` : ""}`);
    }
    check(host.problems.length === 0, `connectors (${theme}) runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }

  // 9. The guided hook form (task 4.6, R5.7): axe in every theme with the form's errors showing,
  // and the whole form from the keyboard: Tab to the name, a save attempt that marks the empty
  // command, matcher suggestions from the alias table, the action radios with the arrow keys, and
  // a save that sends the entry to the Core.
  for (const theme of Object.keys(BODY_CLASS)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 1100 } });
    const host = await openWebview(context, { entry: "hooks", theme, chat: chatFixture() });
    const { page } = host;
    await page.waitForSelector(READY.hooks, { timeout: 20_000, state: "attached" });
    const options = await page.$$eval("#hook-edit option", (nodes) => nodes.map((node) => node.textContent));
    check(JSON.stringify(options) === JSON.stringify(["New hook", "Edit Lint on save (Workspace)"]), `the form offers editable hooks only, not Kiro's read in place (${JSON.stringify(options)})`);
    // Tab from the top reaches the name field.
    await page.focus("body");
    let tabs = 0;
    while (tabs < 10 && (await page.evaluate(() => document.activeElement?.id)) !== "hook-name") {
      await page.keyboard.press("Tab");
      tabs++;
    }
    check((await page.evaluate(() => document.activeElement?.id)) === "hook-name", `Tab reaches the hook's name (${theme})`);
    await page.keyboard.type("Lint on save 2");
    const save = page.locator("vscode-button", { hasText: "Create hook" });
    await save.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#hook-command-error", { timeout: 5_000 }).catch(() => undefined);
    const marked = await page.evaluate(() => ({ invalid: document.getElementById("hook-command")?.getAttribute("aria-invalid"), described: document.getElementById("hook-command")?.getAttribute("aria-describedby"), error: document.getElementById("hook-command-error")?.textContent, alert: document.querySelector("[role=alert]")?.textContent }));
    check(marked.invalid === "true" && marked.described?.includes("hook-command-error") === true && marked.error === "can't be empty" && marked.alert === "Fix the fields marked above, then save again.", `a save with an empty command marks the field and says why (${theme}: ${JSON.stringify(marked)})`);
    check(!host.sent.some((message) => message.type === "core.call" && message.route === "changeHooks"), `an invalid hook isn't sent to the Core (${theme})`);
    const invalid = await axe(page);
    check(invalid.length === 0, `axe-core finds no violations in the hook form with errors showing (${theme})${invalid.length ? `: ${invalid.join("; ")}` : ""}`);
    if (theme === "dark") {
      await page.selectOption("#hook-trigger", "PreToolUse");
      const suggestions = await page.$$eval("#hook-matcher-suggestions option", (nodes) => nodes.map((node) => node.getAttribute("value")));
      check(["^(write|edit)$", "write", "fs_write", "str_replace", "executeBash"].every((name) => suggestions.includes(name)), `tool triggers suggest Mermaide's tool names and Kiro's aliases (${JSON.stringify(suggestions)})`);
      await page.focus("#hook-matcher");
      await page.keyboard.type("^(write|edit)$");
      await page.focus("#hook-command");
      await page.keyboard.type("npm run lint");
      await page.focus("#hook-timeout");
      await page.keyboard.type("0");
      await page.keyboard.press("Tab");
      check((await page.textContent("#hook-timeout-error")) === "must be at least 1", "the timeout is checked against the schema as you type");
      await page.focus("#hook-timeout");
      await page.keyboard.press("Backspace");
      await page.keyboard.type("90");
      check((await page.$("#hook-timeout-error")) === null, "the timeout's error goes once it's fixed");
      // The action radios move with the arrow keys; the agent prompt replaces the command.
      await page.focus("input[name=hook-action][value=command]");
      await page.keyboard.press("ArrowDown");
      check((await page.$("#hook-prompt")) !== null && (await page.$("#hook-command")) === null, "the arrow keys switch the action to an agent prompt");
      await page.keyboard.press("ArrowUp");
      check((await page.inputValue("#hook-command")) === "npm run lint", "switching back keeps the command");
      await save.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector("main")?.textContent?.includes("It applies now, without a restart."), undefined, { timeout: 5_000 }).catch(() => undefined);
      const sent = host.sent.find((message) => message.type === "core.call" && message.route === "changeHooks");
      const expected = { op: "create", scope: "workspace", hook: { name: "Lint on save 2", trigger: "PreToolUse", matcher: "^(write|edit)$", action: { type: "command", command: "npm run lint", timeout: 90 } } };
      check(JSON.stringify(sent?.request?.body) === JSON.stringify(expected), `saving sends the entry to the Core (${JSON.stringify(sent?.request?.body)})`);
      check((await page.inputValue("#hook-name")) === "", "after a create the form is empty again");
      const after = await axe(page);
      check(after.length === 0, `axe-core finds no violations after a save${after.length ? `: ${after.join("; ")}` : ""}`);
    }
    check(host.problems.length === 0, `hooks (${theme}) runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }

  // 10. The Privacy page (task 4.9, R24.2, R24.3): axe in every theme with the allowlist's error
  // showing, and the page from the keyboard: Tab to the local-only toggle and turn it on with
  // Space, add and remove allowed hosts, filter the activity by host, reach the tables, and load
  // older requests. The toggle goes through the host (`network.set`), never the Core directly.
  for (const theme of Object.keys(BODY_CLASS)) {
    NETWORK.localOnly = false;
    NETWORK.allowHosts = ["gpu.lan"];
    const context = await browser.newContext({ viewport: { width: 1100, height: 1100 } });
    let releaseFilter;
    const filterResponse = new Promise(resolve => { releaseFilter = resolve; });
    const host = await openWebview(context, { entry: "privacy", theme, chat: chatFixture(), answer: (route, request) => {
      if (route === "getEgressLog" && request.query.host === "api.github.com" && request.query.summary === "true") return filterResponse.then(() => answerRoute(route, request));
      return answerRoute(route, request);
    } });
    const { page } = host;
    await page.waitForSelector(READY.privacy, { timeout: 20_000 });
    await page.waitForSelector("#local-only:not([disabled])", { timeout: 20_000 });
    check((await page.textContent("main"))?.includes("requests made by Code-OSS itself (such as Open VSX and update checks) and by third-party extensions") === true, `privacy (${theme}) says what the audit log doesn't cover`);
    await page.focus("#allow-host");
    await page.keyboard.type("bad/host");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#allow-host-error", { timeout: 5_000 }).catch(() => undefined);
    const marked = await page.evaluate(() => ({ invalid: document.getElementById("allow-host")?.getAttribute("aria-invalid"), described: document.getElementById("allow-host")?.getAttribute("aria-describedby"), error: document.getElementById("allow-host-error")?.textContent }));
    check(marked.invalid === "true" && marked.described?.includes("allow-host-error") === true && marked.error?.includes("bad/host") === true, `an allowlist entry that isn't a host is marked and explained (${theme}: ${JSON.stringify(marked)})`);
    check(!host.sent.some((message) => message.type === "network.set"), `an invalid host isn't sent (${theme})`);
    const invalid = await axe(page);
    check(invalid.length === 0, `axe-core finds no violations in privacy with the allowlist error showing (${theme})${invalid.length ? `: ${invalid.join("; ")}` : ""}`);
    if (theme === "dark") {
      await page.fill("#allow-host", "");
      // Tab from the top reaches the toggle; Space turns local-only on through the host.
      // Start from the page's heading (the sequential focus start point would otherwise stay at the host field).
      await page.evaluate(() => {
        const heading = document.querySelector("h1");
        heading.tabIndex = -1;
        heading.focus();
      });
      let tabs = 0;
      const seen = [];
      while (tabs < 10 && (await page.evaluate(() => document.activeElement?.id)) !== "local-only") {
        await page.keyboard.press("Tab");
        seen.push(await page.evaluate(() => `${document.activeElement?.tagName}#${document.activeElement?.id}`));
        tabs++;
      }
      check((await page.evaluate(() => document.activeElement?.id)) === "local-only" && tabs === 1, `Tab from the top reaches the local-only toggle first (${JSON.stringify(seen)})`);
      await page.keyboard.press("Space");
      await page.waitForFunction(() => document.querySelector("main")?.textContent?.includes("Local-only mode is on."), undefined, { timeout: 5_000 }).catch(() => undefined);
      const toggled = host.sent.find((message) => message.type === "network.set");
      check(toggled?.localOnly === true && JSON.stringify(toggled.allowHosts) === JSON.stringify(["gpu.lan"]), `Space on the toggle asks the host to turn local-only on (${JSON.stringify(toggled)})`);
      check(!host.sent.some((message) => message.type === "core.call" && message.route === "putNetworkMode"), "the page never calls putNetworkMode itself");
      check((await page.textContent("main"))?.includes("Local-only mode is on. 1 open connections to other hosts were closed.") === true, "the page says local-only is on and what it closed");
      check((await page.isChecked("#local-only")) === true, "the toggle shows local-only on");
      // Add a host with Enter, then remove the first one with its Remove button.
      await page.focus("#allow-host");
      await page.keyboard.type("10.0.0.5, GPU.lan");
      await page.keyboard.press("Enter");
      await page.waitForSelector("ul.hosts li:nth-child(2)", { timeout: 5_000 }).catch(() => undefined);
      const added = host.sent.filter((message) => message.type === "network.set").at(-1);
      check(JSON.stringify(added?.allowHosts) === JSON.stringify(["gpu.lan", "10.0.0.5"]), `Enter adds the new host and skips one already listed (${JSON.stringify(added?.allowHosts)})`);
      const remove = page.locator('vscode-button[aria-label="Remove gpu.lan"]');
      await remove.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll("ul.hosts li").length === 1, undefined, { timeout: 5_000 }).catch(() => undefined);
      const removed = host.sent.filter((message) => message.type === "network.set").at(-1);
      check(JSON.stringify(removed?.allowHosts) === JSON.stringify(["10.0.0.5"]) && removed?.localOnly === true, `Remove drops that host and keeps local-only on (${JSON.stringify(removed)})`);
      // Filter the activity by host from the keyboard.
      await page.focus("#filter-host");
      await page.keyboard.type("api.github.com");
      await page.keyboard.press("Enter");
      for (let tries = 0; tries < 100 && !host.sent.some((message) => message.route === "getEgressLog" && message.request?.query?.host === "api.github.com"); tries++) await page.waitForTimeout(20);
      await page.waitForFunction(() => document.querySelector("main")?.getAttribute("aria-busy") === "true");
      releaseFilter();
      const filtered = host.sent.filter((message) => message.type === "core.call" && message.route === "getEgressLog").at(-1);
      check(filtered?.request?.query?.host === "api.github.com" && filtered.request.query.summary === "true", `Enter in the host filter reloads the activity for that host (${JSON.stringify(filtered?.request?.query)})`);
      // The tables are keyboard-scrollable regions.
      const regions = await page.$$eval(".table-wrap[tabindex='0']", (nodes) => nodes.map((node) => node.getAttribute("aria-label")));
      check(JSON.stringify(regions) === JSON.stringify(["Requests per host", "Requests"]), `the summary and activity tables can be focused to scroll (${JSON.stringify(regions)})`);
      const older = page.locator("vscode-button", { hasText: "Load older requests" });
      await page.waitForFunction(() => {
        const button = [...document.querySelectorAll("vscode-button")].find((node) => node.textContent.includes("Load older requests"));
        const idle = document.querySelector("main")?.getAttribute("aria-busy") === "false";
        if (button && !button.disabled && idle) button.focus();
        return button && !button.disabled && idle && button.matches(":focus-within");
      });
      await older.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector("main")?.textContent?.includes("registry.npmjs.org:443"), undefined, { timeout: 5_000 }).catch(() => undefined);
      const paged = host.sent.filter((message) => message.type === "core.call" && message.route === "getEgressLog").at(-1);
      check(paged?.request?.query?.cursor === 512 && paged.request.query.summary === "false", `Load older requests asks for the next page after the cursor (${JSON.stringify(paged?.request?.query)})`);
      check((await page.textContent("main"))?.includes("registry.npmjs.org:443") === true && (await page.$('vscode-button:has-text("Load older requests")')) === null, "older requests are added below, and the button goes at the start of the log");
      const after = await axe(page);
      check(after.length === 0, `axe-core finds no violations in privacy after toggling and paging${after.length ? `: ${after.join("; ")}` : ""}`);
    }
    check(host.problems.length === 0, `privacy (${theme}) runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }

  // 4. Reduced motion and high contrast follow the user's settings.
  {
    for (const reducedMotion of ["reduce", "no-preference"]) {
      const context = await browser.newContext({ reducedMotion });
      const chat = chatFixture();
      chat.messages.push(user(9, "Working?"), reply(9, [], "calling_model"));
      const host = await openWebview(context, { entry: "chat", theme: "high-contrast", surface: "editor", chat });
      await host.page.waitForSelector(".turn-state.calling_model");
      const animation = await host.page.$eval(".turn-state.calling_model", (node) => getComputedStyle(node, "::after").animationName);
      check(reducedMotion === "reduce" ? animation === "none" : animation === "chat-dots", `the working indicator ${reducedMotion === "reduce" ? "doesn't animate with reduced motion" : "animates without it"} (${animation})`);
      if (reducedMotion === "reduce") {
        const border = await host.page.$eval("article.message", (node) => getComputedStyle(node).borderBottomStyle);
        check(border === "solid", "high-contrast themes draw borders between messages");
      }
      await context.close();
    }
  }

  // 5. A 2,000-message session (R41.5): only the messages near the viewport are rendered, and
  // the keyboard still reaches every one.
  {
    const context = await browser.newContext({ viewport: { width: 700, height: 900 } });
    const chat = longChatFixture(1000);
    const started = Date.now();
    const host = await openWebview(context, { entry: "chat", theme: "dark", surface: "editor", chat });
    const { page } = host;
    await page.waitForSelector("article[aria-posinset='2000']", { timeout: 20_000 });
    const loaded = Date.now() - started;
    const rendered = await page.$$eval("article", (nodes) => nodes.length);
    check(rendered > 0 && rendered < 80, `a 2,000-message session renders ${rendered} messages, not all of them (loaded in ${loaded} ms)`);
    const setSize = await page.$eval("article", (node) => node.getAttribute("aria-setsize"));
    check(setSize === "2000", "every rendered message says where it is among all 2,000");
    // Stream 300 deltas into the newest reply and time how long the view takes to show them.
    const last = `${turnId(1000)}:assistant`;
    await host.patch([{ op: "upsert", message: reply(1000, [{ type: "text", text: "Answer 1000:" }], "calling_model") }]);
    const streamStart = await page.evaluate(() => performance.now());
    await page.evaluate(
      ({ id, base }) => {
        for (let index = 0; index < 300; index++) window.postMessage({ type: "chat.patch", base: base + index, rev: base + index + 1, ops: [{ op: "append", id, text: ` word${index}` }] }, "*");
      },
      { id: last, base: host.rev },
    );
    host.rev += 300;
    await page.waitForFunction((key) => document.querySelector(`article[data-key="${key}"]`)?.textContent?.includes("word299"), last, { timeout: 20_000 });
    const streamMs = (await page.evaluate(() => performance.now())) - streamStart;
    check(streamMs < 5000, `300 streamed deltas into a 2,000-message session show in ${Math.round(streamMs)} ms`);
    await page.focus(`article[data-key="${last}"]`);
    await page.keyboard.press("Home");
    const top = await page.evaluate(() => ({ at: document.activeElement?.getAttribute("aria-posinset"), scrolled: document.querySelector(".message-scroller")?.scrollTop }));
    check(top.at === "1" && top.scrolled === 0, `Home from the newest message reaches the first of 2,000 (${JSON.stringify(top)})`);
    check((await page.$$eval("article", (nodes) => nodes.length)) < 80, "after jumping, still only the messages near the viewport are rendered");
    // Scroll through and back: every range is laid out from measured heights, never collapsed.
    for (const where of ["middle", "bottom", "top"]) {
      await page.$eval(".message-scroller", (node, to) => {
        node.scrollTop = to === "top" ? 0 : to === "middle" ? node.scrollHeight / 2 : node.scrollHeight;
      }, where);
      await page.waitForTimeout(250);
      const layout = await page.evaluate(() => ({ rendered: document.querySelectorAll("article").length, feed: document.querySelector(".message-feed")?.getBoundingClientRect().height ?? 0, viewport: document.querySelector(".message-scroller")?.clientHeight ?? 0 }));
      const overlapping = await overlaps(page);
      check(layout.rendered >= 5 && layout.rendered < 80 && layout.feed > layout.viewport * 20 && overlapping.length === 0, `scrolled to the ${where}, the list renders a window of messages without overlaps (${JSON.stringify({ ...layout, overlapping: overlapping.length })})`);
    }
    check(host.problems.length === 0, `the long session runs without errors${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    await context.close();
  }
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll webview checks passed.");
