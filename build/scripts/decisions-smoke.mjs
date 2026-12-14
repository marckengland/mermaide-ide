import { join } from "node:path";
import { createClient } from "@mermaide/protocol";
import { openDecisionStore } from "@mermaide/telemetry";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";
import { decisionFixture } from "../../extensions/mermaide/test/webview/support/decision-fixture.ts";

const initialPrompt = "DECISIONS_NATIVE_OPEN: read the demo file before answering.";
const steerPrompt = "DECISIONS_NATIVE_STEER: explain that same file briefly.";
const demoPath = "review/demo.txt";

export function decisionSmokeModel() {
  const requests = [], boundary = Promise.withResolvers();
  const classify = (selected, count) => ({ delta: { content: JSON.stringify({ answers: { q0: { selected, probabilities: Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), String(i) === selected ? 1 : 0])) } } }) }, finish: "stop" });
  return {
    requests, release: boundary.resolve,
    async reply(body) {
      if (!body.includes(initialPrompt)) return;
      if (body.includes("Estimate task difficulty.")) { requests.push("difficulty"); return classify("2", 3); }
      if (body.includes("Choose steer only when this message updates the running task.")) { requests.push("auto"); return classify("1", 2); }
      if (body.includes(steerPrompt)) {
        requests.push("steered primary");
        return { delta: { content: "The native Auto steer reached the model." }, finish: "stop" };
      }
      requests.push("initial primary");
      await boundary.promise;
      return { delta: { tool_calls: [{ index: 0, id: "decisions_read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: demoPath }) } }] }, finish: "tool_calls" };
    },
  };
}

/** Run every independent restore, preserving the fixture error and each cleanup diagnostic. */
export async function withRestores(run, restores) {
  const errors = [];
  try { await run(); } catch (error) { errors.push(error); }
  for (const restore of restores) {
    try { await restore(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(error => String(error)).join("\n"));
}

/** Uses the isolated packaged Core for both seeded history controls and actual chat decisions. */
export async function verifyDecisions({ workbench, workspace, check, waitFor, runCommand, connectWebview, dataDir, modelCalls, model }) {
  const before = modelCalls();
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace)));
  check(Boolean(run), "packaged decisions have an isolated owning Core"); if (!run) return;
  const attached = await requestAttachCredentials({ dataDir, run });
  const client = createClient({ baseUrl: `http://127.0.0.1:${attached.run.port}`, token: attached.token });
  const call = async (route, request = {}) => { const result = await client.call(route, request); if (!result.ok) throw new Error(result.error.message); return result.value; };
  const store = openDecisionStore(join(dataDir, "telemetry.db"), { workspaceHash: run.workspaceHash });
  const settings = store.settings();
  const fixture = await decisionFixture({ workspaceHash: run.workspaceHash, sessionId: "packaged-decision-fixture", turnId: "packaged-turn", messageId: "packaged-turn:1" });
  const { feedback, ...row } = fixture;
  store.append(row);
  await runCommand(workbench, "Mermaide: Open Decisions");
  const panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Decisions"), 30000);
  check(Boolean(panel), "the packaged Decisions command opens its panel");
  if (!panel) { store.close(); return; }
  await withRestores(async () => {
    check(Boolean(await waitFor(() => panel.evaluate('Boolean(document.querySelector(".decision-details"))'), 15000)), "the packaged Decisions history loads a pre-recorded prediction");
    const form = 'document.querySelector(\'fieldset[aria-label="task_role settings"]\')';
    await panel.evaluate(`(() => { const select=${form}.querySelector("select");select.value="shadow";select.dispatchEvent(new Event("change",{bubbles:true}));${form}.querySelector("button").click(); })()`);
    check(Boolean(await waitFor(async () => store.settings().find(point => point.point === "task_role")?.mode === "shadow", 10000)), "the packaged point controls save through the owning Core");
    await panel.evaluate('document.querySelector(".decision-details summary").click()');
    await panel.evaluate('(() => { const field=document.querySelector(".decision-question");[...field.querySelectorAll("button")].find(button=>button.textContent.trim()==="Wrong").click(); })()');
    check(Boolean(await waitFor(async () => store.get(row.id)?.feedback.some(item => item.questionId === "role" && item.verdict === false && item.correctLabel === null), 10000)), "the packaged feedback keeps a wrong vote without inventing a class");
    check(modelCalls() === before, "packaged Decisions settings and feedback make zero provider requests");
  }, [() => {
    const setting = store.settings().find(point => point.point === "task_role"), original = settings.find(point => point.point === "task_role");
    if (setting && original && setting.mode !== original.mode) store.configure({ point: setting.point, mode: original.mode, timeoutMs: original.timeoutMs, expectedRevision: setting.revision });
  }, () => panel.close(), () => store.close()]);

  const [roles, routing] = await Promise.all([call("getRoles"), call("getRouting")]);
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  if (!chat) throw new Error("Packaged Decisions chat sidebar is unavailable.");
  const selected = () => chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
  const prior = await selected();
  const setPoint = (point, mode, timeoutMs, expectedRevision) => call("putDecisionSettings", { body: { point, mode, timeoutMs, expectedRevision } });
  const points = settings.filter(setting => ["task_difficulty", "steer_or_queue"].includes(setting.point));
  const selectTab = id => chat.evaluate(`document.getElementById(${JSON.stringify(id)})?.click()`);
  const send = prompt => chat.evaluate(`(() => { const box = document.querySelector("textarea.composer-input"); box.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(box,${JSON.stringify(prompt)}); box.dispatchEvent(new Event("input",{bubbles:true})); box.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true})); })()`);
  let session;
  await withRestores(async () => {
    await call("putRoles", { body: { roles: { ...roles.roles, default: ["fake/model-1"], cheap: ["fake/model-1"] } } });
    const currentRouting = await call("getRouting");
    await call("putRouting", { body: { revision: currentRouting.revision, settings: { ...routing.user, auto: true, reviewSampleRate: 0 } } });
    for (const point of points) await setPoint(point.point, "on", 10000, point.revision);
    session = await call("createSession", { body: { title: "Packaged Decisions probe", mode: "autopilot" } });
    const tab = `session-tab-${session.id}`;
    if (!await waitFor(() => chat.evaluate(`Boolean(document.getElementById(${JSON.stringify(tab)}))`), 15000)) throw new Error("Packaged Decisions session tab did not appear.");
    await selectTab(tab);
    if (!await waitFor(async () => await selected() === tab, 10000)) throw new Error("Packaged Decisions session could not be selected.");
    if (!await waitFor(() => chat.evaluate('Boolean(document.querySelector("textarea.composer-input:not([disabled])"))'), 15000)) throw new Error("Packaged Decisions composer did not become ready.");
    const request = { params: { id: session.id } };
    await send(initialPrompt);
    const turn = await waitFor(async () => {
      const turns = await call("listTurns", request);
      return model.requests.includes("initial primary") && turns.turns.find(item => item.state === "calling_model");
    }, 30000);
    if (!turn) throw new Error(`Packaged Decisions primary did not reach the held boundary (${model.requests.join(", ")}).`);
    const autoButton = '[...document.querySelectorAll(".mode-toggle button")].find(button => button.textContent.trim() === "Auto")';
    if (!await waitFor(() => chat.evaluate(`Boolean(${autoButton})`), 15000)) throw new Error("Packaged Auto control did not appear.");
    await chat.evaluate(`${autoButton}.click()`);
    check(Boolean(await waitFor(() => chat.evaluate(`${autoButton}?.getAttribute("aria-pressed") === "true"`), 10000)), "packaged chat selects Auto while the real turn is running");
    await send(steerPrompt);
    const records = async () => (await call("getDecisions", { query: { sessionId: session.id } })).records;
    const auto = await waitFor(async () => (await records()).find(row => row.point === "steer_or_queue" && row.acted), 15000);
    check(auto?.turnId === turn.id && auto.messageId === null && auto.effective.mode === "steer", "packaged Auto applies advice to the owning turn before the message has a stored ordinal");
    check(Boolean(await waitFor(() => chat.evaluate(`document.querySelector(".steer.pending")?.textContent.includes(${JSON.stringify(steerPrompt)})`), 10000)), "packaged chat shows the pending steer before the tool boundary");
    model.release();
    const completed = await waitFor(async () => {
      const live = await call("getTurn", { params: { id: turn.id } });
      if (live.sessionId === session.id && live.state === "awaiting_user") {
        const read = live.pendingApprovals.find(approval => approval.toolName === "read" && approval.args?.path === demoPath);
        if (read) await call("answerApproval", { params: { id: read.id }, body: { decision: "allow" } });
      }
      return live.state === "completed" && live;
    }, 30000);
    check(completed?.routing?.some(row => row.taskClass === "default:vibe:L" && row.model === "fake/model-1"), "packaged difficulty advice changes the admitted routing estimate");
    check(completed?.steers.some(steer => steer.text === steerPrompt && steer.status === "injected"), "packaged Core injects the Auto steer at the real tool boundary");
    const history = await call("listMessages", request);
    const prompt = history.messages.find(message => message.turnId === turn.id && message.role === "user");
    const difficulty = (await records()).find(row => row.point === "task_difficulty" && row.acted);
    check(Boolean(prompt && difficulty?.messageId === `${turn.id}:${prompt.ordinal}` && difficulty.sessionId === session.id), "packaged difficulty records the exact stored session, turn and prompt ordinal");
    const strip = await waitFor(() => chat.evaluate(`(() => { const feed = document.querySelector(".message-feed"); const messages = [...(feed?.querySelectorAll(".message") ?? [])]; const prompt = messages.find(node => node.textContent.includes(${JSON.stringify(initialPrompt)})); return Boolean(prompt?.querySelector(".decision-details")?.textContent.includes("task_difficulty") && feed.textContent.includes("The native Auto steer reached the model.")); })()`), 15000);
    check(Boolean(strip) && await selected() === tab, "packaged chat hydrates the real Decisions strip on its prompt and renders the steered reply in the same session");
    check((await call("listTurns", request)).turns.length === 1, "packaged Auto steers through the host without creating a second turn");
    check(JSON.stringify(model.requests) === JSON.stringify(["difficulty", "initial primary", "auto", "steered primary"]) && modelCalls() === before + 4, "packaged Decisions uses two primary calls and two auxiliary classifications");
  }, [
    () => model.release(),
    async () => {
      if (!session) return;
      const request = { params: { id: session.id } };
      const active = async () => (await call("listTurns", request)).turns.filter(turn => !["completed", "failed", "interrupted"].includes(turn.state));
      const unfinished = await active();
      await withRestores(async () => {}, unfinished.map(turn => () => call("abortTurn", { params: { id: turn.id } })));
      if (unfinished.length) check(Boolean(await waitFor(async () => (await active()).length === 0, 10000)), "packaged Decisions drains its fixture turns before restoring settings");
    },
    ...points.map(point => async () => {
      const { settings } = await call("getDecisionSettings");
      const live = settings.find(item => item.point === point.point);
      if (live.revision !== point.revision) await setPoint(point.point, point.mode, point.timeoutMs, live.revision);
    }),
    async () => {
      const current = await call("getRouting");
      await call("putRouting", { body: { revision: current.revision, settings: routing.user } });
    },
    () => call("putRoles", { body: { roles: roles.roles } }),
    async () => {
      if (!prior) return;
      await selectTab(prior);
      check(Boolean(await waitFor(async () => await selected() === prior, 10000)), "packaged Decisions restores the previously selected session");
    },
    () => chat.close(),
  ]);
}
