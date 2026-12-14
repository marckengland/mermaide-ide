// HookService's triggers outside the tool-action pipeline, with real sandboxed commands: the spec
// engine's seam (synthetic PreTaskExec and PostTaskExec events, as task 5.x will send), PreCompact
// (the seam for 6.5), SessionStart from the EventBus, and IDE file events, including the
// attribution that carries an agent edit's session and hook chain (R5.6) to the IDE's echo.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SessionId, TurnId } from "@mermaide/protocol";
import { EventBus, NO_HOOK_CAUSE } from "@mermaide/engine";
import { afterAll, describe, expect, it } from "vitest";
import { HookService, type SpecTaskRef } from "../src/index.ts";
import { agent, command, hookItem, setup } from "./support.ts";

const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));
const task: SpecTaskRef = { spec: "mermaide-ide", id: "4.5", title: "Build the hooks engine", requirements: ["5.1"] };
const read = (file: string) => readFileSync(join(env.ws, file), "utf8");

describe.skipIf(process.platform === "win32")("HookService triggers", () => {
  it("PreTaskExec: exit 2 blocks the task with stderr, and the task is on stdin", async () => {
    const service = new HookService({ engine: env.engine([hookItem("gate", [command("gate", "PreTaskExec", "cat > task.json; echo 'tests are red' >&2; exit 2")])]), workspace: env.ws });
    expect(await service.taskStarting({ sessionId: "ses_spec", task })).toEqual({ decision: "block", reason: "tests are red", cause: { hooks: ["hook:gate/gate"], depth: 1 } });
    expect(JSON.parse(read("task.json"))).toMatchObject({ hook_event_name: "PreTaskExec", session_id: "ses_spec", task });
  });

  it("PreTaskExec: exit 0 runs the task; an agent action waits for the session's next model call", async () => {
    const service = new HookService({ engine: env.engine([hookItem("plan", [command("ok", "PreTaskExec", "exit 0"), agent("remind", "PreTaskExec", "Read the task's requirements first.")])]), workspace: env.ws });
    expect(await service.taskStarting({ sessionId: "ses_spec", task })).toEqual({ decision: "run" });
    expect(await service.reminders("ses_spec")).toEqual([{ text: "Read the task's requirements first.", cause: { hooks: ["hook:plan/ok", "hook:plan/remind"], depth: 1 } }]);
    // Handed out once.
    expect(await service.reminders("ses_spec")).toEqual([]);
  });

  it("PostTaskExec gets the task and its outcome", async () => {
    const service = new HookService({ engine: env.engine([hookItem("after", [command("after", "PostTaskExec", "cat > done.json")])]), workspace: env.ws });
    expect(await service.taskFinished({ sessionId: "ses_spec", task: { ...task, outcome: "done" } })).toEqual({ fired: ["hook:after/after"], suppressed: [] });
    expect(JSON.parse(read("done.json"))).toMatchObject({ hook_event_name: "PostTaskExec", task: { id: "4.5", outcome: "done" } });
  });

  it("PreCompact runs before compaction and never blocks it", async () => {
    const service = new HookService({ engine: env.engine([hookItem("save", [command("save", "PreCompact", "cat > compact.json; exit 2")])]), workspace: env.ws });
    await service.preCompact({ sessionId: "ses_c", turnId: "trn_c" }, new AbortController().signal);
    expect(JSON.parse(read("compact.json"))).toMatchObject({ hook_event_name: "PreCompact", session_id: "ses_c" });
  });

  it("SessionStart fires on the EventBus's session.created; stdout and agent prompts wait for the first model call", async () => {
    const events = new EventBus({ capacity: 10, clock: Date.now });
    const service = new HookService({ engine: env.engine([hookItem("start", [command("branch", "SessionStart", "echo 'on branch main'"), agent("rules", "SessionStart", "Keep commits small.")])]), workspace: env.ws });
    const stop = service.attach(events);
    events.emit({ type: "session.created", data: { sessionId: "ses_new" } });
    // The first model call waits for the SessionStart hooks still running.
    const reminders = await service.reminders("ses_new");
    expect(reminders.map((reminder) => reminder.text).sort()).toEqual(["Keep commits small.", "on branch main"]);
    stop();
  });

  it("IDE file events: fired after the answer, matched by path, reminders for any session", async () => {
    const service = new HookService({ engine: env.engine([hookItem("docs", [agent("links", "PostFileSave", "Check the doc's links.", "\\.md$"), command("log", "PostFileDelete", "cat >> deleted.jsonl")])]), workspace: env.ws });
    expect(service.acceptFileEvents([{ trigger: "PostFileSave", path: "docs/a.md" }, { trigger: "PostFileSave", path: "src/a.ts" }, { trigger: "PostFileDelete", path: join(env.ws, "old.txt") }])).toEqual({ events: 3, hooks: 2 });
    await service.idle();
    expect(JSON.parse(read("deleted.jsonl"))).toMatchObject({ hook_event_name: "PostFileDelete", file_path: join(env.ws, "old.txt") });
    expect(await service.reminders("ses_any")).toEqual([{ text: "Check the doc's links.", cause: { hooks: ["hook:docs/links"], depth: 1 } }]);
  });

  it("an IDE event for a file the agent just edited carries the edit's session and hook chain", async () => {
    const service = new HookService({ engine: env.engine([hookItem("fmt", [agent("format", "PostFileSave", "Format it."), agent("lint", "PostFileSave", "Lint it.")])]), workspace: env.ws });
    // The edit was made by a model step that a `format` reminder caused.
    service.filesEdited({ sessionId: "ses_edit", files: ["src/a.ts"], cause: { hooks: ["hook:fmt/format"], depth: 1 } });
    expect(service.acceptFileEvents([{ trigger: "PostFileSave", path: "src/a.ts" }])).toEqual({ events: 1, hooks: 1 });
    await service.idle();
    // `format` doesn't fire on its own echo; `lint` does, one level deeper, for that session.
    expect(await service.reminders("ses_edit")).toEqual([{ text: "Lint it.", cause: { hooks: ["hook:fmt/format", "hook:fmt/lint"], depth: 2 } }]);
    // Another file isn't attributed.
    expect(service.acceptFileEvents([{ trigger: "PostFileSave", path: "src/b.ts" }])).toEqual({ events: 1, hooks: 2 });
    await service.idle();
  });

  it("a file a command hook creates doesn't fire that hook again", async () => {
    const service = new HookService({ engine: env.engine([hookItem("copy", [command("copy", "PostFileCreate", 'n=$(ls copies 2>/dev/null | wc -l | tr -d " "); mkdir -p copies; touch "copies/$n"')])]), workspace: env.ws });
    expect(await service.fileEvent({ trigger: "PostFileCreate", path: "seed.txt" })).toEqual({ fired: ["hook:copy/copy"], suppressed: [] });
    // The IDE reports the file the hook made: it carries the hook's chain.
    expect(service.acceptFileEvents([{ trigger: "PostFileCreate", path: "copies/0" }])).toEqual({ events: 1, hooks: 0 });
    expect(await service.fileEvent({ trigger: "PostFileCreate", path: "copies/0" })).toEqual({ fired: [], suppressed: ["hook:copy/copy"] });
  });

  it("a Stop hook's exit 2 keeps the turn going, and can't do it on the step its own reason caused", async () => {
    const service = new HookService({ engine: env.engine([hookItem("tests", [command("tests", "Stop", "echo '1 test failing' >&2; exit 2")])]), workspace: env.ws });
    const signal = new AbortController().signal;
    const first = await service.stop({ sessionId: "ses_stop", turnId: "trn_stop", cause: NO_HOOK_CAUSE }, signal);
    expect(first).toEqual({ decision: "continue", reason: "1 test failing", cause: { hooks: ["hook:tests/tests"], depth: 1 } });
    if (first.decision !== "continue") throw new Error("expected continue");
    expect(await service.stop({ sessionId: "ses_stop", turnId: "trn_stop", cause: first.cause }, signal)).toEqual({ decision: "stop" });
  });
});

it('PreCommit blocks on exit 2 and PostCommit retains feedback without rewriting the commit',async()=>{
 const service=new HookService({engine:env.engine([hookItem('git-gate',[command('pre','PreCommit','echo blocked >&2; exit 2'),command('post','PostCommit','echo after >&2; exit 2')])]),workspace:env.ws});
 expect(await service.gitHook({trigger:'PreCommit'})).toMatchObject({allowed:false,message:expect.stringContaining('blocked')});
 expect(await service.gitHook({trigger:'PostCommit'})).toMatchObject({allowed:true,message:expect.stringContaining('after')});
});

it('reports a failed PostCommit command independently of Git exit status',async()=>{
 const service=new HookService({engine:env.engine([hookItem('git-failure',[command('post','PostCommit','echo post failed >&2; exit 17')])]),workspace:env.ws});
 expect(await service.gitHook({trigger:'PostCommit'})).toMatchObject({allowed:false,message:expect.stringContaining('17')});
});
it('preserves native hook denials and consumes plugin context through the normal hook path',async()=>{
 const controller=new AbortController();
 const service=new HookService({engine:env.engine([]),workspace:env.ws,external:async event=>({context:event.trigger==='UserPromptSubmit'?['plugin context']:[],denied:event.trigger==='PreToolUse'?'plugin denied':null})});
 expect(await service.userPromptSubmit({sessionId:'ses_plugin',turnId:'trn_plugin',prompt:'sample'},controller.signal)).toMatchObject({decision:'continue',context:{text:'plugin context'}});
 expect(await service.preToolUse({sessionId:SessionId.parse('ses_00000000000000000000000001'),turnId:TurnId.parse('trn_00000000000000000000000001'),toolCallId:'tc_plugin',name:'read',args:{},cause:NO_HOOK_CAUSE},controller.signal)).toMatchObject({decision:'deny',reason:'plugin denied'});
});
it('converts a rejected plugin hook into an explicit denial',async()=>{
 const service=new HookService({engine:env.engine([]),workspace:env.ws,external:async()=>{throw Error('isolated worker timed out');}});
 await expect(service.preToolUse({sessionId:SessionId.parse('ses_00000000000000000000000001'),turnId:TurnId.parse('trn_00000000000000000000000001'),toolCallId:'tc_plugin_timeout',name:'read',args:{},cause:NO_HOOK_CAUSE},new AbortController().signal)).resolves.toMatchObject({decision:'deny',reason:'Plugin hook failed.'});
});
it('routes plugin post-tool and compaction text into feedback and reminders',async()=>{
 const service=new HookService({engine:env.engine([]),workspace:env.ws,external:async()=>({context:['plugin output'],denied:null})}),signal=new AbortController().signal;
 expect(await service.postToolUse({sessionId:SessionId.parse('ses_00000000000000000000000001'),turnId:TurnId.parse('trn_00000000000000000000000001'),toolCallId:'tc_plugin_feedback',name:'read',args:{},cause:NO_HOOK_CAUSE,output:'native',isError:false},signal)).toMatchObject({feedback:'plugin output'});
 await service.preCompact({sessionId:'ses_compact_plugin',turnId:'trn_compact_plugin'},signal);
 expect(await service.reminders('ses_compact_plugin')).toMatchObject([{text:expect.stringContaining('plugin output')}]);
});
it('contains SessionStart worker rejection and settles its pending reminder wait',async()=>{
 const service=new HookService({engine:env.engine([]),workspace:env.ws,external:async()=>{throw Error('worker unloaded');}});
 await expect(service.sessionStarted('ses_plugin_start')).resolves.toEqual({fired:[],suppressed:[]});
 expect(await service.reminders('ses_plugin_start')).toMatchObject([{text:expect.stringContaining('Plugin hook failed.')}]);
});

it("recognizes live submit hooks and conservatively handles an unknown external hook without executing either", () => {
  const config = hookItem("admit", [command("submit", "UserPromptSubmit", "exit 2")]);
  let configured = false, plugin = false;
  const engine = env.engine(() => configured ? [config] : []);
  const external = async () => { throw Error("Preflight must not run a hook"); };
  const service = new HookService({ engine, workspace: env.ws, external, draftNeedsAdmission: () => plugin });
  expect(service.requiresPromptAdmission("fixture")).toBe(false);
  configured = true; expect(service.requiresPromptAdmission("fixture")).toBe(true);
  configured = false; plugin = true; expect(service.requiresPromptAdmission("fixture")).toBe(true);
  expect(new HookService({ engine, workspace: env.ws, external }).requiresPromptAdmission("fixture")).toBe(true);
});
