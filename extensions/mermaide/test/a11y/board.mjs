import { expect } from "@playwright/test";

export async function verifyBoard({ browser, themes, check, axe, openBoard }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1100 } });
    try {
      const snapshot = { epoch: "9b3b1a82-e365-4f08-85c7-3b1b3b521766", revision: 1, problem: null,
        candidates: [{ root: ".mermaide/specs", spec: "demo", tasks: [{ id: "2.1", title: "Independent change" }] }],
        cards: ["queued", "working", "waiting", "review", "done"].map((column, index) => ({ id: "bd_" + String(index + 1).repeat(32), source: [{ kind: "mermaide", name: "Mermaide" }, { kind: "mermaide", name: "Mermaide" }, { kind: "external", name: "External fixture" }, { kind: "crew", name: "Kiro Crew" }, { kind: "terminal", name: "Terminal agent" }][index], column, spec: "demo", root: ".mermaide/specs", task: String(index + 1), worktreeId: null, branch: column === "queued" ? null : "mermaide/demo/" + (index + 1), model: "fake/model", cost: { usd: index ? 0.012 : null, complete: false }, elapsedMs: 65000, activity: { kind: column === "working" ? "tool" : "idle", operation: column === "working" ? "shell" : null, silentMs: 65000, stalled: false, episode: 0 }, reason: column === "waiting" ? "Waiting for permission in the worker window." : null, executionKey: null, canOpen: false, canStop: false, canReview: false, canMerge: false })),
      };
      const host = await openBoard(context, theme, () => ({ ok: true, value: snapshot })), { page } = host;
      await page.getByText("Running shell", { exact: true }).waitFor();
      // The healthy-status refresh can temporarily disable the queue button and drop focus.
      await expect.poll(() => host.sent.filter(message => message.type === "core.call" && message.route === "getBoard").length).toBeGreaterThanOrEqual(2);
      await page.getByText("Loading task board…", { exact: true }).waitFor({ state: "hidden" });
      check(await page.getByRole("heading", { level: 2 }).count() === 5, `board (${theme}) shows five named task columns`);
      check(await page.getByText("Unknown; usage unavailable", { exact: true }).count() === 1 && await page.getByText("At least $0.0120 · incomplete", { exact: true }).count() === 4, `board (${theme}) distinguishes missing usage from known incomplete subtotals`);
      check(await page.getByText("Kiro Crew", { exact: true }).count() === 1 && await page.getByText("Terminal agent", { exact: true }).count() === 1, `board (${theme}) preserves trusted source labels`);
      await page.getByLabel("2.1 Independent change").check();
      await page.getByLabel("These tasks are independent and their prerequisites are merged").check();
      const queue = page.getByRole("button", { name: "Queue selected tasks" });
      await expect(queue).toBeEnabled(); await queue.focus(); await expect(queue).toBeFocused(); await page.keyboard.press("Enter");
      await page.waitForFunction(() => !document.querySelector('.board-queue input[type="checkbox"]')?.checked);
      check(host.sent.some(message => message.type === "core.call" && message.route === "queueBoardTasks" && message.request.body.independent === true && message.request.body.tasks[0] === "2.1"), `board (${theme}) queues only the keyboard-confirmed independent selection`);
      let violations = await axe(page); check(violations.length === 0, `board (${theme}) desktop has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      await page.setViewportSize({ width: 360, height: 900 });
      check(await page.evaluate(() => document.documentElement.scrollWidth <= 360), `board (${theme}) fits a 360px viewport without page overflow`);
      violations = await axe(page); check(violations.length === 0, `board (${theme}) narrow layout has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(host.problems.length === 0, `board (${theme}) runs under production CSP without errors`);
      snapshot.crew={enabled:true,baseURL:"http://localhost:5476",mode:"api",reason:"ready",version:"0.13.0",connection:"00000000-0000-4000-8000-000000000001",revision:1};snapshot.revision++;
      await host.post({type:"core.event",event:{seq:1,schemaVersion:1,at:new Date().toISOString(),type:"mermaide.board",data:{}}});
      const dispatch=page.getByRole("button",{name:"Dispatch to Crew",exact:true});await expect(dispatch).toBeEnabled();await dispatch.focus();await expect(dispatch).toBeFocused();await page.keyboard.press("Enter");
      await expect.poll(()=>host.sent.filter(message=>message.type==="crew.action").length).toBe(1);
      check(host.sent.some(message=>message.type==="crew.action"&&JSON.stringify(message.request)===JSON.stringify({action:"dispatch"})),`crew (${theme}) uses only a fixed native action from the keyboard`);
      await page.setViewportSize({width:1400,height:1100});violations=await axe(page);check(violations.length===0,`crew (${theme}) desktop controls have no axe violations${violations.length?": "+violations.join("; "):""}`);
      await page.setViewportSize({width:360,height:900});violations=await axe(page);check(violations.length===0&&await page.evaluate(()=>document.documentElement.scrollWidth<=360),`crew (${theme}) narrow controls are accessible without page overflow`);

    } finally { await context.close(); }
  }
}
