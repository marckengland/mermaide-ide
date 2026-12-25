#!/usr/bin/env node
import { prepareMarketplaceFixture, verifyMarketplace } from "./marketplace-smoke.mjs";
import { prepareExtensionApiProbe, verifyExtensionApi } from "./extension-api-smoke.mjs";
import { verifyPlugins } from "./plugins-smoke.mjs";
import { verifyPackages } from "./packages-smoke.mjs";
import { verifyCrew } from "./crew-smoke.mjs";
import { verifyAudit } from "./audit-smoke.mjs";
import { verifyMessagingSetup } from "./messaging-smoke.mjs";
import { verifyRemoteDaemon } from "./remote-daemon-smoke.mjs";
import { memoryReply, verifyMemory } from "./memory-smoke.mjs";
import { jobsReply, verifyDurableJobs } from "./jobs-smoke.mjs";
import { verifyDaemon } from "./daemon-smoke.mjs";
import { verifyDoctor } from "./doctor-smoke.mjs";
import { prepareDisplayLanguage, verifyDisplayLanguage } from "./localization-smoke.mjs";
import { verifyLocalModels } from "./local-models-smoke.mjs";
import { verifyGitWorkflow } from "./git-workflow-smoke.mjs";
import { researchReply, verifyResearch } from "./research-smoke.mjs";
import { codeReviewReply, verifyCodeReview } from "./code-review-smoke.mjs";
import { verifyBilling } from "./billing-smoke.mjs";
import { verifyAutoRouting } from "./auto-routing-smoke.mjs";
import { focusQuickPickChoice, nativeCommandFocusExpression, quickPickChoice } from "./smoke-quick-pick.mjs";
// Verify a built Mermaide (task 1.2 "done when"):
//   1. the CLI reports the pinned Code-OSS version,
//   2. an extension installs from Open VSX,
//   3. the app launches and stays up, and
//   4. nothing it sends goes to Microsoft (every request is routed through a recording proxy), and
//   5. the built-in Copilot extension and its chat setup UI are gone (00-cloud-remove-copilot).
// SPDX-License-Identifier: Apache-2.0
//
// Usage: node build/scripts/verify-build.mjs [--app <path>] [--seconds 30] [--startup-smoke]
// On Linux, run the full smoke with build/scripts/verify-linux.sh.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { homeEnv, log, readUpstream, repoRoot, target, workRoot } from "./lib.mjs";
import { startRecorder } from "./network-recorder.mjs";
import { appRootOf } from "./bundle-core.mjs";
import { approvePackagedFixture, verifyEditorIntegration } from "./editor-integration-smoke.mjs";
import { seedSpecWorkflow, specReviewer, specWorkflowModel, verifySpecWorkflow } from "./spec-workflow-smoke.mjs";
import { verifyGoals } from "./goals-smoke.mjs";
import { customAgentReply, verifyCustomAgents } from "./custom-agents-smoke.mjs";
import { verifyCustomCommands } from "./custom-commands-smoke.mjs";
import { pearlReply, verifyPearls } from "./pearls-smoke.mjs";
import { verifyWorktrees } from "./worktrees-smoke.mjs";
import { verifyExternalAgents } from "./external-agents-smoke.mjs";
import { verifyFocus } from "./focus-smoke.mjs";
import { verifyBoard } from "./board-smoke.mjs";
import { stopVerificationApp } from "./verify-process.mjs";
import { verifyBudgets } from "./budgets-smoke.mjs";
import { decisionSmokeModel, verifyDecisions } from "./decisions-smoke.mjs";
import { verifyStorage } from "./storage-smoke.mjs";
import { verifyCompanion } from "./companion-smoke.mjs";
import { verifyCommandsAndCli } from "./commands-cli-smoke.mjs";
import { seedOnboardingProfile, verifyOnboarding } from "./onboarding-smoke.mjs";
import { gitEnvironment } from "../../core/packages/cli/src/git-workflow/executor.ts";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";

const { values } = parseArgs({ options: { app: { type: "string" }, seconds: { type: "string", default: "30" }, extension: { type: "string", default: "redhat.vscode-yaml" }, "startup-smoke": { type: "boolean" } } });
const startupSmoke = values["startup-smoke"] === true;
if (startupSmoke) log("Startup smoke: packaged launch, Core health and restart, gallery, and network checks");
const { codeOss } = readUpstream();
const { platform, arch } = target();
if (platform === "linux" && !startupSmoke) {
  const { username, homedir: accountHome } = userInfo();
  if (!/^mermaide-smoke-\d+$/.test(username) || process.env.MERMAIDE_VERIFY_LINUX_USER !== username || homedir() !== accountHome) {
    throw new Error("The full Linux smoke requires the disposable systemd user session from build/scripts/verify-linux.sh.");
  }
}
const outDir = values.app ?? join(workRoot, `VSCode-${platform}-${arch}`);

/** The GUI executable and the CLI launcher for each platform's build layout. */
function locate() {
  if (platform === "darwin") {
    const app = readdirSync(outDir).find((name) => name.endsWith(".app"));
    if (!app) throw new Error(`No .app in ${outDir}`);
    const macos = join(outDir, app, "Contents", "MacOS");
    const executable = join(macos, readdirSync(macos)[0] ?? "");
    return { executable, cli: join(outDir, app, "Contents", "Resources", "app", "bin", "mermaide") };
  }
  if (platform === "win32") return { executable: join(outDir, "Mermaide.exe"), cli: join(outDir, "bin", "mermaide.cmd") };
  return { executable: join(outDir, "mermaide"), cli: join(outDir, "bin", "mermaide") };
}

/**
 * Run a command without blocking the event loop: the recording proxy lives in this process,
 * so a synchronous child would deadlock against it.
 */
function exec(command, args, { timeoutMs, environment = env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: environment, shell, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr: stderr.split("\n").filter((line) => !/DeprecationWarning|trace-deprecation/.test(line)).join("\n") });
    });
  });
}

/**
 * Windows: the TCP connections owned by `pid` and every process under it (the renderers, the
 * extension host, and the Core it starts), as `address:port` (`[address]:port` for IPv6).
 */
const WINDOWS_CONNECTIONS = `
$children = @{}
foreach ($p in Get-CimInstance Win32_Process) { $children[[int]$p.ParentProcessId] += @([int]$p.ProcessId) }
$tree = @{}; $queue = [System.Collections.Queue]::new(); $queue.Enqueue([int]$env:MERMAIDE_VERIFY_PID)
while ($queue.Count -gt 0) { $id = $queue.Dequeue(); if ($tree.ContainsKey($id)) { continue }; $tree[$id] = $true; foreach ($c in $children[$id]) { if ($c -ne $id) { $queue.Enqueue($c) } } }
Get-NetTCPConnection -State Established,SynSent -ErrorAction SilentlyContinue | Where-Object { $tree.ContainsKey([int]$_.OwningProcess) } | ForEach-Object { if ($_.RemoteAddress.Contains(':')) { "[$($_.RemoteAddress)]:$($_.RemotePort)" } else { "$($_.RemoteAddress):$($_.RemotePort)" } }
`;

/** Loopback endpoints: the recording proxy, DevTools, the Core, and the fake model. */
const isLoopback = (endpoint) => /^(127\.\d+\.\d+\.\d+|\[::1\]|localhost|\[::ffff:127\.\d+\.\d+\.\d+\]):/.test(endpoint);

/**
 * Remote TCP endpoints held open by the app's processes, loopback included (the caller drops
 * those, and counts them to know the sampler really sees the app's sockets). lsof on the app's process group on macOS and Linux; on Windows, which has no
 * process groups or lsof, Get-NetTCPConnection over the app's process tree. Runs asynchronously:
 * the recording proxy lives in this process and must keep serving while it samples.
 */
function directConnections(pid) {
  const [command, args, extraEnv] =
    process.platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CONNECTIONS], { MERMAIDE_VERIFY_PID: String(pid) }]
      : ["lsof", ["-nP", "-a", "-iTCP", "-g", String(pid)], {}];
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", () => resolve([]));
    child.on("close", () => {
      resolve(stdout.split(/\r?\n/).map((line) => (process.platform === "win32" ? line.trim() : /->(\S+)/.exec(line)?.[1])).filter(Boolean));
    });
  });
}

/**
 * Connect to the running workbench over the DevTools protocol on loopback. The app writes its
 * debugging port to DevToolsActivePort in the user data dir.
 */
async function connectWorkbench(userDir, options = {}) {
  const port = Number(readFileSync(join(userDir, "DevToolsActivePort"), "utf8").split("\n")[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((entry) => entry.type === "page" && /workbench/.test(entry.url) && (!options.titleIncludes || entry.title?.includes(options.titleIncludes)));
  if (!page) return undefined;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  // A workbench that stops answering resolves as undefined after 30 s, so the checks that
  // depend on it fail with a message instead of hanging the run.
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      const current = ++id;
      const timer = setTimeout(() => {
        socket.removeEventListener("message", onMessage);
        log(`the workbench didn't answer ${method} within 30 s`);
        resolve(undefined);
      }, 30_000);
      function onMessage(event) {
        const message = JSON.parse(String(event.data));
        if (message.id !== current) return;
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        resolve(message.result);
      }
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ id: current, method, params }));
    });
  return {
    port,
    call,
    evaluate: async (expression) => (await call("Runtime.evaluate", { expression, returnByValue: true }))?.result?.value,
    screenshot: async () => (await call("Page.captureScreenshot", { format: "png" }))?.data,
    close: () => socket.close(),
  };
}

/** A DevTools protocol session on one target (the workbench page, or a webview's frame). */
async function connectTarget(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the DevTools connection didn't open")), 15_000);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = reject;
  });
  let id = 0;
  const events = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method) events.push(message);
  });
  // A target that never answers (a webview being torn down) resolves as an error after 15 s,
  // so one silent target can't hang the whole run.
  const call = (method, params = {}, timeoutMs = 15_000) =>
    new Promise((resolve) => {
      const current = ++id;
      const timer = setTimeout(() => {
        socket.removeEventListener("message", onMessage);
        resolve({ error: { message: `${method} timed out` } });
      }, timeoutMs);
      function onMessage(event) {
        const message = JSON.parse(String(event.data));
        if (message.id !== current) return;
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        resolve(message.result ?? { error: message.error });
      }
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ id: current, method, params }));
    });
  return { call, events, close: () => socket.close() };
}

/**
 * A session in a Mermaide webview panel's own page, found by its title. VS Code runs each
 * webview in a vscode-webview:// frame (its own target) and puts the panel's page in the
 * `active-frame` iframe inside it; evaluating there through DevTools isn't subject to the page's CSP.
 */
async function connectWebview(port, title, { extensionId = "mermaide.mermaide", selector } = {}) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const match = selector ? `Boolean(document.querySelector(${JSON.stringify(selector)}))` : "document.title";
  // A webview in a background tab can stop answering. The lookup's calls give up on it after
  // PROBE_MS, so one silent target can't use up the caller's whole waitFor budget; the caller
  // polls again.
  const PROBE_MS = 3_000;
  for (const target of targets.filter((entry) => entry.type === "iframe" && entry.url.startsWith("vscode-webview://") && new URL(entry.url).searchParams.get("extensionId") === extensionId)) {
    const session = await connectTarget(target.webSocketDebuggerUrl);
    await session.call("Runtime.enable", {}, PROBE_MS);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const tree = await session.call("Page.getFrameTree", {}, PROBE_MS);
    if (!tree?.frameTree) {
      session.close();
      continue;
    }
    const frames = [];
    const walk = (node) => {
      if (!node) return;
      frames.push(node.frame.id);
      for (const child of node.childFrames ?? []) walk(child);
    };
    walk(tree.frameTree);
    for (const frameId of frames.slice(1)) {
      const context = session.events.findLast((event) => event.method === "Runtime.executionContextCreated" && event.params.context.auxData?.frameId === frameId && event.params.context.auxData?.isDefault)?.params.context.id;
      if (context === undefined) continue;
      const evaluate = async (expression, awaitPromise = false) => (await session.call("Runtime.evaluate", { expression, contextId: context, returnByValue: true, awaitPromise }))?.result?.value;
      const frameMatch = (await session.call("Runtime.evaluate", { expression: match, contextId: context, returnByValue: true }, PROBE_MS))?.result?.value;
      if (frameMatch === (selector ? true : title)) {
        const hostContext = session.events.findLast((event) => event.method === "Runtime.executionContextCreated" && event.params.context.auxData?.frameId === tree.frameTree.frame.id && event.params.context.auxData?.isDefault)?.params.context.id;
        // Test-only transport into the native webview host. The normal panel grant still applies.
        const postMessage = async (message) => {
          if (hostContext === undefined) throw new Error("The webview host frame is unavailable.");
          await session.call("Runtime.evaluate", { expression: `window.__vscode_post_message__("onmessage", { message: ${JSON.stringify(message)}, transfer: [] })`, contextId: hostContext, returnByValue: true });
        };
        return { evaluate, postMessage, close: session.close };
      }
    }
    session.close();
  }
  return undefined;
}

/** Run a command from the command palette by its title, the way a user would. */
async function runCommand(workbench, title) {
  const key = async (key, code, keyCode) => {
    await workbench.call("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode });
    await workbench.call("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
  };
  // F1 can land on a title-bar control (the agents bar) that keeps focus; then the palette
  // doesn't open. Close whatever is open, take focus off it, and try again.
  // Wait for the palette, then require its exact active option before pressing Enter.
  // Unlike a coordinate click, keyboard navigation cannot hit an intervening overlay.
  const choice = `document.activeElement?.value?.startsWith(">") && ${quickPickChoice(title)}`;
  let seen;
  for (let attempt = 0; attempt < 4; attempt++) {
    // A retry first closes what the last attempt left open, and moves focus back into the workbench.
    if (attempt > 0) await key("Escape", "Escape", 27);
    // Keybindings are dispatched from the workbench element, so a key sent to <body> (focus
    // left a webview that was just opened) goes nowhere: focus a control inside it first.
    await workbench.evaluate(`(() => { if (${attempt > 0} || document.activeElement === document.body) ${nativeCommandFocusExpression}?.focus(); })()`);
    await key("F1", "F1", 112);
    const focused = await waitFor(() => workbench.evaluate(`(() => {
      const input = document.activeElement;
      const rect = input?.getBoundingClientRect();
      return input?.matches(".quick-input-widget input") && rect.width > 0 && rect.height > 0 &&
        input.value.startsWith(">");
    })()`), 3000);
    if (focused) {
      await workbench.call("Input.insertText", { text: title });
      const ready = await waitFor(() => focusQuickPickChoice(workbench, choice), 5000);
      if (ready) {
        await key("Enter", "Enter", 13);
        return;
      }
    }
    seen = await workbench.evaluate(`JSON.stringify({ focus: document.activeElement?.className ?? null, rows: [...document.querySelectorAll(".quick-input-widget .monaco-list-row")].slice(0, 3).map((row) => row.getAttribute("aria-label")) })`);
    log(`runCommand "${title}", attempt ${attempt + 1}: the palette isn't ready (${seen})`);
  }
  await key("Escape", "Escape", 27);
  throw new Error(`Command palette did not expose one exact command row for "${title}" (${seen}).`);
}

/** axe-core's violations in a webview, as `id (impact): n nodes, first targets`. */
async function axeViolations(webview) {
  const source = readFileSync(join(repoRoot, "node_modules", "axe-core", "axe.min.js"), "utf8");
  await webview.evaluate(source);
  const found = await webview.evaluate(
    `axe.run(document, { resultTypes: ["violations"] }).then((result) => result.violations.map((violation) => violation.id + " (" + violation.impact + "): " + violation.nodes.length + " nodes, " + violation.nodes.slice(0, 3).map((node) => node.target.join(" ")).join(" | ")))`,
    true,
  );
  return Array.isArray(found) ? found : [`axe didn't run (${JSON.stringify(found)})`];
}

/**
 * Seed the sandbox's telemetry.db, which the app's Core shares, with real rows: one session
 * whose calls all miss the prompt cache (so Usage warns) and one call with no catalog price
 * (so today's total is a lower bound).
 */
async function seedTelemetry(dataDir) {
  const { costFromRates, openTelemetryStore } = await import("@mermaide/telemetry");
  mkdirSync(dataDir, { recursive: true });
  const store = openTelemetryStore(join(dataDir, "telemetry.db"));
  const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: undefined, reasoning: undefined };
  const now = Date.now();
  const rows = [
    { session: VERIFY_SESSION, model: "anthropic/claude-sonnet-4-5", ago: 180_000, priced: true },
    { session: VERIFY_SESSION, model: "anthropic/claude-sonnet-4-5", ago: 120_000, priced: true },
    { session: VERIFY_SESSION, model: "openai/gpt-5-mini", ago: 60_000, priced: true },
    { session: "ses_verify00000000000000000002", model: "acme/unpriced", ago: 240_000, priced: false },
  ];
  // Compress the fixture's history after local midnight so every seeded call
  // belongs to today's usage, retaining relative ordering and no future dates.
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const oldestAge = Math.max(...rows.map(row => row.ago));
  const span = Math.min(oldestAge, now - today.getTime());
  for (const row of rows) {
    const tokens = { input: 42_000, cacheRead: 0, cacheWrite: 8_000, cacheWrite5m: 8_000, cacheWrite1h: null, output: 1_500, reasoning: null };
    store.record({
      at: new Date(now - Math.floor(row.ago * span / oldestAge)),
      workspaceHash: null,
      sessionId: row.session,
      turnId: null,
      step: 1,
      agentRunId: null,
      specId: null,
      taskId: null,
      role: "default",
      provider: row.model.split("/")[0],
      model: row.model,
      tokens,
      usageComplete: true,
      latencyMs: 900,
      cost: row.priced ? costFromRates(tokens, rates, "catalog") : costFromRates(tokens, undefined, "unpriced"),
      providerCostUsd: null,
      priceSnapshot: null,
      source: "mermaide",
      finishReason: "stop",
      raw: null,
      filesTouched: null,
    });
  }
  store.close();
}
const VERIFY_SESSION = "ses_verify00000000000000000001";

/**
 * Patch 00-cloud-remove-copilot: extension folders under the app's built-in extensions that are
 * GitHub Copilot (the `copilot` folder Code-OSS builds, or any manifest published by GitHub with
 * "copilot" in its name).
 */
function builtInCopilotExtensions(extensionsRoot) {
  return readdirSync(extensionsRoot).filter((name) => {
    if (/copilot/i.test(name)) return true;
    const manifest = join(extensionsRoot, name, "package.json");
    if (!existsSync(manifest)) return false;
    const { publisher, name: id } = JSON.parse(readFileSync(manifest, "utf8"));
    return /^github$/i.test(publisher ?? "") && /copilot/i.test(id ?? "");
  });
}

/**
 * Copilot's chat setup UI in the running workbench: anything labelled Copilot or offering its
 * sign-in or AI-feature setup, and the title bar's chat toggle and Sign In button it adds.
 */
const COPILOT_UI = `JSON.stringify([
  ...[...document.querySelectorAll("[aria-label], [title]")].map((node) => node.getAttribute("aria-label") || node.getAttribute("title") || "").filter((label) => /copilot|use ai features|sign in to use/i.test(label)),
  ...[...document.querySelectorAll(".part.titlebar .codicon-chat-sparkle")].map(() => "title bar: Toggle Chat"),
  ...[...document.querySelectorAll(".part.titlebar [aria-label='Sign In']")].map(() => "title bar: Sign In"),
])`;

async function verifyNoCopilotUi(workbench) {
  const found = JSON.parse((await workbench.evaluate(COPILOT_UI)) ?? '["(the check did not run)"]');
  check(found.length === 0, `no Copilot chat setup UI in the workbench${found.length ? `: ${[...new Set(found)].join("; ")}` : ""}`);
}

/** The usage status-bar entry's accessible label. */
const USAGE_STATUS = `document.getElementById("mermaide.mermaide.mermaide.usage")?.querySelector("[aria-label]")?.getAttribute("aria-label") ?? null`;

/** The Core's status-bar entry, as screen readers see it ("Mermaide Core: healthy"). */
const CORE_STATUS = `document.getElementById("mermaide.mermaide.mermaide.core")?.querySelector("[aria-label]")?.getAttribute("aria-label") ?? [...document.querySelectorAll("[aria-label^='Mermaide Core:']")].map((node) => node.getAttribute("aria-label"))[0] ?? null`;

/** The pid in the Core's run file, if one has been written. */
function corePid(dataDir) {
  const runDir = join(dataDir, "run");
  if (!existsSync(runDir)) return undefined;
  for (const name of readdirSync(runDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      return JSON.parse(readFileSync(join(runDir, name), "utf8")).pid;
    } catch {
      // Mid-write; the next poll reads it.
    }
  }
  return undefined;
}

async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return undefined;
}

/**
 * Task 2.7: the usage UI in the running app, over the seeded telemetry.db. The status bar shows
 * today's cost as a lower bound; the Usage panel opens from it, warns about the cache and names
 * the cause, and opens a session's receipt; the provider settings open from the command palette
 * and check a key through the Core. axe-core finds no violations in either panel.
 */
async function verifyUsageUi(workbench) {
  const label = await waitFor(async () => {
    const value = await workbench.evaluate(USAGE_STATUS);
    return typeof value === "string" && value.includes("Today") ? value : undefined;
  }, 30_000);
  check(typeof label === "string" && /Today, all workspaces: ≥\$\d+\.\d\d/.test(label), `the status bar shows today's cost, marked as a lower bound because a call has no price (${JSON.stringify(label ?? null)})`);

  await workbench.evaluate(`document.getElementById("mermaide.mermaide.mermaide.usage")?.querySelector("[aria-label]")?.click()`);
  const usage = await waitFor(() => connectWebview(workbench.port, "Mermaide Usage"), 30_000);
  check(usage !== undefined, "clicking the usage status-bar item opens the Usage panel");
  if (usage) {
    const warning = await waitFor(async () => usage.evaluate(`document.querySelector(".notice[role=alert]")?.textContent ?? null`), 20_000);
    check(typeof warning === "string" && warning.includes("model switches"), `the Usage panel warns that the cache hit rate is under 50% and names the cause (${JSON.stringify(warning ?? null)})`);
    const lowerBound = await usage.evaluate(`document.querySelector("tfoot")?.textContent?.includes("≥") ?? false`);
    check(lowerBound === true, "the breakdown's total is marked ≥ because of the unpriced call");
    // Group by session, then open the seeded session's receipt from its row.
    await usage.evaluate(`(() => { const select = document.querySelector("vscode-single-select"); select.value = "session"; select.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const opened = await waitFor(async () => usage.evaluate(`(() => { const button = document.querySelector('button[aria-label="Show the receipt for ${VERIFY_SESSION}"]'); button?.click(); return Boolean(button); })()`), 20_000);
    const receipt = opened ? await waitFor(async () => usage.evaluate(`document.querySelector(".receipt h2, .receipt h3")?.textContent ?? null`), 20_000) : undefined;
    check(typeof receipt === "string" && receipt.includes(VERIFY_SESSION), `a session row opens its cost receipt (${JSON.stringify(receipt ?? null)})`);
    const chart = await usage.evaluate(`({ bars: document.querySelectorAll("figure.chart rect.bar").length, low: document.querySelectorAll("figure.chart rect.bar.low").length, models: document.querySelectorAll('[aria-label="Models compared"] tbody tr').length })`);
    check(chart?.bars > 0 && chart.low === chart.bars && chart.models === 3, `the cache chart marks the day under 50% and the model table compares the 3 seeded models (${JSON.stringify(chart ?? null)})`);
    const shot = await workbench.screenshot();
    if (shot) writeFileSync(join(workRoot, `screenshot-usage-${platform}-${arch}.png`), Buffer.from(shot, "base64"));
    const violations = await axeViolations(usage);
    check(violations.length === 0, `axe-core finds no accessibility violations in the Usage panel${violations.length ? `: ${violations.join("; ")}` : ""}`);
    await verifyCsvExport(workbench, usage);
    usage.close();
  }

  await runCommand(workbench, "Mermaide: Open Models and Providers");
  const settings = await waitFor(() => connectWebview(workbench.port, "Mermaide Models and Providers"), 30_000);
  check(settings !== undefined, "the command palette opens Mermaide: Open Models and Providers");
  if (settings) {
    const counts = await waitFor(async () => {
      const value = await settings.evaluate(`({ providers: document.querySelectorAll("tbody tr").length, presets: document.querySelectorAll(".presets li").length })`);
      return value && value.providers > 0 && value.presets > 0 ? value : undefined;
    }, 20_000);
    check(counts !== undefined && counts.presets === 4, `provider settings list the catalog's providers and the four role presets (${JSON.stringify(counts ?? null)})`);
    // Checking a provider without a key goes through the host and the Core, and says what to do.
    // Only a provider with no key at all, so nothing is sent to a provider with a real key.
    await settings.evaluate(`(() => { const row = [...document.querySelectorAll("tbody tr")].find((candidate) => candidate.querySelector("vscode-badge")?.textContent.trim() === "No key"); [...(row?.querySelectorAll("vscode-button") ?? [])].find((button) => button.textContent.trim() === "Check key")?.click(); })()`);
    const checked = await waitFor(async () => settings.evaluate(`[...document.querySelectorAll("td.check")].map((cell) => cell.textContent.trim()).find((text) => text.length > 0) ?? null`), 20_000);
    check(checked === "Add a key first.", `checking a provider without a key goes through the Core and says what to do (${JSON.stringify(checked ?? null)})`);
    // Add key opens a labelled password field on that row. Cancel, so nothing is written to the
    // real OS keychain (the keychain itself is tested in core/packages/keychain).
    await settings.evaluate(`(() => { const row = [...document.querySelectorAll("tbody tr")].find((candidate) => candidate.querySelector("vscode-badge")?.textContent.trim() === "No key"); [...(row?.querySelectorAll("vscode-button") ?? [])].find((button) => button.textContent.trim() === "Add key")?.click(); })()`);
    const keyField = await waitFor(async () => settings.evaluate(`(() => { const field = document.querySelector("tbody form vscode-textfield"); const label = field && field.type === "password" && document.querySelector('label[for="' + field.id + '"]'); return label ? label.textContent.trim() : null; })()`), 10_000);
    check(typeof keyField === "string" && keyField.startsWith("API key for "), `Add key opens a password field labelled for its provider (${JSON.stringify(keyField ?? null)})`);
    await settings.evaluate(`[...document.querySelectorAll("tbody form vscode-button")].find((button) => button.textContent.trim() === "Cancel")?.click()`);
    // Choosing a preset writes its roles to models.yaml (the sandbox's, through MERMAIDE_MODELS_FILE).
    await settings.evaluate(`document.querySelector('.presets vscode-button[aria-label="Use the Balanced preset"]')?.click()`);
    const applied = await waitFor(async () => {
      const value = await settings.evaluate(`({ status: [...document.querySelectorAll("p.hint")].map((node) => node.textContent.trim()).find((text) => text.startsWith("Now using")) ?? null, roles: document.querySelectorAll('[aria-label="Roles now"] tbody tr').length })`);
      return value?.status && value.roles > 0 ? value : undefined;
    }, 20_000);
    const written = existsSync(modelsFile) ? readFileSync(modelsFile, "utf8") : "";
    check(applied?.status === "Now using the Balanced preset." && /^roles:/m.test(written), `choosing the Balanced preset writes its roles to models.yaml and lists them (${JSON.stringify(applied ?? null)})`);
    const violations = await axeViolations(settings);
    check(violations.length === 0, `axe-core finds no accessibility violations in provider settings${violations.length ? `: ${violations.join("; ")}` : ""}`);
    const shot = await workbench.screenshot();
    if (shot) writeFileSync(join(workRoot, `screenshot-settings-${platform}-${arch}.png`), Buffer.from(shot, "base64"));
    settings.close();
  }

  // Task 4.2: the Connectors settings open from the command palette and list the Kiro and
  // AGENTS.md connectors from the Core. Read only: no mode is changed, so nothing is written.
  await runCommand(workbench, "Mermaide: Open Config Connectors");
  const connectors = await waitFor(() => connectWebview(workbench.port, "Mermaide Config Connectors"), 30_000);
  check(connectors !== undefined, "the command palette opens Mermaide: Open Config Connectors");
  if (connectors) {
    const names = await waitFor(async () => {
      const value = await connectors.evaluate(`[...document.querySelectorAll('tbody th[scope="rowgroup"]')].map((cell) => cell.firstChild?.textContent?.trim() ?? "")`);
      return Array.isArray(value) && value.length > 0 ? value : undefined;
    }, 20_000);
    check(JSON.stringify(names) === JSON.stringify(["Kiro", "AGENTS.md", "claude", "cursor", "codex", "gemini", "opencode", "spec-kit", "windsurf", "cline", "copilot", "agents-skills"]), `the Connectors settings list all twelve shipped connectors from the Core (${JSON.stringify(names ?? null)})`);
    const violations = await axeViolations(connectors);
    check(violations.length === 0, `axe-core finds no accessibility violations in the Connectors settings${violations.length ? `: ${violations.join("; ")}` : ""}`);
    connectors.close();
  }

  // Task 4.6: the Hooks guided form opens from the command palette and loads the hook list from
  // the Core (the loading ring goes away). Read only: nothing is saved, so no hook file is written.
  await runCommand(workbench, "Mermaide: New Hook (Guided Form)");
  const hooks = await waitFor(() => connectWebview(workbench.port, "Mermaide Hooks"), 30_000);
  check(hooks !== undefined, "the command palette opens Mermaide: New Hook (Guided Form)");
  if (hooks) {
    const form = await waitFor(async () => {
      const value = await hooks.evaluate(`({ triggers: document.querySelectorAll("#hook-trigger option").length, loading: Boolean(document.querySelector('main > [aria-label="Loading"]')) })`);
      return value && value.triggers > 0 && !value.loading ? value : undefined;
    }, 20_000);
    check(form !== undefined, `the Hooks form lists the triggers and loads the hooks from the Core (${JSON.stringify(form ?? null)})`);
    const violations = await axeViolations(hooks);
    check(violations.length === 0, `axe-core finds no accessibility violations in the Hooks form${violations.length ? `: ${violations.join("; ")}` : ""}`);
    hooks.close();
  }

  // Task 4.7: the MCP Servers view opens from the palette (VS Code's generated focus command) and
  // loads the Core's list: the Workspace scope row is always there, with the Add Starter MCP
  // Server action in its title bar. Read only: nothing is added, enabled, or disabled.
  await runCommand(workbench, "Mermaide: Focus on MCP Servers View");
  const mcp = await waitFor(async () => {
    const value = await workbench.evaluate(
      `(() => { const rows = [...document.querySelectorAll(".monaco-list-row[aria-label]")].map((row) => row.getAttribute("aria-label")); return { workspace: rows.some((label) => label.startsWith("Workspace MCP servers")), addStarter: Boolean(document.querySelector('.action-label[aria-label="Add Starter MCP Server"]')) }; })()`,
    );
    return value && value.workspace ? value : undefined;
  }, 30_000);
  check(mcp !== undefined, `the MCP Servers view opens and lists the Core's servers by scope (${JSON.stringify(mcp ?? null)})`);
  check(mcp?.addStarter === true, "the MCP Servers view offers Add Starter MCP Server in its title bar");

  // Task 4.9: the Privacy page opens from the palette, reads local-only mode (the toggle becomes
  // usable) and the egress log from the Core (the activity section shows its tables or the empty
  // hint), and states that Code-OSS's own requests aren't covered. Read only: the toggle isn't
  // changed, so the user settings aren't written.
  await runCommand(workbench, "Mermaide: Open Privacy");
  const privacy = await waitFor(() => connectWebview(workbench.port, "Mermaide Privacy"), 30_000);
  check(privacy !== undefined, "the command palette opens Mermaide: Open Privacy");
  if (privacy) {
    const page = await waitFor(async () => {
      const value = await privacy.evaluate(
        `(() => { const toggle = document.querySelector("#local-only"); const section = document.querySelector('section[aria-labelledby="activity-heading"]'); return { toggle: Boolean(toggle && !toggle.disabled), activity: Boolean(section && (section.querySelector("table") || [...section.querySelectorAll("p.hint")].some((hint) => hint.textContent.includes("No requests")))), loading: document.querySelector("main")?.getAttribute("aria-busy") === "true", scope: document.body.textContent.includes("Code-OSS itself") }; })()`,
      );
      return value && value.toggle && value.activity && !value.loading ? value : undefined;
    }, 20_000);
    check(page !== undefined, `the Privacy page loads local-only mode and the network activity from the Core (${JSON.stringify(page ?? null)})`);
    check(page?.scope === true, "the Privacy page says Code-OSS's own requests and other extensions aren't in the audit log");
    const violations = await axeViolations(privacy);
    check(violations.length === 0, `axe-core finds no accessibility violations in the Privacy page${violations.length ? `: ${violations.join("; ")}` : ""}`);
    privacy.close();
  }
}

/**
 * Task 2.7: Export CSV in the Usage panel. The sandbox turns on VS Code's in-window save dialog
 * (`files.simpleDialog.enable`), so it can be answered over DevTools instead of through the OS
 * dialog: Enter accepts the suggested path in the opened folder. The file must hold a header and
 * one row per seeded call.
 */
async function verifyCsvExport(workbench, usage) {
  await usage.evaluate(`[...document.querySelectorAll(".toolbar vscode-button")].find((button) => button.textContent.trim() === "Export CSV")?.click()`);
  const suggested = await waitFor(async () => workbench.evaluate(`(() => { const input = document.querySelector(".quick-input-widget .quick-input-box input"); return input && input.offsetParent !== null && /mermaide-usage-.*\\.csv$/.test(input.value) ? input.value : null; })()`), 20_000);
  check(typeof suggested === "string", `Export CSV opens the save dialog with a suggested file name (${JSON.stringify(suggested ?? null)})`);
  if (typeof suggested !== "string") return;
  await workbench.evaluate(`document.querySelector(".quick-input-widget .quick-input-box input")?.focus()`);
  await workbench.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await workbench.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const saved = await waitFor(async () => usage.evaluate(`[...document.querySelectorAll("p.hint")].map((node) => node.textContent.trim()).find((text) => text.startsWith("Saved")) ?? null`), 20_000);
  const file = readdirSync(workspaceDir).find((name) => /^mermaide-usage-.*\.csv$/.test(name));
  const lines = file ? readFileSync(join(workspaceDir, file), "utf8").trimEnd().split("\r\n") : [];
  check(saved === "Saved 4 calls." && lines[0]?.startsWith("id,") && lines.length === 5, `Export CSV saves one row per model call with a header (${JSON.stringify({ status: saved ?? null, file: file ?? null, lines: lines.length })})`);
}

/**
 * Task 3.1: the chat in the running app. The view in the secondary sidebar and the editor tab
 * both load, sync with the extension host's chat store, and have no axe-core violations; the
 * chat's lazy chunks (Shiki, Mermaid) load under the webview's real CSP from its resource origin.
 */
async function verifyChatUi(workbench) {
  await runCommand(workbench, "Mermaide: Open Chat in Editor");
  const editor = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 30_000);
  check(editor !== undefined, "the command palette opens Mermaide: Open Chat in Editor");
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const sidebar = await waitFor(() => connectWebview(workbench.port, "Chat"), 30_000);
  check(sidebar !== undefined, "the chat view opens in the secondary sidebar");
  for (const [name, view] of [
    ["editor tab", editor],
    ["sidebar view", sidebar],
  ]) {
    if (!view) continue;
    const shown = await waitFor(async () => view.evaluate(`document.querySelector(".chat-body")?.textContent?.trim() || null`), 20_000);
    check(typeof shown === "string" && shown.includes("No sessions yet"), `the chat ${name} syncs with the host's chat store (${JSON.stringify(shown ?? null)})`);
    const chunk = readdirSync(join(repoRoot, "extensions", "mermaide", "dist", "webview", "chat-chunks")).find((file) => /^core-.*\.js$/.test(file));
    const loaded = chunk ? await view.evaluate(`import(new URL("chat-chunks/${chunk}", document.querySelector("script[type=module]").src).href).then(() => "loaded", (error) => String(error))`, true) : "no chunk";
    check(loaded === "loaded", `the chat ${name} loads its lazy chunks under its CSP (${loaded})`);
    const violations = await axeViolations(view);
    check(violations.length === 0, `axe-core finds no accessibility violations in the chat ${name}${violations.length ? `: ${violations.join("; ")}` : ""}`);
  }
  // Task 3.2: the composer with the real @vscode-elements pickers. The agent picker lists the
  // Core's agents; typing #pro opens the reference list, and Enter adds #Problems through the
  // host. Nothing is sent, so no model is called.
  if (editor) {
    const agents = await waitFor(async () => editor.evaluate(`[...document.querySelectorAll(".composer-pickers vscode-option")].map((option) => option.textContent.trim()).join(",") || null`), 20_000);
    check(typeof agents === "string" && agents.includes("build") && agents.includes("plan"), `the composer's agent picker lists the Core's agents (${JSON.stringify(agents ?? null)})`);
    await editor.evaluate(`(() => { const box = document.querySelector("textarea.composer-input"); box.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "#pro"); box.setSelectionRange(4, 4); box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const listed = await waitFor(async () => editor.evaluate(`document.querySelector(".reference-menu [role=option] .reference-name")?.textContent ?? null`), 10_000);
    check(listed === "#Problems", `typing #pro in the composer offers #Problems (${JSON.stringify(listed ?? null)})`);
    await editor.evaluate(`document.querySelector("textarea.composer-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
    const chip = await waitFor(async () => editor.evaluate(`document.querySelector(".composer-chips .chip span")?.textContent ?? null`), 10_000);
    check(chip === "#Problems", `Enter adds #Problems to the message through the host (${JSON.stringify(chip ?? null)})`);
    const violations = await axeViolations(editor);
    check(violations.length === 0, `axe-core finds no accessibility violations in the composer with a reference attached${violations.length ? `: ${violations.join("; ")}` : ""}`);
    // Task 3.3: the mode picker (real @vscode-elements) offers Autopilot and Supervised, and with
    // no sessions yet there are no session tabs and no attention cards.
    const modes = await waitFor(async () => editor.evaluate(`[...document.querySelectorAll(".session-mode vscode-option")].map((option) => option.textContent.trim()).join(",") || null`), 10_000);
    check(modes === "Autopilot,Supervised", `the session header's mode picker offers Autopilot and Supervised (${JSON.stringify(modes ?? null)})`);
    const empty = await editor.evaluate(`JSON.stringify({ tabs: document.querySelectorAll("[role=tab]").length, cards: document.querySelectorAll(".attention-card").length })`);
    check(empty === JSON.stringify({ tabs: 0, cards: 0 }), `a chat without sessions shows no session tabs or attention cards (${empty})`);
  }
  const shot = await workbench.screenshot();
  if (shot) writeFileSync(join(workRoot, `screenshot-chat-${platform}-${arch}.png`), Buffer.from(shot, "base64"));
  editor?.close();
  sidebar?.close();
}

/** The file the fake model's agent edits in the review check (task 3.5): two hunks, lines 2 and 25. */
const DEMO_FILE = join("review", "demo.txt");
const DEMO_ORIGINAL = `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
const DEMO_EDITED = DEMO_ORIGINAL.replace("line 2\n", "line 2 by the agent\n").replace("line 25\n", "line 25 by the agent\n");
const DEMO_FIRST_KEPT = DEMO_ORIGINAL.replace("line 2\n", "line 2 by the agent\n");

/**
 * A fake Chat Completions server for the review check: the first call edits the demo file with
 * the test `write` tool, the second answers. Only this check sends a prompt, so nothing else
 * reaches it. Loopback only.
 */
async function startFakeModel() {
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let calls = 0;
  const decisions = decisionSmokeModel();
  const specWorkflow = specWorkflowModel();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (data) => { body += data.toString(); });
    req.on("end", async () => {
      if (req.method === "GET" && req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"data":[{"id":"model-1"}]}'); return; }
      calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const custom = specWorkflow.reply(body) ?? memoryReply(body) ?? jobsReply(body) ?? researchReply(body) ?? codeReviewReply(body) ?? pearlReply(body) ?? customAgentReply(body) ?? await decisions.reply(body);
      if (res.destroyed) return;
      if (custom?.hold) { custom.hold(res); res.write(": durable child waiting\n\n"); return; }
      if (custom) {
        res.write(chunk(custom.delta)); res.write(chunk({}, custom.finish));
      } else if (body.includes("Judge whether the user goal is met, using the reply, todo state, and verification below.")) {
        res.write(chunk({ role: "assistant", content: JSON.stringify({ met: true, reason: "Packaged goal verified.", next_step: "" }) }));
        res.write(chunk({}, "stop"));
      } else if (calls === 1) {
        res.write(chunk({ role: "assistant", content: "Editing the demo file." }));
        res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_write", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "review/demo.txt", content: DEMO_EDITED }) } }] }));
        res.write(chunk({}, "tool_calls"));
      } else {
        res.write(chunk({ role: "assistant", content: "Edited review/demo.txt." }));
        if (calls >= 3) res.write(chunk({ content: "\n\n[Open editor smoke](review/editor-smoke.ts#L1)" }));
        res.write(chunk({}, "stop"));
      }
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { port: typeof address === "object" && address ? address.port : 0, calls: () => calls, decisions, specWorkflow, close: () => { decisions.release(); return new Promise((resolve) => server.close(resolve)); } };
}

/** Click an element in the workbench the way a mouse does (CodeLens acts on mouse events, not click()). */
async function mouseClick(workbench, selectorExpression) {
  const box = await workbench.evaluate(`(() => { const node = ${selectorExpression}; if (!node) return null; node.scrollIntoView?.({ block: "center" }); const rect = node.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; })()`);
  if (!box) return false;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await workbench.call("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  return true;
}

/**
 * Task 3.5: change review and checkpoints in the running app, end to end. A prompt sent from the
 * chat makes the (fake) agent edit a file through the Core; the Changes view lists it, opens the
 * diff between the checkpoint and the file with CodeLens and gutter marks, one hunk is rejected
 * from its CodeLens (the Core reverse-applies it), the other is accepted from the keyboard, and
 * "Restore to here" in the chat puts the file back as it was before the turn, then Undo restore
 * brings it back. The shadow repository stays in the Core's data dir, out of the workspace.
 */
async function verifyReviewUi(workbench, fakeModel) {
  const demo = join(workspaceDir, DEMO_FILE);
  const disk = () => (existsSync(demo) ? readFileSync(demo, "utf8") : null);
  let chat = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 30_000);
  check(chat !== undefined, "the chat editor tab is open for the review check");
  if (!chat) return;
  await chat.evaluate(`(() => { const box = document.querySelector("textarea.composer-input"); box.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "Edit review/demo.txt"); box.dispatchEvent(new Event("input", { bubbles: true })); box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); })()`);
  const edited = await waitFor(async () => disk() === DEMO_EDITED, 60_000);
  check(Boolean(edited), `a prompt from the chat makes the agent edit the file through the Core (${fakeModel.calls()} model calls)`);
  const done = await waitFor(async () => chat.evaluate(`document.querySelector(".chat-body")?.textContent?.includes("Edited review/demo.txt.") || null`), 30_000);
  check(Boolean(done), "the turn finishes and its reply shows in the chat");
  check(!existsSync(join(workspaceDir, ".git")) && existsSync(join(coreDataDir, "snapshot")), "the turn's checkpoint is in the Core's data dir, and the workspace gained no .git");

  await runCommand(workbench, "Mermaide: Focus on Changes View");
  const row = `document.querySelector('.monaco-list-row[aria-label^="review/demo.txt, changed, 2 to review"]')`;
  const listed = await waitFor(async () => workbench.evaluate(`Boolean(${row})`), 30_000);
  check(Boolean(listed), "the Changes view lists the edited file with its two hunks");
  if (!listed) return;
  await mouseClick(workbench, row);
  const lenses = `[...document.querySelectorAll(".monaco-diff-editor .codelens-decoration a")]`;
  let seen = null;
  const shown = await waitFor(async () => {
    const value = await workbench.evaluate(`({ diff: Boolean(document.querySelector(".monaco-diff-editor")), tab: [...document.querySelectorAll(".tab .label-name")].map((node) => node.textContent).find((text) => text.includes("demo.txt (before the turn")) ?? null, lenses: ${lenses}.map((node) => node.textContent.trim()), marks: document.querySelectorAll(".monaco-diff-editor .cgmr").length })`);
    seen = value;
    return value?.diff && value.lenses.length === 4 && value.marks >= 2 ? value : undefined;
  }, 30_000);
  check(shown?.tab && JSON.stringify(shown.lenses) === JSON.stringify(["Accept change", "Reject change", "Accept change", "Reject change"]) && shown.marks >= 2, `the file opens in a diff with the checkpoint, CodeLens on each hunk, and gutter marks (${JSON.stringify(shown ?? seen)})`);
  const shot = await workbench.screenshot();
  if (shot) writeFileSync(join(workRoot, `screenshot-review-${platform}-${arch}.png`), Buffer.from(shot, "base64"));
  if (!shown) return;

  // Reject the second hunk from its CodeLens: the Core applies its reverse to the file.
  await mouseClick(workbench, `${lenses}.filter((node) => node.textContent.trim() === "Reject change")[1]`);
  const rejected = await waitFor(async () => disk() === DEMO_FIRST_KEPT, 20_000);
  check(Boolean(rejected), `Reject on the second hunk's CodeLens undoes just that hunk on disk (${JSON.stringify(disk()?.split("\n").filter((line) => line.includes("agent")) ?? null)})`);
  const left = await waitFor(async () => {
    const value = await workbench.evaluate(`${lenses}.length`);
    return value === 2 ? value : undefined;
  }, 20_000);
  check(left === 2, "one hunk is left to review, with its CodeLens");

  // Accept the other from the keyboard: the diff opened with the cursor on the first hunk.
  await runCommand(workbench, "Mermaide: Accept Change");
  const reviewed = await waitFor(async () => workbench.evaluate(`Boolean(document.querySelector('.monaco-list-row[aria-label*="reviewed"]')) && ${lenses}.length === 0`), 20_000);
  check(Boolean(reviewed) && disk() === DEMO_FIRST_KEPT, "Accept Change at the cursor keeps the hunk, and the turn shows as reviewed");

  // Restore to here, from the chat in the sidebar (the chat's editor tab is behind the diff now):
  // the file goes back to before the turn, and the turn leaves the chat.
  chat.close();
  chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30_000);
  check(chat !== undefined, "the sidebar chat is there for Restore to here");
  if (!chat) return;
  await waitFor(async () => chat.evaluate(`Boolean(document.querySelector(".message-actions button")) || null`), 20_000);
  await chat.evaluate(`document.querySelector(".message-actions button")?.click()`);
  const restored = await waitFor(async () => disk() === DEMO_ORIGINAL && await chat.evaluate(`(() => {
    const banner = document.querySelector(".restore-banner")?.textContent;
    return Boolean(banner?.includes("1 file was put back") && document.querySelectorAll("[role=feed] article").length === 0);
  })()`), 20_000);
  check(Boolean(restored), "Restore to here on the prompt puts the file back as it was before the turn and says so");
  const hidden = await chat.evaluate(`document.querySelectorAll("[role=feed] article").length`);
  check(hidden === 0, `the restored turn's messages are hidden (${hidden} left)`);
  const violations = await axeViolations(chat);
  check(violations.length === 0, `axe-core finds no accessibility violations in the chat with the restore banner${violations.length ? `: ${violations.join("; ")}` : ""}`);
  await chat.evaluate(`[...document.querySelectorAll(".restore-banner button")].find((button) => button.textContent.trim() === "Undo restore")?.click()`);
  const undone = await waitFor(async () => disk() === DEMO_FIRST_KEPT && (await chat.evaluate(`document.querySelectorAll("[role=feed] article").length`)) === 2, 20_000);
  check(Boolean(undone), "Undo restore brings the file and the turn back");
  chat.close();
}

const appLogFile = join(workRoot, `app-${platform}-${arch}.log`);
// Every step has its own timeout; this catches anything that still hangs, so CI gets a failure
// and the app's log instead of a job that runs until the workflow's time limit.
setTimeout(() => {
  log(`FAIL verify-build didn't finish within 20 minutes (the app's output is in ${appLogFile})`);
  process.exit(1);
}, 20 * 60_000);

const direct = new Set();
let sampledSockets = 0;
let guiStart = 0;
let gui;
let sampler;
const failures = [];
const check = (ok, message) => {
  log(`${ok ? "PASS" : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

const { executable, cli } = locate();
check(existsSync(executable), `app executable exists (${executable})`);
check(existsSync(cli), `CLI launcher exists (${cli})`);
// The built-in Mermaide extension proves this is the right folder; Copilot must not be beside it.
const builtInExtensions = join(appRootOf(outDir, platform), "extensions");
const copilotExtensions = existsSync(join(builtInExtensions, "mermaide")) ? builtInCopilotExtensions(builtInExtensions) : [`(no built-in extensions at ${builtInExtensions})`];
check(copilotExtensions.length === 0, `the build has no built-in Copilot extension${copilotExtensions.length ? `: ${copilotExtensions.join(", ")}` : ""}`);

// Bubblewrap gives the fixture's agent processes a private /tmp. Keep the test workspace
// outside that mount on Linux and continue to give the app an empty home inside the fixture.
const sandbox = mkdtempSync(join(platform === "linux" ? homedir() : tmpdir(), "mermaide-verify-"));
const userDataDir = join(sandbox, "user");
const extensionsDir = join(sandbox, "extensions");
mkdirSync(join(userDataDir, "User"), { recursive: true });
const recorder = await startRecorder();
// Route the app's own requests (Chromium network stack) and Node-side requests through the recorder.
const coreDataDir = join(sandbox, "core-data");
// The in-window file dialog, so the CSV export's save dialog can be answered over DevTools.
const profileSettings = JSON.stringify({
  "http.proxy": recorder.url,
  "http.proxySupport": "override",
  "update.mode": "none",
  "window.title": "${appName}",
  "files.simpleDialog.enable": true,
  "window.dialogStyle": "custom",
  // Xvfb blocklists the terminal's WebGL renderer. Its DOM renderer exposes the same PTY output.
  ...(platform === "linux" ? { "terminal.integrated.gpuAcceleration": "off" } : {}),
}, null, 2);
writeFileSync(join(userDataDir, "User", "settings.json"), profileSettings);
// The folder the app opens: the Core's workspace, apart from the sandbox's app and Core data,
// so its checkpoints (task 3.5) cover only the workspace. It holds the file the review check edits.
const workspaceDir = join(sandbox, "workspace");
mkdirSync(join(workspaceDir, "review"), { recursive: true });
writeFileSync(join(workspaceDir, DEMO_FILE), DEMO_ORIGINAL);
// The write tool goes through the permission policy (task 3.6), whose default for writes is to
// ask: this workspace allows the one folder the review check edits.
mkdirSync(join(workspaceDir, ".mermaide"), { recursive: true });
writeFileSync(join(workspaceDir, ".mermaide", "permissions.yaml"), "version: 1\nrules:\n  - { kind: write, pattern: 'review/**', decision: allow }\n");
// The Core's models.yaml lives in the sandbox too, so choosing a preset never touches the user's own.
// It adds a fake loopback provider for the review check; MERMAIDE_DEFAULT_MODEL makes it the
// default whatever preset the settings check picks. The agent's edit is the Core's own `write`
// tool (task 3.9).
const fakeModel = await startFakeModel();
const modelsFile = join(sandbox, "models.yaml");
writeFileSync(
  modelsFile,
  `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${fakeModel.port}/v1", env: [FAKE_API_KEY] }\nmodels:\n  fake/model-1: { price: { input: 2, output: 8 } }\n  fake/review-author-smoke: { contextWindow: 100000, price: { input: 2, output: 8 } }\n  fake/reviewer-smoke: { contextWindow: 100000, price: { input: 2, output: 8 } }\n  fake/security-verifier-smoke: { contextWindow: 100000, price: { input: 2, output: 8 } }\n`,
);
// An empty home folder for the app, its CLI, and the Core they start. The Core's connectors read
// user-level config from the home folder (`~/.kiro/settings/mcp.json`, `~/.claude`, …): with the
// developer's real home, a run started their own MCP servers, and those servers' hosts
// (an HTTP server's, npm's for an `npx` one) showed up in the network capture.
const homeDir = join(sandbox, "home");
mkdirSync(homeDir, { recursive: true });
seedOnboardingProfile(homeDir, platform, workspaceDir);
const env = {
  // Keep the fixture's Git subprocesses independent of the host's injected Git configuration.
  ...gitEnvironment(),
  ...homeEnv(homeDir),
  APPDATA: join(homeDir, "AppData", "Roaming"),
  XDG_CONFIG_HOME: join(homeDir, ".config"),
  HTTP_PROXY: recorder.url,
  HTTPS_PROXY: recorder.url,
  http_proxy: recorder.url,
  https_proxy: recorder.url,
  NO_PROXY: "",
  ELECTRON_ENABLE_LOGGING: "1",
  MERMAIDE_CORE_DATA_DIR: coreDataDir,
  MERMAIDE_MODELS_FILE: modelsFile,
  // The user's permissions.yaml lives in the sandbox too.
  MERMAIDE_CONFIG_DIR: join(sandbox, "config"),
  FAKE_API_KEY: "sk-fake",
  MERMAIDE_DEFAULT_MODEL: "fake/model-1",
  // The app's Core inherits these: it keeps secrets in memory and refuses the OS keychain, so a
  // verify run never opens a keychain prompt or writes to the developer's real keychain.
  MERMAIDE_COMPANION_LOOPBACK: "1",
  MERMAIDE_TEST: "1",
  MERMAIDE_KEYCHAIN: "memory",
};
// The app's own secrets stay off the OS keychain as well: Code-OSS's secret storage in memory,
// and Chromium's cookie-encryption key from a mock keychain (macOS).
const keychainSwitches = ["--use-inmemory-secretstorage", "--use-mock-keychain"];
// Diagnostic provider discovery must never inherit the developer's real cloud credentials.
for (const info of Object.values(JSON.parse(readFileSync(join(appRootOf(outDir, platform), "core", "catalog.json"), "utf8")).providers ?? {})) for (const name of info.env ?? []) delete env[name];
for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE", "GOOGLE_APPLICATION_CREDENTIALS"]) delete env[name];
const extensionApiReport = startupSmoke ? undefined : await prepareExtensionApiProbe(extensionsDir,workRoot);
const marketplaceReport = startupSmoke ? undefined : prepareMarketplaceFixture(extensionsDir, sandbox);
const common = [`--user-data-dir=${userDataDir}`, `--extensions-dir=${extensionsDir}`];
const shell = platform === "win32";

async function verifySingleProviderSpec({ executable, fakeModel }) {
  // Keep Electron’s IPC socket below the macOS length limit.
  const root = join(sandbox, "sp");
  const profile = join(root, "profile"), home = join(root, "home"), workspace = join(root, "workspace");
  const models = join(root, "models.yaml"), dataDir = join(root, "core-data");
  seedSpecWorkflow(workspace);
  seedOnboardingProfile(home, platform, workspace);
  mkdirSync(join(profile, "User"), { recursive: true });
  writeFileSync(join(profile, "User/settings.json"), profileSettings);
  writeFileSync(models, `version: 1
providers:
  fixture: { name: "Fixture provider", sdk: openai-compatible, api: "http://127.0.0.1:${fakeModel.port}/v1", env: [FAKE_API_KEY] }
models:
  ${specReviewer}: { contextWindow: 100000, price: { input: 2, output: 8 } }
  fixture/model-1: { capabilities: { tools: true }, price: { input: 2, output: 8 } }
`);
  const environment = {
    ...env, ...homeEnv(home),
    APPDATA: join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: join(home, ".config"),
    MERMAIDE_MODELS_FILE: models,
    MERMAIDE_CORE_DATA_DIR: dataDir,
    MERMAIDE_CONFIG_DIR: join(root, "config"),
  };
  delete environment.MERMAIDE_DEFAULT_MODEL;

  const app = spawn(executable, [
    `--user-data-dir=${profile}`, `--extensions-dir=${join(root, "extensions")}`,
    ...keychainSwitches, `--proxy-server=${recorder.url}`, "--remote-debugging-port=0",
    "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", workspace,
  ], { env: environment, stdio: ["ignore", "pipe", "pipe"], detached: platform !== "win32" });
  const output = createWriteStream(join(workRoot, "single-provider-app.log"));
  app.stdout.pipe(output, { end: false });
  app.stderr.pipe(output, { end: false });
  let appError;
  app.once("error", (error) => { appError = error; });
  let workbench;
  try {
    const connected = await waitFor(async () => {
      if (appError || app.exitCode !== null || app.signalCode !== null) return { error: appError ?? new Error("Single-provider fixture app exited before the workbench opened.") };
      const session = await connectWorkbench(profile);
      return session ? { session } : undefined;
    }, 60_000);
    if (connected?.error) throw connected.error;
    workbench = connected?.session;
    if (!workbench || !await waitFor(async () => await workbench.evaluate(CORE_STATUS) === "Mermaide Core: healthy", 60_000)) throw new Error("Single-provider fixture Core did not become healthy.");
    const before = fakeModel.calls();
    await verifyOnboarding({ workbench, userDataDir: profile, check, waitFor, runCommand, singleProvider: { name: "Fixture provider", model: "fixture/model-1" } });
    check(fakeModel.calls() === before, "single-provider onboarding uses model listing without requesting a generation");
    await approvePackagedFixture({ workbench, check, waitFor, runCommand, connectWebview });
    await verifySpecWorkflow({ workbench, workspace, platform, dataDir, model: fakeModel.specWorkflow, check, waitFor, runCommand, connectWebview, mouseClick });
    for (const endpoint of await directConnections(app.pid)) {
      sampledSockets++;
      if (!isLoopback(endpoint)) direct.add(endpoint);
    }
  } finally {
    workbench?.close();
    try { await stopVerificationApp(app); } finally { output.end(); }
  }
}

try {
  // Inspect the actual archive with Electron\'s ASAR-aware Node runtime.
  const security = await exec(executable, [join(repoRoot, "build/scripts/security-regressions.mjs"), join(appRootOf(outDir, platform), "node_modules.asar")], { timeoutMs: 30000, environment: { ...env, ELECTRON_RUN_AS_NODE: "1" } });
  check(security.status === 0, "packaged dependencies pass advisory regressions and npm bundle verification" + (security.status === 0 ? "" : ": " + (security.stdout + security.stderr).slice(-3000)));
  // 1. Version.
  const version = await exec(cli, ["--version"], { timeoutMs: 60_000 });
  check(version.status === 0 && version.stdout.split("\n")[0]?.trim() === codeOss.tag, `CLI --version prints ${codeOss.tag} (got "${version.stdout.split("\n")[0]?.trim() ?? ""}")`);

  // 2. Install from Open VSX.
  const install = await exec(cli, [...common, "--install-extension", values.extension, "--force"], { timeoutMs: 180_000 });
  const installed = existsSync(extensionsDir) && readdirSync(extensionsDir).some((name) => name.toLowerCase().startsWith(`${values.extension.toLowerCase()}-`));
  check(install.status === 0 && installed, `installs ${values.extension} from Open VSX${install.status === 0 && installed ? "" : `: ${`${install.stdout}\n${install.stderr}`.trim().split("\n").slice(-3).join(" | ")}`}`);

  // 2b. The mermaide.gallery.* settings send gallery requests to a self-hosted Open VSX.
  const galleryHits = [];
  const gallery = createServer((req, res) => {
    galleryHits.push(req.url ?? "");
    res.writeHead(503).end();
  });
  await new Promise((resolve) => gallery.listen(0, "127.0.0.1", resolve));
  const galleryAddress = gallery.address();
  const galleryBase = `http://127.0.0.1:${typeof galleryAddress === "object" && galleryAddress ? galleryAddress.port : 0}/vscode/gallery`;
  const selfHostedDir = join(sandbox, "self-hosted");
  mkdirSync(join(selfHostedDir, "User"), { recursive: true });
  writeFileSync(
    join(selfHostedDir, "User", "settings.json"),
    JSON.stringify({ "mermaide.gallery.serviceUrl": galleryBase, "mermaide.gallery.latestUrlTemplate": `${galleryBase}/{publisher}/{name}/latest` }),
  );
  await exec(cli, [`--user-data-dir=${selfHostedDir}`, `--extensions-dir=${join(sandbox, "self-hosted-ext")}`, "--install-extension", values.extension], { timeoutMs: 120_000 });
  gallery.closeAllConnections();
  await new Promise((resolve) => gallery.close(resolve));
  check(galleryHits.length > 0, `mermaide.gallery.serviceUrl points installs at a self-hosted gallery (${galleryHits.length} request(s) to it)`);

  const displayLanguage = startupSmoke ? undefined : await prepareDisplayLanguage({ cli, directory: join(sandbox, "display-language"), user: userDataDir, extensions: extensionsDir, environment: env, proxy: recorder.url, exec, check });

  // 3. Launch and stay up. Everything recorded from here on came from the app itself.
  guiStart = recorder.seen.length;
  await seedTelemetry(coreDataDir);
  const seconds = Number(values.seconds);
  gui = spawn(executable, [...common, ...keychainSwitches, `--proxy-server=${recorder.url}`, "--remote-debugging-port=0", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", workspaceDir], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  // Drain the app's output into a log file (uploaded by CI). An unread pipe fills up, and then
  // the app blocks on its next log write (ELECTRON_ENABLE_LOGGING is on) and stops answering.
  const appLog = createWriteStream(appLogFile);
  gui.stdout.pipe(appLog, { end: false });
  gui.stderr.pipe(appLog, { end: false });
  let exitedEarly = null;
  gui.on("exit", (code, signal) => (exitedEarly ??= { code, signal }));
  // Anything that ignores the proxy would connect directly; sample the app's sockets to catch it.
  let sampling = false;
  sampler = setInterval(async () => {
    if (exitedEarly !== null || sampling) return;
    sampling = true;
    const endpoints = await directConnections(gui.pid);
    sampling = false;
    if (endpoints.length > 0) sampledSockets++;
    for (const endpoint of endpoints) if (!isLoopback(endpoint)) direct.add(endpoint);
  }, 2000);
  const started = Date.now();
  const workbench = await waitFor(async () => {
    const connection = await connectWorkbench(userDataDir);
    if (!connection) return undefined;
    if (!(await connection.evaluate("document.title"))) {
      connection.close();
      return undefined;
    }
    return connection;
  }, 60_000);
  const title = workbench ? await workbench.evaluate("document.title") : null;
  check(typeof title === "string" && title.includes("Mermaide"), `the workbench window opens and its title is the product name (title: ${JSON.stringify(title)})`);

  // 3b. The built-in extension starts the bundled Core, shows it healthy, and restarts it after kill -9.
  if (workbench) {
    const healthy = await waitFor(async () => (await workbench.evaluate(CORE_STATUS)) === "Mermaide Core: healthy", 60_000);
    const firstPid = corePid(coreDataDir);
    check(Boolean(healthy) && typeof firstPid === "number", `the status bar shows the Agent Core healthy (pid ${firstPid ?? "none"})`);
    if (!startupSmoke) await verifyOnboarding({ workbench, userDataDir, check, waitFor, runCommand });
    const shot = await workbench.screenshot();
    if (shot) writeFileSync(join(workRoot, `screenshot-${platform}-${arch}.png`), Buffer.from(shot, "base64"));
    if (typeof firstPid === "number") {
      process.kill(firstPid, "SIGKILL");
      const restarted = await waitFor(async () => {
        const pid = corePid(coreDataDir);
        return pid !== undefined && pid !== firstPid && (await workbench.evaluate(CORE_STATUS)) === "Mermaide Core: healthy" ? pid : undefined;
      }, 60_000);
      check(restarted !== undefined, `after kill -9 the Core restarts on its own and is healthy again (new pid ${restarted ?? "none"})`);
    }
  }
  if (workbench && !startupSmoke) {
    if (platform === "win32") {
      // Prove the production attachment guard and plugin refusal independently of
      // the later fixtures that require a verified private attachment broker.
      const run = readRunFile(runFilePath(coreDataDir, workspaceHash(workspaceDir)));
      if (!run) throw Error("Windows packaged Core has no owning run record.");
      const refused = await requestAttachCredentials({ dataDir: coreDataDir, run }).then(
        () => false,
        error => error instanceof Error && error.message.includes("Windows pipe privacy is not verified"),
      );
      check(refused, "packaged Windows refuses private Core attachment until pipe privacy is verified");
      const bundledCore = join(appRootOf(outDir, platform), "core");
      const callsBeforeHook = fakeModel.calls();
      const hook = spawnSync(join(bundledCore, "node.exe"), [join(bundledCore, "mermaide.mjs"), "hook-run", "PreCommit", "--workspace", workspaceDir, "--data-dir", coreDataDir], { env, encoding: "utf8", timeout: 15_000 });
      check(!hook.error && hook.status === 1 && hook.stderr.includes("Core discovery requires private, user-owned files and directories without symlinks"), "packaged Windows Git hook fails closed at private Core discovery");
      check(corePid(coreDataDir) === run.pid && fakeModel.calls() === callsBeforeHook, "rejected Windows Git hook leaves the owning Core running and makes zero provider calls");
      await verifyPlugins({ node: join(bundledCore, "node.exe"), artifacts: workRoot, environment: env, check, modelCalls: fakeModel.calls });
    }
    // By now the workbench has been up for a while, so its status-bar and title-bar entries are in.
    await verifyNoCopilotUi(workbench);
    await verifyUsageUi(workbench);
    await verifyChatUi(workbench);
    await approvePackagedFixture({ workbench, check, waitFor, runCommand, connectWebview });
    await verifyReviewUi(workbench, fakeModel);
    await verifyEditorIntegration({ workbench, workspace: workspaceDir, platform, check, waitFor, runCommand, connectWebview, mouseClick, artifacts: workRoot });
    await verifyCommandsAndCli({ workbench, check, waitFor, runCommand, connectWebview, mouseClick, platform, corePid, dataDir: coreDataDir, modelCalls: fakeModel.calls, artifacts: workRoot });
    await verifyGoals({ workbench, check, waitFor, runCommand, connectWebview, appRoot: appRootOf(outDir, platform), modelCalls: fakeModel.calls });
    await verifyBudgets({ workbench, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyBilling({ workbench, workspace: workspaceDir, dataDir: coreDataDir, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyStorage({ workbench, check, waitFor, runCommand, connectWebview, dataDir: coreDataDir, corePid, artifacts: workRoot, modelCalls: fakeModel.calls });
    await verifyDecisions({ workbench, workspace: workspaceDir, check, waitFor, runCommand, connectWebview, dataDir: coreDataDir, modelCalls: fakeModel.calls, model: fakeModel.decisions });
    await verifyMemory({ workbench, workspace: workspaceDir, check, waitFor, runCommand, connectWebview, dataDir: coreDataDir, modelCalls: fakeModel.calls });
    await verifyCompanion({ workbench, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls, platform });
    await verifyCustomAgents({ workbench, workspace: workspaceDir, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyCustomCommands({ workbench, workspace: workspaceDir, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyPearls({ workbench, workspace: workspaceDir, node: join(appRootOf(outDir, platform), "core", platform === "win32" ? "node.exe" : "node"), check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyWorktrees({ workbench, workspace: workspaceDir, dataDir: coreDataDir, check, waitFor, runCommand, modelCalls: fakeModel.calls });
    await verifyFocus({ workbench, workspace: workspaceDir, platform, check, waitFor, runCommand, connectWebview, mouseClick, modelCalls: fakeModel.calls });
    await verifyBoard({ workbench, workspace: workspaceDir, dataDir: coreDataDir, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyExternalAgents({ workbench, workspace: workspaceDir, dataDir: coreDataDir, node: join(appRootOf(outDir, platform), "core", platform === "win32" ? "node.exe" : "node"), artifacts: workRoot, platform, check, waitFor, runCommand, connectWebview, mouseClick, modelCalls: fakeModel.calls });
    await verifyAutoRouting({ workbench, workspace: workspaceDir, dataDir: coreDataDir, check, waitFor, runCommand, modelCalls: fakeModel.calls });
    await verifyCodeReview({workbench,workspace:workspaceDir,dataDir:coreDataDir,check,waitFor,runCommand,connectWebview,modelCalls:fakeModel.calls});
    await verifyResearch({ workbench, workspace: workspaceDir, dataDir: coreDataDir, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls });
    await verifyLocalModels({ workbench, workspace: workspaceDir, dataDir: coreDataDir, modelsFile, check, waitFor, runCommand, modelCalls: fakeModel.calls });
    await verifyGitWorkflow({workbench,workspace:workspaceDir,dataDir:coreDataDir,check,waitFor,runCommand,mouseClick,modelCalls:fakeModel.calls});
    await verifyDoctor({ workbench, workspace: workspaceDir, dataDir: coreDataDir, artifacts: workRoot, check, waitFor, runCommand, mouseClick, modelCalls: fakeModel.calls });
    await verifyAudit({workbench,dataDir:coreDataDir,check,waitFor,runCommand,modelCalls:fakeModel.calls});
    await verifyMessagingSetup({ workbench, check, waitFor, runCommand, modelCalls: fakeModel.calls });
    await verifyCrew({ workbench, workspace: workspaceDir, dataDir: coreDataDir, check, waitFor, runCommand, connectWebview, mouseClick, modelCalls: fakeModel.calls });
    await verifyPackages({ node: join(appRootOf(outDir, platform), "core", platform === "win32" ? "node.exe" : "node"), artifacts: workRoot, environment: env, check, modelCalls: fakeModel.calls });
    if (platform !== "win32") await verifyPlugins({ node: join(appRootOf(outDir, platform), "core", "node"), artifacts: workRoot, environment: env, check, modelCalls: fakeModel.calls });
    await verifyMarketplace({ workbench, check, waitFor, runCommand, connectWebview, modelCalls: fakeModel.calls, report: marketplaceReport });
    await verifyExtensionApi({workbench,report:extensionApiReport,check,waitFor,runCommand,connectWebview,modelCalls:fakeModel.calls});
  }
  workbench?.close();
  const remaining = seconds * 1000 - (Date.now() - started);
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  clearInterval(sampler);
  check(exitedEarly === null, `app stays running for ${seconds}s${exitedEarly ? ` (exited ${JSON.stringify(exitedEarly)})` : ""}`);
  await stopVerificationApp(gui); gui = undefined;
  if (!startupSmoke) {
    await verifySingleProviderSpec({ executable, fakeModel });
    await verifyDaemon({ statusExpression: CORE_STATUS, platform, appRoot: appRootOf(outDir, platform), executable, common, keychainSwitches, workspace: workspaceDir, dataDir: coreDataDir, environment: env, proxy: recorder.url, userDataDir, connectWorkbench, waitFor, check, modelCalls: fakeModel.calls, sample: async pid => { for (const endpoint of await directConnections(pid)) { sampledSockets++; if (!isLoopback(endpoint)) direct.add(endpoint); } } });
    const durableJobs = () => verifyDurableJobs({modelPort:fakeModel.port,platform,appRoot:appRootOf(outDir,platform),workspace:workspaceDir,dataDir:coreDataDir,environment:env,waitFor,check,modelCalls:fakeModel.calls});
    if (platform === "linux") await durableJobs();
    await verifyRemoteDaemon({ statusExpression: CORE_STATUS, platform, appRoot: appRootOf(outDir, platform), serverRoot: join(workRoot, `vscode-reh-${platform}-${arch}`), executable, environment: env, proxy: recorder.url, connectWorkbench, waitFor, check, runCommand, mouseClick, connectWebview, modelCalls: fakeModel.calls });
    if (platform !== "linux") await durableJobs();
    await verifyDisplayLanguage({ input: displayLanguage, executable, appRoot: appRootOf(outDir, platform), userDataDir, workspace: workspaceDir, directory: join(sandbox, "display-language"), environment: env, proxy: recorder.url, platform, check, waitFor, runCommand, connectWorkbench, connectWebview, directConnections, modelCalls: fakeModel.calls, sample: endpoints => { if (endpoints.length) sampledSockets++; for (const endpoint of endpoints) if (!isLoopback(endpoint)) direct.add(endpoint); } });
  }
} finally {
  clearInterval(sampler);
  try { await stopVerificationApp(gui); }
  finally { await recorder.close(); await fakeModel.close(); }
}

// 4. Network.
const hosts = [...new Set(recorder.seen.map((entry) => entry.host))].sort();
const guiHosts = [...new Set(recorder.seen.slice(guiStart).map((entry) => entry.host))].sort();
log(`hosts contacted: ${hosts.length === 0 ? "(none)" : hosts.join(", ")}`);
log(`hosts the running app contacted: ${guiHosts.length === 0 ? "(none)" : guiHosts.join(", ")}`);
// The app always holds loopback sockets (the proxy, the Core), so a sampler that never saw one
// isn't seeing the app at all, and "no direct connections" would mean nothing.
check(sampledSockets > 0, `the socket sampler sees the app's connections (${sampledSockets} samples with sockets)`);
check(direct.size === 0, `no direct connections that bypass the proxy${direct.size ? `: ${[...direct].join(", ")}` : ""}`);
const blocked = [...new Set(recorder.seen.filter((entry) => entry.blocked).map((entry) => entry.host))];
check(blocked.length === 0, `no requests to Microsoft hosts${blocked.length ? `: ${blocked.join(", ")}` : ""}`);
writeFileSync(join(workRoot, `network-${platform}-${arch}.json`), `${JSON.stringify({ hosts, guiHosts, direct: [...direct], requests: recorder.seen }, null, 2)}\n`);

rmSync(sandbox, { recursive: true, force: true });
if (failures.length > 0) {
  if (existsSync(appLogFile)) process.stderr.write(`\nThe app's last output (${appLogFile}):\n${readFileSync(appLogFile, "utf8").split(/\r?\n/).slice(-40).join("\n")}\n`);
  process.stderr.write(`\n${failures.length} check(s) failed.\n`);
  process.exit(1);
}
log("all checks passed");
process.exit(0);
