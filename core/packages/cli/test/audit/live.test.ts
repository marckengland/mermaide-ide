import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync,appendFileSync } from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {expect,it} from "vitest";
import {Handshake,createClient,AuditPage,DoctorReport,MonitorDefinition,MonitorRecord,AttentionList,Session,Turn} from "@mermaide/protocol";
import {openDatabase} from "@mermaide/storage";
import {workspaceDbPath,workspaceHash} from "../../src/runfile.ts";
import {approveFixtureTrust} from "../fixture-trust.ts";
import {stopChild} from "../support.ts";
async function until(check:()=>boolean|Promise<boolean>){const end=Date.now()+15000;while(!await check()&&Date.now()<end)await new Promise(r=>setTimeout(r,20));expect(await check()).toBe(true);}
it("audits real Core actions, approvals, monitor jobs, restart and diagnostics with exactly two local fake requests",async()=>{
  const root = realpathSync(mkdtempSync(join(tmpdir(), "audit-live-"))), workspace = join(root, "workspace"), dataDir = join(root, "data"), home = join(root, "home");
  for (const path of [workspace, dataDir, home]) mkdirSync(path, { mode: 0o700 });
  let modelRequests = 0;
  const provider = createServer(async (req, res) => {
    if(req.method === "GET"){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({object:"list",data:[]}));return;}
    let body = ""; for await (const chunk of req) body += String(chunk); const request = JSON.parse(body); modelRequests++;
    const answered = request.messages.some((m: { role: string }) => m.role === "tool");
    const delta = answered ? { role: "assistant", content: "Completed audit fixture" } : { role: "assistant", tool_calls: [{ index: 0, id: "private-tool-call-canary", type: "function", function: { name: "question", arguments: JSON.stringify({ question: "private-question-canary", options: [{ label: "Proceed" }], allowText: false }) } }] };
    const chunk = (value: unknown, finish: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: value, finish_reason: finish }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const value of [chunk(delta, null), chunk({}, answered ? "stop" : "tool_calls"), { id: "fixture", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } }]) res.write(`data: ${JSON.stringify(value)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve)); const providerPort = (provider.address() as { port: number }).port;
  const models = join(root, "models.yaml"); writeFileSync(models, `version: 1\nproviders:\n  fixture: {name: Fixture, sdk: openai-compatible, api: 'http://127.0.0.1:${providerPort}/v1', env: [FIXTURE_KEY]}\nmodels:\n  fixture/model: {contextWindow: 32000, price: {input: 1, output: 1}, capabilities: {tools: true}}\nroles:\n  default: [fixture/model]\n`);
  const token = randomBytes(32).toString("base64url"), env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, MERMAIDE_CORE_TOKEN: token, FIXTURE_KEY: "fixture-key", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" }; delete env.MERMAIDE_DEFAULT_MODEL;
  const entry=fileURLToPath(new URL("../../src/main.ts",import.meta.url));let child:ReturnType<typeof spawn>|undefined;
  async function start(){let output="",logs="";child=spawn(process.execPath,[entry,"serve","--handshake","--workspace",workspace,"--data-dir",dataDir],{env,stdio:["pipe","pipe","pipe"]});child.stdout!.on("data",c=>output+=String(c));child.stderr!.on("data",c=>logs+=String(c));await until(()=>output.includes("\n")||child!.exitCode!==null);if(!output.includes("\n"))throw Error(logs);const ready=Handshake.parse(JSON.parse(output.split("\n")[0]!));return {baseUrl:`http://127.0.0.1:${ready.port}`,client:createClient({baseUrl:`http://127.0.0.1:${ready.port}`,token})};}
  try{
    let {baseUrl,client}=await start();await approveFixtureTrust(baseUrl,token);
    const created=await client.call("createSession",{body:{}});if(!created.ok)throw Error(created.error.message);const session=Session.parse(created.value);
    const submitted=await client.call("createTurn",{params:{id:session.id},body:{prompt:"private-prompt-canary"}});if(!submitted.ok)throw Error(submitted.error.message);const turn=Turn.parse(submitted.value);
    let card:any;await until(async()=>{const reply=await client.call("listAttention",{query:{session:session.id}});if(!reply.ok)throw Error(reply.error.message);card=AttentionList.parse(reply.value).attention.find(item=>item.kind==="question"&&item.status==="pending");return !!card;});
    const answer=await client.call("answerAttention",{params:{id:card.id},body:{optionId:card.options[0].id}});expect(answer.ok).toBe(true);
    await until(async()=>{const reply=await client.call("getTurn",{params:{id:turn.id}});return reply.ok&&Turn.parse(reply.value).state==="completed";});
    writeFileSync(join(workspace,"monitor-marker"),"present");
    const monitorReply=await client.call("createMonitor",{body:MonitorDefinition.parse({name:"private-monitor-canary",schedule:{everySeconds:60},check:{kind:"file",path:"monitor-marker"},condition:{kind:"exists",value:true},onTrigger:{kind:"notify"}})});if(!monitorReply.ok)throw Error(monitorReply.error.message);const monitor=MonitorRecord.parse(monitorReply.value);
    // Move this disposable occurrence's deadline to now; production scheduling still uses its real clock.
    const db=openDatabase(workspaceDbPath(dataDir,workspaceHash(workspace)));try{db.prepare("UPDATE monitors SET record=? WHERE id=?").run(JSON.stringify({...monitor,nextDue:0}),monitor.id);}finally{db.close();}
    const page=async()=>{const reply=await client.call("getAudit",{query:{verify:"true",limit:100}});if(!reply.ok)throw Error(reply.error.message);return AuditPage.parse(reply.value);};
    await until(async()=>{const current=await page();return current.entries.some(e=>e.kind==="monitor.trigger");});const first=await page();expect(first.integrity).toMatchObject({state:"healthy",verification:"full",complete:true});for(const kind of ["tool.state","approval.intent","attention.state","model.call","model.usage","job.intent","monitor.check","monitor.trigger"])expect(first.entries.some(e=>e.kind===kind)).toBe(true);
    expect(modelRequests).toBe(2);await stopChild(child!);child=undefined;({baseUrl,client}=await start());const restarted=await page();expect(restarted.integrity.entries).toBeGreaterThan(first.integrity.entries);expect(restarted.entries.filter(e=>e.kind==="monitor.trigger")).toHaveLength(1);expect(modelRequests).toBe(2);
    const path=join(dataDir,"audit","actions.jsonl"),bytes=readFileSync(path,"utf8");for(const value of ["private-prompt-canary","private-question-canary","private-tool-call-canary","private-monitor-canary","fixture-key",token])expect(bytes).not.toContain(value);
    const support=await client.call("prepareSupport",{body:{}});expect(support.ok).toBe(true);if(support.ok)expect(JSON.stringify(support.value)).not.toContain('"tool.state"');
    appendFileSync(path,"foreign-tail");const refused=await client.call("createTurn",{params:{id:session.id},body:{prompt:"must not send"}});expect(refused.ok).toBe(false);expect(modelRequests).toBe(2);
    const report=await client.call("getDoctor",{});expect(report.ok).toBe(true);if(report.ok)expect(DoctorReport.parse(report.value).checks.find(c=>c.id==="audit.integrity")).toMatchObject({status:"fail",code:"invalid"});expect((await page()).integrity.state).toBe("invalid");
    await stopChild(child!);child=undefined;const before=readFileSync(path);const inspect=spawn(process.execPath,[entry,"audit","--verify","--json","--workspace",workspace,"--data-dir",dataDir],{env,stdio:["ignore","pipe","pipe"]});let stdout="";inspect.stdout!.on("data",c=>stdout+=String(c));const code=await new Promise<number|null>(resolve=>inspect.once("exit",resolve));expect(code).toBe(1);expect(AuditPage.parse(JSON.parse(stdout)).integrity.state).toBe("invalid");expect(readFileSync(path)).toEqual(before);expect(modelRequests).toBe(2);
  }finally{if(child)await stopChild(child);await new Promise<void>(resolve=>provider.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}
},30000);
