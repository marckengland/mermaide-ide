import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { PromptContext, SessionId, type PromptContext as Context } from "@mermaide/protocol";
import { ContextGauge } from "../../webview/chat/ContextGauge.tsx";

const first = SessionId.parse("ses_0000000000000000000000000a");
const second = SessionId.parse("ses_0000000000000000000000000b");
const context: Context = {
  sessionId: first, turnId: null, step: 1, estimate: "approx", at: "2026-11-02T00:00:00.000Z", problems: [],
  sections: [
    { id: "steer", slot: "steering-always", label: "Project instructions", source: "excluded-source-name", stable: true, tokens: 1000 },
    { id: "agent-md", slot: "agents-md", label: "AGENTS.md", source: "AGENTS.md", stable: true, tokens: 200 },
    { id: "memory", slot: "memory", label: "Memory", source: null, stable: true, tokens: 300 },
    { id: "skills", slot: "skill-index", label: "Skills", source: null, stable: true, tokens: 400 },
  ],
  totals: { stable: 1900, turn: 0, total: 1900 },
  budget: { model: "anthropic/claude-sonnet-4-5", inputTokens: 20000, window: 100000, expectedOutputTokens: 10000, thresholdTokens: 85000, providerInputTokens: 19500 },
};

describe("chat context gauge", () => {
  it("shows whole-request usage independently of system prompt overhead and labels estimates", () => {
    const html = renderToStaticMarkup(<ContextGauge entry={{ kind: "ready", context }} />);
    expect(html).toContain("20%");
    expect(html).toContain("20,000");
    expect(html).toContain("100,000");
    expect(html).toContain("approx.");
    expect(html).toContain("19,500");
    for (const value of ["Steering", "AGENTS.md", "Memory", "Skill descriptions", "1,000", "200", "300", "400", "1,900", "10,000", "85,000"]) expect(html).toContain(value);
    expect(html).toContain("Project instructions");
    expect(html).toContain("Prompt sections (approx. tokens)");
    expect(html).not.toContain("excluded-source-name");
    expect(html).not.toContain("style=");
  });

  it("does not invent a percentage when the model window or request estimate is unavailable", () => {
    const unknown = renderToStaticMarkup(<ContextGauge entry={{ kind: "ready", context: { ...context, budget: { ...context.budget!, window: null, thresholdTokens: null } } }} />);
    expect(unknown).toContain("20,000");
    expect(unknown).toContain("window unavailable");
    expect(unknown).not.toContain("20%");
    expect(unknown).not.toContain("<meter");
    const { budget: _budget, ...legacy } = context;
    const preview = renderToStaticMarkup(<ContextGauge entry={{ kind: "ready", context: { ...legacy, at: null } }} />);
    expect(preview).toContain("Context estimate pending");
    expect(preview).toContain("1,900");
    expect(preview).not.toContain("20%");
  });

  it("validates nonnegative counts and a positive or unknown window at the API boundary", () => {
    expect(PromptContext.safeParse(context).success).toBe(true);
    for (const budget of [{ ...context.budget!, inputTokens: -1 }, { ...context.budget!, window: 0 }, { ...context.budget!, expectedOutputTokens: -1 }, { ...context.budget!, thresholdTokens: -1 }]) expect(PromptContext.safeParse({ ...context, budget }).success).toBe(false);
  });
});

interface ContextHarness {
  calls: { route: string; request: { params: { id: string } } }[];
  reply(index: number, value: unknown): void;
  fail(index: number): void;
  event(type: string, sessionId: string, extra?: Record<string, unknown>): void;
}
declare global { interface Window { contextGaugeTest: ContextHarness } }

describe("chat context request lifecycle", () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  beforeAll(async () => {
    const bundled = await build({ stdin: { contents: `import React from "react";import {createRoot} from "react-dom/client";import {ContextGauge} from "./ContextGauge.tsx";import {useSessionContext} from "./context.ts";
      const calls=[],pending=[],listeners=[];const host={call(route,request,schema){calls.push({route,request});return new Promise(resolve=>pending.push(result=>resolve(result.ok?{ok:true,value:schema.parse(result.value)}:result)));},subscribe(types,listener){const item={types,listener};listeners.push(item);return ()=>listeners.splice(listeners.indexOf(item),1);}};
      window.contextGaugeTest={calls,reply(index,value){pending[index]({ok:true,value});},fail(index){pending[index]({ok:false,error:{status:503,code:"unavailable",message:"Context API unavailable"}});},event(type,sessionId,extra={}){for(const {types,listener} of listeners)if(types.includes(type))listener({type,data:{...extra,sessionId}});}};
      function Harness(){const [session,setSession]=React.useState(${JSON.stringify(first)});const [reloads,reload]=React.useState(0);const [healthy,setHealthy]=React.useState(true);const entry=useSessionContext(host,session,healthy,reloads,null);return <><button onClick={()=>setSession(${JSON.stringify(second)})}>Other session</button><button onClick={()=>reload(n=>n+1)}>Reset</button><button onClick={()=>setHealthy(false)}>Disconnect</button><ContextGauge entry={entry}/></>;}createRoot(document.getElementById("root")).render(<Harness/>);`, resolveDir: fileURLToPath(new URL("../../webview/chat", import.meta.url)), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic" });
    script = bundled.outputFiles[0]!.text;
    browser = await chromium.launch();
  });
  beforeEach(async () => { await page?.close(); page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
  afterAll(async () => { await browser?.close(); });
  const count = () => page.evaluate(() => window.contextGaugeTest.calls.length);
  const reply = (index: number, value: unknown) => page.evaluate(({ index, value }) => window.contextGaugeTest.reply(index, value), { index, value });

  it("ignores delayed prior-session responses and requests the new session identity", async () => {
    await expect.poll(count).toBe(1);
    await page.getByRole("button", { name: "Other session" }).click();
    await expect.poll(count).toBe(2);
    expect(await page.evaluate(() => window.contextGaugeTest.calls[1])).toEqual({ route: "getPromptContext", request: { params: { id: second } } });
    await reply(1, { ...context, sessionId: second, budget: { ...context.budget!, inputTokens: 50000 } });
    await page.getByText(/Context.*50%/).waitFor();
    await reply(0, context);
    expect(await page.locator("body").textContent()).toContain("50%");
    expect(await page.locator("body").textContent()).not.toContain("20%");
  });

  it("refreshes on matching context events and reports when output reserve reaches compaction threshold", async () => {
    await expect.poll(count).toBe(1); await reply(0, context);
    await page.getByText(/Context.*20%/).waitFor();
    await page.evaluate((sessionId) => window.contextGaugeTest.event("session.context", sessionId), second);
    expect(await count()).toBe(1);
    await page.evaluate((sessionId) => window.contextGaugeTest.event("session.context", sessionId), first);
    await expect.poll(count).toBe(2);
    await reply(1, { ...context, budget: { ...context.budget!, inputTokens: 80000 } });
    await page.getByText(/Context.*80%/).waitFor();
    await page.locator("summary").click();
    await page.getByText("Compaction threshold reached", { exact: true }).waitFor();
    await page.evaluate((sessionId) => window.contextGaugeTest.event("model.usage", sessionId, { model: "anthropic/claude-sonnet-4-5", inputTokens: 81000 }), first);
    await expect.poll(count).toBe(3);
  });

  it("closes expanded context details on Escape or focus leaving the disclosure", async () => {
    await expect.poll(count).toBe(1); await reply(0, context);
    const summary = page.locator("summary");
    await summary.click();
    await page.keyboard.press("Escape");
    expect(await page.locator("details").evaluate((node) => node instanceof HTMLDetailsElement && node.open)).toBe(false);
    await summary.click();
    await page.getByRole("button", { name: "Reset", exact: true }).focus();
    expect(await page.locator("details").evaluate((node) => node instanceof HTMLDetailsElement && node.open)).toBe(false);
  });

  it("clears prior usage on reset, failure, or disconnect instead of showing a stale low gauge", async () => {
    await expect.poll(count).toBe(1); await reply(0, context);
    await page.getByText(/Context.*20%/).waitFor();
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect.poll(count).toBe(2);
    expect(await page.locator("body").textContent()).not.toContain("20%");
    await page.evaluate(() => window.contextGaugeTest.fail(1));
    await page.getByText("Context unavailable", { exact: true }).waitFor();
    expect(await page.locator("body").textContent()).not.toContain("20,000");
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect.poll(count).toBe(3); await reply(2, context);
    await page.getByText(/Context.*20%/).waitFor();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    expect(await page.locator("body").textContent()).not.toContain("20%");
  });
});
