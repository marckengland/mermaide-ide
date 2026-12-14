// The recursion guard (R5.6; design: "Recursion guard"), as a property over the real HookEngine:
// for any set of hooks where every hook's output leads to more events (hooks that re-trigger
// themselves and each other), following every chain to its end terminates, no event is deeper
// than 3, and no hook fires on an event whose chain already includes it.
import { canFire, causedBy, MAX_HOOK_DEPTH, mergeCauses, NO_HOOK_CAUSE, type HookCause } from "@mermaide/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HookEngine, type HookEvent, type HookTrigger } from "../src/index.ts";
import { hookItem } from "./support.ts";

const TRIGGERS = ["PostToolUse", "PostFileSave", "Stop", "UserPromptSubmit"] as const satisfies readonly HookTrigger[];
type Trigger = (typeof TRIGGERS)[number];

/** A hook: the trigger it listens on, and the triggers of the events its output leads to (never none). */
const hookSpec = fc.record({ trigger: fc.constantFrom(...TRIGGERS), leadsTo: fc.array(fc.constantFrom(...TRIGGERS), { minLength: 1, maxLength: 3 }) });

function event(trigger: Trigger, cause: HookCause): HookEvent {
  return { trigger, sessionId: "ses_prop", cause, ...(trigger === "PostToolUse" ? { toolName: "write" } : {}), ...(trigger === "PostFileSave" ? { filePath: "src/a.ts" } : {}) };
}

describe("the recursion guard", () => {
  it("a hook never fires on an event whose cause includes it, and nothing fires at depth 3", () => {
    expect(canFire(NO_HOOK_CAUSE, "a")).toBe(true);
    expect(canFire({ hooks: ["a"], depth: 1 }, "a")).toBe(false);
    expect(canFire({ hooks: ["a", "b"], depth: MAX_HOOK_DEPTH }, "c")).toBe(false);
    expect(causedBy({ hooks: ["b"], depth: 1 }, ["a"])).toEqual({ hooks: ["a", "b"], depth: 2 });
    expect(causedBy({ hooks: ["b"], depth: 1 }, [])).toEqual({ hooks: ["b"], depth: 1 });
    expect(mergeCauses([{ hooks: ["a"], depth: 1 }, { hooks: ["c"], depth: 2 }])).toEqual({ hooks: ["a", "c"], depth: 2 });
  });

  it("property: no chain of hook-caused events goes past depth 3, and no hook re-triggers itself", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(hookSpec, { minLength: 1, maxLength: 6 }), fc.constantFrom(...TRIGGERS), async (specs, root) => {
        const item = hookItem(
          "loop",
          specs.map((spec, index) => ({ name: `h${index}`, trigger: spec.trigger, action: { type: "agent", prompt: `hook ${index}` } })),
        );
        const leadsTo = new Map(specs.map((spec, index) => [`hook:loop/h${index}`, spec.leadsTo]));
        const engine = new HookEngine({ items: () => [item], workspace: "/ws", run: () => Promise.reject(new Error("agent hooks only")), redact: (text) => text });
        // Each queued event with the hooks that fired along its chain, in order.
        const queue: { readonly event: HookEvent; readonly chain: readonly string[] }[] = [{ event: event(root, NO_HOOK_CAUSE), chain: [] }];
        let processed = 0;
        while (queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          processed += 1;
          // Without the guard every hook here re-triggers forever; with it the whole tree is small.
          expect(processed).toBeLessThan(50_000);
          expect(next.event.cause.depth).toBeLessThanOrEqual(MAX_HOOK_DEPTH);
          const outcome = await engine.fire(next.event);
          for (const id of outcome.fired) expect(next.event.cause.hooks).not.toContain(id);
          if (next.event.cause.depth >= MAX_HOOK_DEPTH) expect(outcome.fired).toEqual([]);
          const chain = [...next.chain, ...outcome.fired];
          // No hook appears twice in one chain.
          expect(new Set(chain).size).toBe(chain.length);
          for (const id of outcome.fired) for (const trigger of leadsTo.get(id) ?? []) queue.push({ event: event(trigger, outcome.cause), chain });
        }
      }),
      { numRuns: 300 },
    );
  });
});
