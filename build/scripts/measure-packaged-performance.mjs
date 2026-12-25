#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { Session, SessionId, TurnId } from "@mermaide/protocol";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { chromium } from "playwright";
import { connectCore } from "../../core/packages/cli/src/connect.ts";
import { workspaceDbPath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";
import { approveFixtureTrust } from "../../core/packages/cli/test/fixture-trust.ts";
import { percentile, summarizePerf } from "../../core/packages/telemetry/src/dogfood/report.ts";
import { readDogfoodData } from "../../core/packages/telemetry/src/dogfood/store.ts";
import { readBudgets } from "../../scripts/dogfood-gate.mjs";
import { workRoot } from "./lib.mjs";
import { seedOnboardingProfile } from "./onboarding-smoke.mjs";
import { stopVerificationApp } from "./verify-process.mjs";
import { evaluatePackagedBudgets } from "./performance-budgets.mjs";
import { nativeCommandFocusExpression, quickPickChoice } from "./smoke-quick-pick.mjs";

const pairs = 501, sampleCount = 20, idleWindowMs = 5_000, idleCount = 12;
const sessionId = SessionId.parse("ses_00000000000000000000000001");
const model = "fixture/local", streamingPrompt = "Begin the periodic performance fixture reply";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const execute = promisify(execFile);

async function until(label, observe, timeout = 30_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await observe();
    if (value) return value;
    await delay(100);
  } while (performance.now() < deadline);
  throw Error("Timed out waiting for " + label);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function seedHistory(dataDir, workspace) {
  const path = workspaceDbPath(dataDir, workspaceHash(workspace));
  mkdirSync(join(path, ".."), { recursive: true });
  const db = openDatabase(path);
  try {
    migrate(db);
    const sessions = createSessionStore(db), turns = createTurnStore(db);
    const at = new Date().toISOString();
    turns.transaction(() => {
      sessions.insert(Session.parse({
        id: sessionId, title: "Long performance fixture", titleSource: "user", type: "vibe",
        status: "idle", mode: "autopilot", model, pinned: false, effort: null, agent: "build", createdAt: at, updatedAt: at,
      }));
      for (let index = 1; index <= pairs; index++) {
        const id = TurnId.parse("trn_" + String(index).padStart(26, "0"));
        const prompt = `Fixture request ${index}. Review the local sample and summarize the relevant details.`;
        turns.insertTurn({
          id, sessionId, ordinal: index, state: "completed", prompt, operationKey: null, requestFingerprint: "performance",
          step: 1, error: null, agent: "build", model, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: at,
        });
        turns.appendMessage({ sessionId, turnId: id, at, message: { role: "user", content: [{ type: "text", text: prompt }] } });
        turns.appendMessage({ sessionId, turnId: id, at, message: {
          role: "assistant", content: [{ type: "text", text: `Fixture reply ${index}. The local sample is bounded and reproducible.\n\n- Confirm the input.\n- Read the result.` }],
        } });
      }
    });
  } finally { db.close(); }
}

async function measureStartup(core, workspace, dataDir, env) {
  for (let index = 0; index < sampleCount; index++) {
    const child = spawn(join(core, "node"), [join(core, "mermaide.mjs"), "serve", "--workspace", workspace,
      "--data-dir", dataDir, "--handshake", "--port", "0"], {
      env: { ...env, MERMAIDE_CORE_TOKEN: randomBytes(32).toString("base64url") },
      cwd: workspace, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "", diagnostics = "", failure;
    child.on("error", error => { failure = error; });
    child.stdout.on("data", bytes => { output += bytes; });
    child.stderr.on("data", bytes => { diagnostics = (diagnostics + bytes).slice(-4096); });
    try {
      await until("packaged Core handshake", () => {
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode || output.length > 8192) throw Error("Core did not produce a bounded handshake");
        return output.includes("\n") && Number.isInteger(JSON.parse(output.split("\n")[0]).port);
      });
      child.stdin.end();
      await until("clean Core shutdown", () => {
        if (child.exitCode === null) return false;
        assert.equal(child.exitCode, 0);
        return true;
      });
    } catch (error) {
      throw Error(`Packaged Core start ${index + 1} failed (exit ${child.exitCode ?? child.signalCode ?? "pending"})\n${diagnostics}`, { cause: error });
    } finally { await stopVerificationApp(child); }
  }
}

function openWorkbench(app, root, profile, workspace, env, proxy) {
  const child = spawn(join(app, "Contents", "MacOS", "Mermaide"), [
    `--user-data-dir=${profile}`, `--extensions-dir=${join(root, "extensions")}`, "--remote-debugging-port=0",
    "--force-disable-user-env", "--use-inmemory-secretstorage", "--use-mock-keychain", "--disable-workspace-trust",
    "--skip-welcome", "--skip-release-notes", `--proxy-server=${proxy}`, workspace,
  ], { env, detached: true, stdio: "ignore" });
  let launchError;
  child.on("error", error => { launchError = error; });
  return {
    child,
    async debuggingPort() {
      return until("packaged IDE debugging port", () => {
        if (launchError) throw launchError;
        if (child.exitCode !== null || child.signalCode) throw Error("Packaged IDE exited");
        const file = join(profile, "DevToolsActivePort");
        return existsSync(file) && Number(readFileSync(file, "utf8").split("\n")[0]);
      });
    },
  };
}

const nativeWindowProbe = `
ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run(argv) {
  var pid = Number(argv[0]), deadline = Date.now() + 15000, sawClosed = false;
  while (Date.now() < deadline) {
    var rows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)));
    var opened = rows.some(row => row.kCGWindowOwnerPID === pid && row.kCGWindowLayer === 0 &&
      row.kCGWindowBounds.Width >= 320 && row.kCGWindowBounds.Height >= 200);
    if (opened) {
      if (!sawClosed) throw Error("The native window opened before observation began");
      return String(Date.now());
    }
    sawClosed = true;
    $.NSThread.sleepForTimeInterval(0.01);
  }
  throw Error("The owned native window did not appear on screen");
}
`;

async function measureWindowStartup(app, root, profile, workspace, env, proxy) {
  const settings = readFileSync(join(profile, "User", "settings.json"));
  const dataDir = join(root, "window-data");
  const samples = [], corePids = new Set();
  for (let index = 0; index < sampleCount; index++) {
    const windowProfile = join(root, "window-" + index);
    mkdirSync(join(windowProfile, "User"), { recursive: true });
    writeFileSync(join(windowProfile, "User", "settings.json"), settings);
    const launch = openWorkbench(app, root, windowProfile, workspace, { ...env, MERMAIDE_CORE_DATA_DIR: dataDir }, proxy);
    let browser, attached;
    const abort = new AbortController();
    const nativeWindow = execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", nativeWindowProbe, String(launch.child.pid)],
      { timeout: 16_000, signal: abort.signal }).then(({ stdout }) => Number(stdout.trim()));
    void nativeWindow.catch(() => {});
    try {
      const port = await launch.debuggingPort();
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 15_000 });
      const page = await until("packaged workbench", () => browser.contexts().flatMap(ctx => ctx.pages())
        .find(candidate => candidate.url().includes("workbench.html")));
      const healthyMark = await page.waitForFunction(() => {
        const status = document.getElementById("mermaide.mermaide.mermaide.core")?.querySelector("[aria-label]")
          ?? document.querySelector("[aria-label^='Mermaide Core:']");
        return status?.getAttribute("aria-label") === "Mermaide Core: healthy" && Date.now();
      }, undefined, { polling: 20, timeout: 15_000 });
      const healthy = await healthyMark.jsonValue();
      const opened = await nativeWindow;
      assert.ok(Number.isSafeInteger(opened) && opened > 0 && Number.isSafeInteger(healthy) && healthy > 0);
      attached = await connectCore({ workspace, dataDir, startIfMissing: false, signal: AbortSignal.timeout(10_000) });
      assert.equal(attached.owned, false);
      assert.ok(!corePids.has(attached.run.pid), "The previous window's Core is still running");
      corePids.add(attached.run.pid);
      samples.push(Math.max(0, healthy - opened));
      // Quit through the workbench so the extension releases its owned Core
      // before the next fresh window.
      const cdp = await browser.newBrowserCDPSession();
      let closeError;
      void cdp.send("Browser.close").catch(error => { closeError = error; });
      await until("clean window shutdown", () => {
        if (launch.child.exitCode !== null) {
          assert.equal(launch.child.exitCode, 0);
          return true;
        }
        if (closeError && browser.isConnected()) throw closeError;
        return false;
      }, 10_000);
    } finally {
      abort.abort();
      try { await attached?.close(); }
      finally {
        try { await stopVerificationApp(launch.child); }
        finally { await browser?.close().catch(() => {}); }
      }
    }
  }
  return { samples, p95Ms: percentile(samples, 0.95) };
}

function makeModel() {
  const requests = { short: 0, streaming: 0 };
  let stream;
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const bytes of request) {
        body += bytes;
        if (body.length > 2_000_000) throw Error("Fixture request exceeded its bound");
      }
      const last = JSON.parse(body).messages.findLast(message => message.role === "user");
      const live = JSON.stringify(last).includes(streamingPrompt);
      const frame = (delta, finish_reason = null, usage) => {
        response.write(`data: ${JSON.stringify({ id: "perf", object: "chat.completion.chunk", model: "local", created: 1,
          choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`);
      };
      const complete = () => {
        frame({}, "stop", { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
        response.end("data: [DONE]\n\n");
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      frame({ role: "assistant", content: live ? "Performance stream started." : "Local performance reply." });
      if (!live) { requests.short++; complete(); return; }
      requests.streaming++;
      let chunk = 0;
      const interval = setInterval(() => frame({ content: `\n\nSample ${++chunk} verified fixture item ${chunk * 17 + 3}.` }), 100);
      const deadline = setTimeout(() => stop(), 45_000);
      const clear = () => { clearInterval(interval); clearTimeout(deadline); };
      const stop = () => { clear(); if (!response.destroyed && !response.writableEnded) complete(); };
      response.on("close", clear);
      stream = { stop };
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
  return { server, requests, finish: () => stream?.stop() };
}

/** Measure native input from its browser event to the next frame after the observable change. */
async function measureInteraction(chat, replySelector, kind, value, action) {
  const sample = chat.evaluate(({ replySelector, kind, value }) => new Promise(resolve => {
    const scroller = document.querySelector(".message-scroller");
    const target = kind === "wheel" ? scroller : document.querySelector("textarea.composer-input");
    const feed = document.querySelector("[role=feed]");
    const positions = () => [...feed.querySelectorAll("article")].map(item => item.getAttribute("aria-posinset")).join(",");
    const before = positions(), top = scroller.scrollTop;
    let frame, started;
    const isStreaming = () => Boolean(document.querySelector(replySelector + " .turn-state.calling_model"));
    const timeout = setTimeout(() => finish({ error: kind + " did not update the chat" }), 3_000);
    const finish = result => {
      clearTimeout(timeout); cancelAnimationFrame(frame); target.removeEventListener(kind, observe);
      resolve(result);
    };
    const observe = event => {
      if (!event.isTrusted) return;
      if (!isStreaming()) { finish({ error: "The reply stopped streaming before " + kind }); return; }
      started = performance.now();
      const paint = () => {
        if (!isStreaming()) { finish({ error: "The reply stopped streaming during " + kind }); return; }
        const changed = kind === "wheel" ? positions() !== before && scroller.scrollTop !== top : target.value === value;
        if (changed) frame = requestAnimationFrame(() => finish(performance.now() - started));
        else frame = requestAnimationFrame(paint);
      };
      frame = requestAnimationFrame(paint);
    };
    target.addEventListener(kind, observe, { once: true });
    window.__mermaidePerfArmed = true;
  }), { replySelector, kind, value });
  void sample.catch(() => {});
  try {
    await chat.waitForFunction(() => window.__mermaidePerfArmed, undefined, { timeout: 2_000 });
    await action();
    const result = await sample;
    if (typeof result !== "number") throw Error(result.error);
    return result;
  } finally {
    await sample.catch(() => {});
    await chat.evaluate(() => { delete window.__mermaidePerfArmed; });
  }
}

async function measureChat(page, client, fake) {
  await page.bringToFront();
  const command = "Mermaide: Open Chat in Editor";
  const choice = quickPickChoice(command, undefined, ">" + command);
  const paletteDeadline = performance.now() + 15_000;
  let ready = false;
  // Quick Input can retain focus after a native view opens. Prove that F1
  // opened the command palette before typing, then match the exact command.
  for (let attempt = 0; attempt < 4 && performance.now() < paletteDeadline; attempt++) {
    await page.keyboard.press("Escape");
    await page.evaluate(`${nativeCommandFocusExpression}?.focus()`);
    await page.keyboard.press("F1");
    try {
      const remaining = () => Math.max(1, Math.floor(paletteDeadline - performance.now()));
      await page.waitForFunction(() => {
        const input = document.activeElement;
        return input?.matches(".quick-input-widget input") && input.getBoundingClientRect().width > 0 && input.value.startsWith(">");
      }, undefined, { timeout: Math.min(2_500, remaining()) });
      await page.keyboard.press("Meta+A");
      await page.keyboard.insertText(">" + command);
      const choiceDeadline = Math.min(paletteDeadline, performance.now() + 3_000);
      while (performance.now() < choiceDeadline) {
        const active = await page.evaluate(choice);
        if (active === "ready") {
          await page.keyboard.press("Enter");
          ready = true;
          break;
        }
        if (active === "down" || active === "up") await page.keyboard.press(active === "down" ? "ArrowDown" : "ArrowUp");
        else await delay(100);
      }
      if (ready) break;
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
    }
  }
  assert.ok(ready, "The command palette did not expose Open Chat in Editor");
  const title = /Mermaide Chat/;
  const chat = await until("chat editor frame", async () => {
    for (const frame of page.frames().filter(frame => frame !== page.mainFrame())) {
      if (title.test(await frame.title().catch(() => ""))) return frame;
    }
  });
  await chat.locator(`#session-tab-${sessionId}`).click();
  const feed = chat.locator("[role=feed]");
  const initial = await until("all seeded chat messages", async () => {
    const first = feed.locator("article").first();
    if (!await first.count()) return;
    return Number(await first.getAttribute("aria-setsize")) === pairs * 2 && await feed.locator("article").count();
  });
  assert.ok(initial < pairs * 2, "The benchmark requires the virtualized feed");
  const started = await client.call("createTurn", { params: { id: sessionId }, body: { prompt: streamingPrompt, model } });
  assert.ok(started.ok, "The performance fixture turn was refused");
  try {
    const replySelector = `article[data-key=${JSON.stringify(started.value.id + ":assistant")}]`;
    const reply = chat.locator(replySelector);
    await reply.getByText("Performance stream started.", { exact: true }).waitFor({ state: "visible" });
    await reply.locator(".turn-state.calling_model").waitFor({ state: "attached" });
    const firstStreamText = await reply.textContent();
    const composer = chat.locator("textarea.composer-input");
    const scroll = chat.locator(".message-scroller");
    const scrollMs = [], inputMs = [];
    const viewport = await chat.evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio }));
    for (let index = 0; index < sampleCount; index++) {
      const box = await scroll.boundingBox();
      assert.ok(box);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      scrollMs.push(await measureInteraction(chat, replySelector, "wheel", null, () => page.mouse.wheel(0, index % 2 ? 4800 : -4800)));
      const value = "x".repeat(index + 1);
      await composer.focus();
      inputMs.push(await measureInteraction(chat, replySelector, "input", value, () => page.keyboard.insertText("x")));
    }
    assert.notEqual(await reply.textContent(), firstStreamText, "The live reply did not receive more text while measuring");
    fake.finish();
    await until("completed streaming fixture reply", async () => {
      const result = await client.call("getTurn", { params: { id: started.value.id } });
      if (!result.ok || ["failed", "cancelled", "interrupted", "awaiting_user", "awaiting_review"].includes(result.value.state)) {
        throw Error("The streaming fixture turn did not complete");
      }
      return result.value.state === "completed";
    });
    return { historyMessages: pairs * 2, initialRenderedArticles: initial, viewport, scrollMs, inputMs };
  } finally { fake.finish(); }
}

const { values } = parseArgs({ options: {
  app: { type: "string" },
  "release-metrics": { type: "boolean" },
  "check-budgets": { type: "boolean" },
  "real-home-startup": { type: "boolean" },
} });
const measureRelease = values["release-metrics"] || values["check-budgets"];
assert.equal(process.platform, "darwin", "This fixture requires the packaged macOS IDE");
const app = resolve(values.app ?? join(workRoot, `VSCode-darwin-${process.arch}`, "Mermaide.app"));
const appRoot = join(app, "Contents", "Resources", "app"), core = join(appRoot, "core");
const bundlePath = join(core, "mermaide.mjs");
assert.ok(existsSync(bundlePath), "Build the packaged IDE before measuring it");
const bundledNode = join(core, "node");
const measurementTools = [bundledNode, join(app, "Contents", "MacOS", "Mermaide"), "/usr/sbin/sysctl", "/usr/bin/sw_vers"];
if (measureRelease) measurementTools.push("/usr/bin/osascript");
for (const executable of measurementTools) accessSync(executable, constants.X_OK);
const artifact = {
  coreSha256: sha256(readFileSync(bundlePath)),
  node: execFileSync(bundledNode, ["--version"], { encoding: "utf8" }).trim(),
};
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mermaide-perf-")));
const workspace = join(root, "workspace"), home = join(root, "home"), profile = join(root, "user"), dataDir = join(root, "data");
const fake = makeModel(), denyProxy = createServer((_, response) => response.writeHead(403).end());
denyProxy.on("connect", (_, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
let child, browser, attached;
try {
  const api = await listen(fake.server), proxy = await listen(denyProxy);
  mkdirSync(workspace); mkdirSync(home); mkdirSync(join(profile, "User"), { recursive: true });
  seedOnboardingProfile(home, process.platform, workspace);
  writeFileSync(join(profile, "User", "settings.json"), JSON.stringify({
    "update.mode": "none", "workbench.startupEditor": "none", "extensions.autoUpdate": false,
    "http.proxy": proxy, "http.proxySupport": "override",
  }));
  const models = join(root, "models.yaml");
  writeFileSync(models, `version: 1
providers: { fixture: { sdk: openai-compatible, local: true, api: "${api}/v1" } }
models: { fixture/local: { contextWindow: 262144, maxOutput: 4096 } }
roles: { default: [fixture/local], cheap: [fixture/local] }
`);
  const env = {
    PATH: process.env.PATH, LANG: "en_US.UTF-8", HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost",
    MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_KEYCHAIN_PROBE: join(root, "keychain-probe"),
    MERMAIDE_DOGFOOD: "1", MERMAIDE_DOGFOOD_SAMPLE_MS: String(idleWindowMs), MERMAIDE_CORE_DATA_DIR: dataDir,
    MERMAIDE_CONFIG_DIR: join(root, "config"), MERMAIDE_MODELS_FILE: models, MERMAIDE_DEFAULT_MODEL: model,
  };
  writeFileSync(env.MERMAIDE_KEYCHAIN_PROBE, "");
  let windowStartup;
  if (measureRelease) {
    process.stderr.write("Measuring 20 window-to-handshake samples.\n");
    windowStartup = await measureWindowStartup(app, root, profile, workspace, env, proxy);
  }
  process.stderr.write("Measuring 20 packaged Core starts.\n");
  await measureStartup(core, workspace, join(root, "startup"), env);
  let realHomeStartup;
  if (values["real-home-startup"]) {
    // Keep config, Core data, the fixture model and keychain isolated. Only the
    // process's home-directory discovery context uses the maintainer's home.
    process.stderr.write("Measuring 20 packaged Core starts with the real home directory.\n");
    const realHome = homedir();
    const startupDir = join(root, "real-home-startup");
    await measureStartup(core, workspace, startupDir, { ...env, HOME: realHome, USERPROFILE: realHome, MERMAIDE_CORE_DATA_DIR: startupDir });
    const samples = readDogfoodData(startupDir, 0).samples.filter(sample => sample.metric === "startup_ms");
    assert.equal(samples.length, sampleCount);
    realHomeStartup = { samples: samples.map(sample => sample.value), p95Ms: percentile(samples.map(sample => sample.value), 0.95) };
  }
  seedHistory(dataDir, workspace);
  const launch = openWorkbench(app, root, profile, workspace, env, proxy);
  child = launch.child;
  const port = await launch.debuggingPort();
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 15_000 });
  const page = await until("packaged workbench", () => browser.contexts().flatMap(ctx => ctx.pages())
    .find(candidate => candidate.url().includes("workbench.html")));
  attached = await until("owning Core", () => connectCore({ workspace, dataDir, startIfMissing: false }).catch(() => undefined));
  const call = async (route, request = {}) => {
    const result = await attached.client.call(route, request);
    if (!result.ok) throw Error(`Performance fixture Core request ${route} failed: ${result.error.message}`);
    return result.value;
  };
  page.setDefaultTimeout(15_000);
  await approveFixtureTrust(`http://127.0.0.1:${attached.run.port}`, attached.token);
  const short = await call("createSession", { body: { title: "Overhead fixture", model } });
  process.stderr.write("Measuring 20 loopback model calls.\n");
  for (let index = 0; index < sampleCount; index++) {
    const { id } = await call("createTurn", { params: { id: short.id }, body: { prompt: "Local overhead fixture", model } });
    await until("finished loopback model call", async () => {
      const { state } = await call("getTurn", { params: { id } });
      if (["failed", "cancelled", "interrupted", "awaiting_user", "awaiting_review"].includes(state)) throw Error(`Fixture turn stopped: ${state}`);
      return state === "completed";
    });
  }
  assert.equal(fake.requests.short, sampleCount);
  const modelSamples = readDogfoodData(dataDir, 0).samples.filter(sample => sample.metric === "model_overhead_ms");
  assert.equal(modelSamples.length, sampleCount);
  process.stderr.write("Measuring trusted input and scrolling in a 1,002-message chat while the fake reply streams.\n");
  const chat = await measureChat(page, attached.client, fake);
  assert.equal(fake.requests.streaming, 1);
  assert.equal(fake.requests.short, sampleCount);
  process.stderr.write("Collecting 60 seconds of idle Core activity after the stream.\n");
  const idleSince = Date.now() + idleWindowMs;
  const idleSamples = await until("idle CPU and memory samples", () => {
    const samples = readDogfoodData(dataDir, idleSince).samples.filter(sample => sample.tsMs >= idleSince);
    const cpu = samples.filter(sample => sample.metric === "idle_cpu_pct"), rss = samples.filter(sample => sample.metric === "rss_mb");
    return cpu.length >= idleCount && rss.length >= idleCount && [...cpu.slice(0, idleCount), ...rss.slice(0, idleCount)];
  }, idleCount * idleWindowMs + 25_000);
  const startup = readDogfoodData(join(root, "startup"), 0).samples.filter(sample => sample.metric === "startup_ms");
  assert.equal(startup.length, sampleCount);
  assert.equal(readFileSync(env.MERMAIDE_KEYCHAIN_PROBE, "utf8"), "", "Performance fixture reached the OS keychain");
  const metrics = summarizePerf([...startup, ...modelSamples, ...idleSamples]);
  const budgets = readBudgets();
  const chatSummary = { ...chat, scrollMsP95: percentile(chat.scrollMs, 0.95), inputMsP95: percentile(chat.inputMs, 0.95) };
  let release;
  if (windowStartup) {
    const limits = JSON.parse(readFileSync(new URL("../../perf/budgets.json", import.meta.url), "utf8")).release;
    const gates = evaluatePackagedBudgets({ windowStartup, realHomeStartup, metrics, chat: chatSummary }, budgets, limits);
    release = { windowStartup, gates };
    if (values["check-budgets"] && gates.some(gate => !gate.passed)) {
      for (const gate of gates.filter(gate => !gate.passed)) {
        process.stderr.write(`${gate.metric} failed its budget (${gate.observed.toFixed(2)} ${gate.inclusive ? ">" : ">="} ${gate.limit}).\n`);
      }
      process.exitCode = 1;
    }
  }
  const sysctl = name => execFileSync("/usr/sbin/sysctl", ["-n", name], { encoding: "utf8" }).trim();
  assert.equal(sha256(readFileSync(bundlePath)), artifact.coreSha256, "The Core bundle changed during measurement");
  console.log(JSON.stringify({
    machine: { model: sysctl("hw.model"), cpu: sysctl("machdep.cpu.brand_string"), memoryBytes: Number(sysctl("hw.memsize")), macOS: execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim() },
    artifact,
    budgets: { startupMsP95: budgets.startupMsP95, modelOverheadMsP95: budgets.modelOverheadMsP95, idleCpuPctMean: budgets.idleCpuPctMean, idleRssMbP95: budgets.idleRssMbP95 },
    metrics, idleWindowMs, chat: chatSummary,
    ...(realHomeStartup && { realHomeStartup }),
    ...(release && { release }),
  }, null, 2));
} finally {
  fake.finish();
  try { await attached?.close(); }
  finally {
    try { await stopVerificationApp(child); }
    finally {
      await browser?.close().catch(() => {});
      for (const server of [fake.server, denyProxy]) { server.closeAllConnections(); server.close(); }
      rmSync(root, { recursive: true, force: true });
    }
  }
}
