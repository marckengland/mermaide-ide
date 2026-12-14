import { expect, it } from "vitest";
import { FocusLayout } from "../src/webviews/focus-layout.ts";

it("serializes toggles, preserves the editor and restores on close", async () => {
  const calls: string[] = [];
  const layout = new FocusLayout({ reveal: async () => { calls.push("reveal"); }, layout: async active => { calls.push(String(active)); }, changed: active => { calls.push(`state:${active}`); } });
  await Promise.all([layout.toggle(), layout.toggle()]);
  expect(layout.active).toBe(false);
  expect(calls).toEqual(["reveal", "true", "state:true", "false", "state:false"]);
  await layout.toggle(); await layout.close(); await layout.close();
  expect(layout.active).toBe(false);
  expect(calls.slice(-4)).toEqual(["true", "state:true", "false", "state:false"]);
});

it("restores a partially changed native layout on failure and permits retry", async () => {
  const calls: boolean[] = []; let fails = true;
  const layout = new FocusLayout({ reveal: async () => {}, layout: async active => { calls.push(active); if (active && fails) throw new Error("native failure"); }, changed: () => {} });
  await expect(layout.toggle()).rejects.toThrow("native failure");
  expect(calls).toEqual([true, false]); expect(layout.active).toBe(false);
  fails = false; await layout.toggle(); expect(layout.active).toBe(true); await layout.close();
  expect(calls).toEqual([true, false, true, false]);
});

it("waits for classic editor restoration before re-entering Focus", async () => {
  const calls: string[] = []; let restored!: () => void;
  const restoration = new Promise<void>(resolve => { restored = resolve; });
  const layout = new FocusLayout({ reveal: async () => { calls.push("reveal"); }, layout: async active => { calls.push(String(active)); }, changed: async active => { if (!active) await restoration; } });
  await layout.toggle(); const exit = layout.toggle(), enter = layout.toggle();
  await new Promise(resolve => setImmediate(resolve));
  expect(calls).toEqual(["reveal", "true", "false"]);
  restored(); await Promise.all([exit, enter]);
  expect(calls).toEqual(["reveal", "true", "false", "reveal", "true"]);
});
