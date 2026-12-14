import { expect, it } from "vitest";
import type { EventEnvelope } from "@mermaide/protocol";
import { BoardNotifications, boardMessage } from "../src/board/controller.ts";

const epoch = "b23de80b-0bb6-43ea-8d9a-10f4310aba40", id = "bd_" + "a".repeat(32);
const card = { id, source: { kind: "mermaide", name: "Mermaide" }, column: "working", spec: "demo", root: ".kiro/specs", task: "1.1", worktreeId: "wt_" + "a".repeat(32), branch: "mermaide/demo/1.1", model: null, cost: { usd: null, complete: false }, elapsedMs: 0, activity: { kind: "working", operation: null, silentMs: 60_000, stalled: true, episode: 1 }, reason: null, executionKey: null, canOpen: true, canStop: false, canReview: true, canMerge: false };
const snapshot = { epoch, revision: 1, cards: [card], candidates: [], problem: null };
it("resolves only a fresh board-owned ID into a fixed native action", async () => {
  const calls: unknown[] = [], replies: unknown[] = [];
  const handler = boardMessage(async () => ({ ok: true, value: snapshot }), async (command, id) => { calls.push([command, id]); });
  const port = { postMessage: async (message: unknown) => { replies.push(message); return true; } };
  expect(handler(port, { type: "board.action", id: "r1", request: { id, action: "open" } })).toBe(true);
  await expect.poll(() => calls.length).toBe(1);
  expect(calls).toEqual([["mermaide.worktrees.open", card.worktreeId]]);
  handler(port, { type: "board.action", id: "r2", request: { id, action: "merge", path: "/foreign" } });
  handler(port, { type: "board.action", id: "r3", request: { id: "bd_" + "b".repeat(32), action: "open" } });
  await expect.poll(() => replies.length).toBe(3);
  expect(calls).toHaveLength(1);
});

it("notifies once per current live stall, honors focus and opt-out, and opens the board", async () => {
  let now = 1000, focused = false, enabled = true, notices = 0, opens = 0;
  const noticesController = new BoardNotifications({ now: () => now, enabled: () => enabled, focused: () => focused, snapshot: async () => snapshot, show: async () => { notices++; return true; }, open: async () => { opens++; } });
  const event = (episode: number, at = now): EventEnvelope => ({ seq: episode, schemaVersion: 1, at: new Date(at).toISOString(), type: "mermaide.board.stalled", data: { epoch, id, episode } });
  await noticesController.handle(event(1, 999)); expect(notices).toBe(0);
  now = 1100; await noticesController.handle(event(1)); await noticesController.handle(event(1));
  expect(notices).toBe(1); expect(opens).toBe(1);
  card.activity.episode = 2; focused = true; await noticesController.handle(event(2)); expect(notices).toBe(1);
  focused = false; await noticesController.handle(event(2)); expect(notices).toBe(1);
  card.activity.episode = 3; enabled = false; await noticesController.handle(event(3)); expect(notices).toBe(1);
  enabled = true; card.activity.episode = 4; await noticesController.handle(event(4)); expect(notices).toBe(2);
  noticesController.reset(); await noticesController.handle(event(4, 999)); expect(notices).toBe(2);
});
it("routes owned Crew cards only to native Crew navigation and rejects webview dispatch contents",async()=>{const id="cr_"+"c".repeat(32),calls:unknown[]=[],replies:unknown[]=[];const crewCard={...card,id,source:{kind:"crew",name:"Kiro Crew"},worktreeId:null,canOpen:true,canReview:false};const handler=boardMessage(async()=>({ok:true,value:{...snapshot,cards:[crewCard]}}),async(command,arg)=>{calls.push([command,arg]);});const port={postMessage:(reply:unknown)=>replies.push(reply)};handler(port,{type:"board.action",id:"crew-open",request:{id,action:"open"}});await expect.poll(()=>calls.length).toBe(1);expect(calls).toEqual([["mermaide.crew.openCard",id]]);handler(port,{type:"crew.action",id:"crew-dispatch",request:{action:"dispatch",prompt:"forged prompt"}});await expect.poll(()=>replies.length).toBe(2);expect(calls).toHaveLength(1);handler(port,{type:"crew.action",id:"crew-setup",request:{action:"setup"}});await expect.poll(()=>calls.length).toBe(2);expect(calls[1]).toEqual(["mermaide.crew.setup",""]);});
