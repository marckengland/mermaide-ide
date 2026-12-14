import { afterAll, beforeAll, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright";
import { fileURLToPath } from "node:url";

let browser: Browser, script: string;
beforeAll(async () => {
  const built = await build({ stdin: { contents: `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {useSessionDecisions} from './chat.ts';
    const state=window.hydrationTest={pending:[],listeners:[],resets:[]};
    const host={call(route,request){return new Promise(resolve=>state.pending.push({route,request,resolve}))},subscribe(events,listener){state.listeners.push(listener);return()=>{}},onReset(listener){state.resets.push(listener);return()=>{state.resets=state.resets.filter(active=>active!==listener)}}};
    function App(){const [session,setSession]=useState('session-a');state.select=setSession;const result=useSessionDecisions(host,session,true,0);return <pre>{JSON.stringify(result)}</pre>};createRoot(document.getElementById('root')).render(<App/>);`, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/decisions", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", jsx: "automatic", write: false });
  script = built.outputFiles[0]!.text; browser = await chromium.launch();
});
afterAll(async () => { await browser?.close(); });

it("drops a previous session's response and invalidates pages on reset", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script });
    await expect.poll(() => page.evaluate(() => (window as any).hydrationTest.pending.length)).toBe(1);
    await page.evaluate(() => (window as any).hydrationTest.select("session-b"));
    await expect.poll(() => page.evaluate(() => (window as any).hydrationTest.pending.length)).toBe(2);
    await page.evaluate(() => (window as any).hydrationTest.pending[0].resolve({ ok: true, value: { records: [], nextCursor: "old-cursor" } }));
    expect(await page.evaluate(() => (window as any).hydrationTest.pending.length)).toBe(2);
    await page.evaluate(() => (window as any).hydrationTest.pending[1].resolve({ ok: true, value: { records: [], nextCursor: "next-b" } }));
    await expect.poll(() => page.evaluate(() => (window as any).hydrationTest.pending.length)).toBe(3);
    expect(await page.evaluate(() => (window as any).hydrationTest.pending[2].request.query)).toEqual({ sessionId: "session-b", limit: 100, cursor: "next-b" });
    await page.evaluate(() => (window as any).hydrationTest.resets[0]());
    await expect.poll(() => page.evaluate(() => (window as any).hydrationTest.pending.length)).toBe(4);
    await page.evaluate(() => (window as any).hydrationTest.pending[2].resolve({ ok: false, error: { message: "Old failure" } }));
    await page.evaluate(() => (window as any).hydrationTest.pending[3].resolve({ ok: true, value: { records: [], nextCursor: null } }));
    await expect.poll(() => page.locator("pre").textContent()).toContain('"loading":false');
    expect(await page.locator("pre").textContent()).not.toContain("Old failure");
  } finally { await page.close(); }
});
