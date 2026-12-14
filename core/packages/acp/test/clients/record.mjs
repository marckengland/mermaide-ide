// Optional native-client harness. Logs only protocol facts from the isolated fake-provider run.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [fixture, label] = process.argv.slice(2);
if (!fixture || !["zed", "jetbrains"].includes(label)) throw new Error("Usage: node record.mjs <fixture-directory> <zed|jetbrains>");
const config = JSON.parse(readFileSync(join(fixture, "launch.json"), "utf8"));
const child = spawn(config.node, [config.main, "acp", "--workspace", config.workspace, "--data-dir", config.dataDir], { env: { ...process.env, ...config.env }, stdio: ["pipe", "pipe", "pipe"] });
const requests = new Map(), log = join(fixture, label + "-protocol.jsonl");
const workflows = new Set(["vibe", "plan", "spec", "bugfix"]);
function record(direction, line) {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.method && message.id !== undefined) requests.set(direction + ":" + message.id, message.method);
  const method = message.method ?? requests.get((direction === "client" ? "agent" : "client") + ":" + message.id);
  if (typeof method !== "string" || !/^(initialize|authenticate|session\/[a-z_]+)$/.test(method)) return;
  const entry = { direction, method };
  if (method === "initialize" && direction === "client") {
    entry.client = { name: String(message.params?.clientInfo?.name ?? "").slice(0, 80), version: String(message.params?.clientInfo?.version ?? "").slice(0, 160) };
  }
  const mode = message.params?.modeId ?? (message.params?.configId === "workflow" ? message.params?.value : undefined);
  if (workflows.has(mode)) entry.mode = mode;
  const update = message.params?.update;
  if (update) {
    entry.update = update.sessionUpdate;
    if (update.content?.type === "text") entry.fixtureReply = update.content.text === "ACP fixture reply";
    if (["pending", "in_progress", "completed", "failed"].includes(update.status)) entry.status = update.status;
    if (update.sessionUpdate === "usage_update") entry.usage = { used: update.used, size: update.size, output: update._meta?.["mermaide/usage"]?.output };
  }
  if (["end_turn", "cancelled"].includes(message.result?.stopReason)) entry.stopReason = message.result.stopReason;
  if (message.result?.protocolVersion) entry.protocolVersion = message.result.protocolVersion;
  if (message.error) entry.errorCode = message.error.code;
  // Prompts, tool arguments, attention capabilities, RPC IDs and credentials stay out of logs.
  appendFileSync(log, JSON.stringify(entry) + "\n", { mode: 0o600 });
}
for (const [direction, stream] of [["client", process.stdin], ["agent", child.stdout]]) {
  let buffer = "";
  stream.on("data", (bytes) => {
    buffer += bytes.toString();
    if (buffer.length > 2 * 1024 * 1024) { child.kill("SIGTERM"); return; }
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) { record(direction, buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
  });
}
process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
process.stdin.on("end", () => child.stdin.end());
child.on("error", () => { process.stderr.write("ACP conformance adapter could not start.\n"); process.exitCode = 1; });
child.on("exit", (code) => process.exit(code ?? 1));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
