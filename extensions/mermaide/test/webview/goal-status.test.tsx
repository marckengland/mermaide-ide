import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { SessionId, type SessionGoal } from "@mermaide/protocol";
import { GoalStatus } from "../../webview/chat/GoalStatus.tsx";

const first = SessionId.parse("ses_00000000000000000000000001"), second = SessionId.parse("ses_00000000000000000000000002");
const goal: SessionGoal = { sessionId: first, turnId: null, objective: "Finish the requested task.", status: "running", turns: 1, reason: "Working toward the goal.", };
it("distinguishes active, waiting, verified and unavailable goals without claiming completion", () => {
  const running = renderToStaticMarkup(<GoalStatus entry={{ kind: "ready", goal }} onStop={async () => null} />);
  expect(running).toContain("Stop goal"); expect(running).toContain("Finish the requested task."); expect(running).toContain("1 / 30");
  const met = renderToStaticMarkup(<GoalStatus entry={{ kind: "ready", goal: { ...goal, status: "met", reason: "Verification passed." } }} onStop={async () => null} />);
  expect(met).toContain("Goal met"); expect(met).not.toContain("Stop goal");
  expect(renderToStaticMarkup(<GoalStatus entry={{ kind: "unavailable" }} onStop={async () => null} />)).not.toContain("Goal met");
  expect(renderToStaticMarkup(<GoalStatus entry={{ kind: "none" }} onStop={async () => null} />)).toBe("");
});

declare global { interface Window { goalStatusTest: { calls: { route: string; request: unknown }[]; reply(index: number, goal: unknown): void; event(goal: unknown): void; stops: number } } }
let browser: Browser, page: Page, script: string;
beforeAll(async () => {
  const result = await build({ stdin: { contents: `import React from "react";import {createRoot} from "react-dom/client";import {useGoalStatus} from "./goal.ts";import {GoalStatus} from "./GoalStatus.tsx";
    const calls=[],pending=[],listeners=[];const host={call(route,request){calls.push({route,request});return new Promise(resolve=>pending.push(resolve));},subscribe(types,run){listeners.push(run);return ()=>listeners.splice(listeners.indexOf(run),1);}};
    window.goalStatusTest={calls,stops:0,reply(index,goal){pending[index]({ok:true,value:{goal:goal?.status==="none"?null:goal}});},event(goal){for(const run of listeners)run({type:"session.goal",data:goal});}};
    function Harness(){const [session,setSession]=React.useState(${JSON.stringify(first)});const [reset,setReset]=React.useState(0);const entry=useGoalStatus(host,session,true,reset);return <><button onClick={()=>setSession(${JSON.stringify(second)})}>Other session</button><button onClick={()=>setReset(n=>n+1)}>Reset</button><GoalStatus entry={entry} onStop={async()=>{window.goalStatusTest.stops++;return null;}}/></>;}createRoot(document.getElementById('root')).render(<Harness/>);`, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/chat", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", write: false, jsx: "automatic" });
  script = result.outputFiles[0]!.text; browser = await chromium.launch();
});
beforeEach(async () => { await page?.close(); page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
afterAll(async () => { await browser?.close(); });
it("keeps a live goal update ahead of a delayed status response and stops on click", async () => {
  await expect.poll(() => page.evaluate(() => window.goalStatusTest.calls.length)).toBe(1);
  await page.evaluate((value) => window.goalStatusTest.event(value), goal);
  await page.getByRole("button", { name: "Stop goal" }).waitFor();
  await page.evaluate(() => window.goalStatusTest.reply(0, { status: "none" }));
  await page.getByRole("button", { name: "Stop goal" }).click();
  expect(await page.evaluate(() => window.goalStatusTest.stops)).toBe(1);
});
it("ignores another session and clears runtime state on reset", async () => {
  await expect.poll(() => page.evaluate(() => window.goalStatusTest.calls.length)).toBe(1);
  await page.evaluate((value) => window.goalStatusTest.reply(0, value), goal);
  await page.getByRole("button", { name: "Stop goal" }).waitFor();
  await page.getByRole("button", { name: "Other session" }).click();
  await expect.poll(() => page.evaluate(() => window.goalStatusTest.calls.length)).toBe(2);
  await page.evaluate((value) => window.goalStatusTest.event(value), { ...goal, status: "met" });
  await page.evaluate(() => window.goalStatusTest.reply(1, { status: "none" }));
  expect(await page.getByRole("button", { name: "Stop goal" }).count()).toBe(0);
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.goalStatusTest.calls.length)).toBe(3);
  await page.evaluate(() => window.goalStatusTest.reply(2, { status: "none" }));
  expect(await page.getByText("Goal met", { exact: true }).count()).toBe(0);
});
