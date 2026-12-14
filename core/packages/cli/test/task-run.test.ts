// Task 5.5 end to end: a Core started like the IDE starts it (serve.ts, from source) runs a spec
// task against a scripted Chat Completions server. The task's session writes a file with the real
// write tool; the verifier runs the confirmed project.json's commands through the permission
// policy and the sandbox; the SSE stream carries the run's mermaide.task events in order; the
// receipt is in spec.json and on the receipts route. POSIX shell lines, so skipped on Windows
// (backlog: the verifier under PowerShell).
import { execFileSync, spawn } from "node:child_process";
import { approveFixtureTrust } from "./fixture-trust.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodeReviewPage, CodeReviewRun, DecisionPage, EventEnvelope, Handshake, SpecMapSnapshot, SpecRunState, TASK_EVENT, TaskEvent, TaskReceiptList } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { removeDir, stopChild } from "./support.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const toolCall = (id: string, name: string, args: unknown) => ({ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } });

/** The main model writes the file on its first request. Review and decision roles have their own fixture responses. */
async function scriptedModel() {
  const requests: string[] = [];
  const decisionClosed = Promise.withResolvers<void>(), releaseDecision = Promise.withResolvers<void>();
  let authored = false, decisionStarted = false;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (data: Buffer) => (body += data.toString()));
    req.on("end", async () => {
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const request = JSON.parse(body) as {model:string};
      let events;
      if (request.model === "model-decision" && body.includes("Answer only the declared classification questions")) {
        res.flushHeaders();
        res.once("close", () => decisionClosed.resolve());
        decisionStarted = true;
        await releaseDecision.promise;
        if (res.destroyed) return;
        const answers = {
          q0:{selected:"0",probabilities:{0:1,1:0,2:0,3:0}},
          q1:{selected:"3",probabilities:{0:0,1:0,2:0,3:1}},
          q2:{selected:"1",probabilities:{0:0,1:1}},
        };
        events = [chunk({ content: JSON.stringify({answers}) }), chunk({}, "stop")];
      } else if (request.model.startsWith("model-review")) {
        const findings = ["First observation","Second observation"].map(message=>({path:"src/value.txt",line:1,severity:"P3",category:"maintainability",message}));
        events = [chunk({ content: JSON.stringify({summary:"Checked",findings}) }), chunk({}, "stop")];
      } else if (request.model === "model-1" && !authored) {
        authored = true;
        events = [chunk({ role: "assistant", tool_calls: [toolCall("call_w", "write", { path: "src/value.txt", content: "42\n" })] }), chunk({}, "tool_calls")];
      } else events = [chunk({ role: "assistant", content: "Done." }), chunk({}, "stop")];
      for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.write(`data: ${JSON.stringify({id:"c",object:"chat.completion.chunk",created:1,model:"m",choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}})}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { releaseDecision.resolve(); server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    requests, get decisionStarted(){return decisionStarted;}, decisionClosed:decisionClosed.promise, releaseDecision:releaseDecision.resolve,
  };
}

const TASKS = "# Implementation Plan\n\n- [ ] 1. Value\n  - [ ] 1.1 Write the value to `src/value.txt`\n    - _Requirements: 1.1_\n";

describe.skipIf(process.platform === "win32")("a spec task through the Core process", () => {
  it.each(["normal","late triage","CI drain","source drift","test mismatch"] as const)("runs the production verification lifecycle through Core (%s)", async scenario => {
    const model = await scriptedModel();
    // On Linux the sandbox gives each command a private /tmp, so the workspace is under home there.
    const dir = realpathSync(mkdtempSync(join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-task-run-")));
    cleanups.push(() => removeDir(dir));
    const ws = join(dir, "ws");
    const spec = join(ws, ".mermaide", "specs", "demo");
    mkdirSync(spec, { recursive: true });
    mkdirSync(join(ws, "scripts"));
    writeFileSync(join(ws, "scripts", "build.sh"), 'echo "build ok"\n');
    writeFileSync(join(ws, "scripts", "test.sh"), 'grep -q 42 src/value.txt || { echo "expected 42 in src/value.txt" >&2; exit 1; }\n');
    if (scenario === "source drift") {
      // Both runs pass the test. Only the first writes a different source after the assertion.
      writeFileSync(join(ws, "scripts", "test.sh"), [
        "grep -qx 42 src/value.txt || exit 1",
        "grep -qx 'edited during verification' src/value.txt || printf '%s\\n' 'edited during verification' >> src/value.txt",
        "",
      ].join("\n"));
    }
    for (const script of ["build.sh", "test.sh"]) chmodSync(join(ws, "scripts", script), 0o755);
    writeFileSync(join(ws, ".mermaide", "permissions.yaml"), "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n  - { kind: write, pattern: 'src/**', decision: allow }\n");
    const mismatch = scenario === "test mismatch";
    const requirements = "# Requirements\n\n### Requirement 1: Value\n\n#### Acceptance Criteria\n1. THE Demo SHALL keep 42 in src/value.txt.\n"
      + (mismatch ? "2. THE Demo SHALL retain the value across a workspace restart.\n" : "");
    const tasks = mismatch
      ? TASKS.replace("_Requirements: 1.1_", "_Requirements: 1.1, 1.2_") + "    - Verify R1.1 with `sh scripts/criterion.sh`\n"
      : TASKS;
    const design = "# Design\n\n## Storage (R1.1, R1.2)\nKeep the value in src/value.txt.\n";
    if (mismatch) {
      writeFileSync(join(ws, "scripts", "criterion.sh"), "grep -qx 42 src/value.txt\n");
      writeFileSync(join(spec, "design.md"), design);
    }
    writeFileSync(join(spec, "requirements.md"), requirements);
    writeFileSync(join(spec, "tasks.md"), tasks);
    const approval = (content: string) => mismatch ? { at: new Date().toISOString(), sha256: createHash("sha256").update(content).digest("hex") } : null;
    const metadata = { version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: approval(requirements), design: approval(design), tasks: approval(tasks) } };
    writeFileSync(join(spec, "spec.json"), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    const models = join(dir, "models.yaml");
    const modelPrice = "{ contextWindow: 8192, price: { input: 2, output: 8 } }";
    const triageEnabled = scenario !== "normal" && !mismatch;
    const reviewModels = triageEnabled ? `  fake/model-review: ${modelPrice}\n  fake/model-review-two: ${modelPrice}\n  fake/model-decision: ${modelPrice}\n` : "";
    const reviewRoles = triageEnabled ? "  cheap: [fake/model-decision]\n  review: [fake/model-review, fake/model-review-two]\n" : "";
    writeFileSync(models, `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${model.port}/v1", env: [FAKE_API_KEY] }\nmodels:\n  fake/model-1: ${modelPrice}\n${reviewModels}roles:\n  default: [fake/model-1]\n${reviewRoles}`);
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const home = join(dir, "home");
    mkdirSync(home);
    const token = randomBytes(32).toString("base64url");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_CORE_TOKEN: token, MERMAIDE_MODELS_FILE: models, FAKE_API_KEY: "sk-fake", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" };
    delete env.MERMAIDE_DEFAULT_MODEL;
    const args = [main, "serve", "--handshake", "--workspace", ws, "--data-dir", dataDir];
    const ciId = "ci-run-00000000-0000-0000-0000-000000000000";
    if (scenario==="CI drain") {
      const config = join(dir,"invocation.json");
      writeFileSync(config, JSON.stringify({id:ciId,policy:{version:1},budgetUsd:1}),{mode:0o600});
      args.push("--run-config",config);
      execFileSync("git",["init","-q",ws]);
      mkdirSync(join(ws,"src"));
      writeFileSync(join(ws,"src","value.txt"),"42\n");
      execFileSync("git",["-C",ws,"add","--","src/value.txt"]);
    }
    const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    cleanups.push(() => stopChild(child));
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    for (let i = 0; i < 500 && !stdout.includes("\n") && child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stdout, stderr).toContain("\n");
    const handshake = Handshake.parse(JSON.parse(stdout.split("\n")[0] ?? "null"));
    const base = `http://127.0.0.1:${handshake.port}`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    await approveFixtureTrust(base, token);
    const reviewPage = async () => CodeReviewPage.parse(await (await fetch(`${base}/mermaide/v1/code-reviews`,{headers})).json());
    const decisionPage = async () => DecisionPage.parse(await (await fetch(`${base}/mermaide/v1/decisions?point=review_triage`,{headers})).json());
    if (triageEnabled) {
      const response = await fetch(`${base}/mermaide/v1/decisions/settings`, {method:"PUT",headers,body:JSON.stringify({point:"review_triage",mode:"on",timeoutMs:10_000,expectedRevision:0})});
      expect(response.status,await response.text()).toBe(200);
    }
    if (scenario==="CI drain") {
      const response = await fetch(`${base}/mermaide/v1/code-reviews`,{method:"POST",headers,body:JSON.stringify({target:{kind:"staged"}})});
      const run = CodeReviewRun.parse(await response.json());
      await expect.poll(async()=>(await reviewPage()).runs[0]?.state,{timeout:6000}).toBe("completed");
      await expect.poll(()=>model.decisionStarted,{timeout:3000}).toBe(true);
      expect((await reviewPage()).triaging).toEqual([run.id]);
      const finish = await fetch(`${base}/mermaide/v1/run/finish`,{method:"POST",headers,body:JSON.stringify({id:ciId})});
      expect(finish.status,stderr).toBe(200);
      expect(await finish.json()).toMatchObject({id:ciId});
      expect((await decisionPage()).records).toMatchObject([{reason:"cancelled",acted:false,messageId:null}]);
      expect((await reviewPage()).triaging??[]).toEqual([]);
      expect((await reviewPage()).runs[0]).not.toHaveProperty("triage");
      await model.decisionClosed;
      model.releaseDecision();
      return;
    }
    if (scenario==="late triage") {
      const response = await fetch(`${base}/mermaide/v1/code-reviews/settings`,{method:"PUT",headers,body:JSON.stringify({expectedRevision:0,onStop:false,specTask:true,mode:"code"})});
      expect(response.status,await response.text()).toBe(200);
    }

    // The task events, from the SSE stream.
    const events: TaskEvent[] = [];
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const stream = await fetch(`${base}/v1/event`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
    void (async () => {
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        buffer += value ?? "";
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (!frame.includes(`event: ${TASK_EVENT}\n`) || data === undefined) continue;
          events.push(TaskEvent.parse(EventEnvelope.parse(JSON.parse(data)).data));
        }
      }
    })();

    // The user confirms the proposed project.json (here: the scripts'), then starts the task.
    const confirmed = await fetch(`${base}/mermaide/v1/project`, { method: "PUT", headers, body: JSON.stringify({ text: `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" })}\n`, baseSha256: null }) });
    expect(confirmed.status, stderr).toBe(200);
    const started = await fetch(`${base}/mermaide/v1/specs/demo/tasks/1.1/run`, { method: "POST", headers, body: "{}" });
    expect(started.status, stderr).toBe(202);
    expect(SpecRunState.parse(await started.json())).toMatchObject({ id: "demo", mode: "task", queue: ["1.1"] });
    for (let i = 0; i < 1000 && !events.some((event) => event.reason === "ended" || event.reason === "stopped"); i++) await new Promise((resolve) => setTimeout(resolve, 20));

    if (scenario === "source drift") {
      const loadReceipts = async () => TaskReceiptList.parse(await (await fetch(`${base}/mermaide/v1/specs/demo/receipts`, { headers })).json()).receipts;
      const checks = ["build", "test"].map(name => expect.objectContaining({ name, status: "passed", exitCode: 0 }));
      expect(events).toContainEqual(expect.objectContaining({ reason: "ended", outcome: "stopped_on_failure" }));
      expect(events).toContainEqual(expect.objectContaining({ reason: "verified", verification: "blocked", failedChecks: [] }));
      expect(readFileSync(join(ws, "src", "value.txt"), "utf8")).toBe("42\nedited during verification\n");
      expect(readFileSync(join(spec, "tasks.md"), "utf8")).toBe(TASKS);
      const first = await loadReceipts();
      expect(first).toMatchObject([{ task: "1.1", outcome: "blocked", verification: "failed", reason: "Source changed during verification. Rerun the task against the current files.", attentionId: expect.any(String), attemptResults: [{ verification: "blocked", checks: expect.arrayContaining(checks) }] }]);

      events.length = 0;
      const retry = await fetch(`${base}/mermaide/v1/specs/demo/tasks/1.1/run`, { method: "POST", headers, body: "{}" });
      expect(retry.status, stderr).toBe(202);
      for (let i = 0; i < 1000 && !events.some(event => event.reason === "ended"); i++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(events).toContainEqual(expect.objectContaining({ reason: "ended", outcome: "done" }));
      expect(readFileSync(join(spec, "tasks.md"), "utf8")).toBe(TASKS.replace(/- \[ \]/g, "- [x]"));
      const both = await loadReceipts();
      expect(both).toHaveLength(2);
      expect(both).toContainEqual(first[0]);
      expect(both).toContainEqual(expect.objectContaining({ task: "1.1", outcome: "passed", verification: "passed", attemptResults: [expect.objectContaining({ verification: "passed", checks: expect.arrayContaining(checks) })] }));
      return;
    }

    expect(
      events.map((event) => [event.reason, "outcome" in event ? event.outcome : "verification" in event ? event.verification : null]),
      stderr,
    ).toEqual([
      ["started", null],
      ["attempt", null],
      ["verified", "passed"],
      ["finished", "passed"],
      ["ended", "done"],
    ]);
    expect(events[0]).toMatchObject({ reason: "started", mode: "task", task: "1.1", model: "fake/model-1" });
    if(scenario==="normal")expect(model.requests).toHaveLength(2);
    expect(readFileSync(join(ws, "src", "value.txt"), "utf8")).toBe("42\n");
    expect(readFileSync(join(spec, "tasks.md"), "utf8")).toBe(tasks.replace(/- \[ \]/g, "- [x]"));
    const receipts = TaskReceiptList.parse(await (await fetch(`${base}/mermaide/v1/specs/demo/receipts`, { headers })).json());
    expect(receipts.receipts).toMatchObject([{ task: "1.1", outcome: "passed", model: "fake/model-1", modelSource: "default", attempts: 1, verification: "passed", changedFiles: ["src/value.txt"] }]);
    expect(receipts.receipts[0]?.attemptResults[0]?.checks.map((check) => [check.name, check.status])).toEqual([
      ["build", "passed"],
      ["test", "passed"],
      ["typecheck", "skipped"],
      ["lint", "skipped"],
      ...(scenario==="late triage"?[["review","passed"]]:[]),
    ]);
    expect(JSON.parse(readFileSync(join(spec, "spec.json"), "utf8"))).toMatchObject({ runs: { "1.1": [{ outcome: "passed", sessionId: receipts.receipts[0]?.sessionId }] } });
    expect(SpecRunState.parse(await (await fetch(`${base}/mermaide/v1/specs/demo/run`, { headers })).json())).toMatchObject({ mode: null });
    if (mismatch) {
      const checks = receipts.receipts[0]?.attemptResults[0]?.checks;
      expect(checks).toContainEqual(expect.objectContaining({ name: "test", command: "sh scripts/test.sh", status: "passed", exitCode: 0 }));
      expect(checks?.map(check => check.command)).not.toContain("sh scripts/criterion.sh");
      const response = await fetch(`${base}/mermaide/v1/specs/demo/map?task=1.1`, { headers });
      expect(response.status).toBe(200);
      const map = SpecMapSnapshot.parse(await response.json());
      expect(map.nodes).toContainEqual(expect.objectContaining({ id: "task:1.1", state: "verified" }));
      expect(map.nodes.filter(node => node.kind === "criterion")).toMatchObject([
        { id: "criterion:1.1", state: "unverified", reason: "The mapped test command did not run in the latest task attempt." },
        { id: "criterion:1.2", state: "unverified", reason: "No task maps a test to this criterion." },
      ]);
      expect(JSON.stringify(map)).not.toContain("sh scripts/criterion.sh");
    }
    if (scenario==="late triage") {
      const pending=await reviewPage(),run=pending.runs[0]!;
      expect(run).toMatchObject({state:"completed",verdict:"findings",findings:[{severity:"P3",status:"confirmed"},{severity:"P3",status:"confirmed"}]});
      expect(pending.triaging??[],JSON.stringify(await decisionPage())).toEqual([run.id]);
      await expect.poll(()=>model.decisionStarted,{timeout:3000}).toBe(true);
      model.releaseDecision();
      const [first,second]=run.findings;
      await expect.poll(async()=>(await reviewPage()).runs[0]?.triage,{timeout:6000}).toEqual({order:[second!.id,first!.id],duplicates:[{findingId:second!.id,duplicateOf:first!.id}]});
      const canonical=CodeReviewRun.parse(await (await fetch(`${base}/mermaide/v1/code-reviews/${run.id}`,{headers})).json());
      expect(canonical).toEqual(run);
      const worker=run.groups[0]!.workers[0]!;
      expect((await decisionPage()).records).toMatchObject([{acted:true,sessionId:worker.sessionId,turnId:worker.turnId,messageId:null}]);
      expect(TaskReceiptList.parse(await (await fetch(`${base}/mermaide/v1/specs/demo/receipts`,{headers})).json())).toEqual(receipts);
    }
  }, 60_000);
});
