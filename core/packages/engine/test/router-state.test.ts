import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { SessionId, TurnId } from "@mermaide/protocol";
import { Router } from "../src/router.ts";

const sessionId = SessionId.parse("ses_0000000000000000000000000a");
const turnId = TurnId.parse("trn_0000000000000000000000000a");
const roles = { default: ["test/first", "test/second"], escalation: ["test/strong"] };
const input = { key: "task:one", sessionId, turnId, step: 1, roles };
const create = () => new Router({ available: async () => true });

describe("checkpoint-constrained router", () => {
  it("establishes pin authority even when the explicitly chosen model equals the inferred model", async () => {
    const router = create(); await router.select(input); router.emitted(input.key);
    const pinned = await router.select({ ...input, turnId: TurnId.parse("trn_0000000000000000000000000b"), pinnedModel: "test/first" });
    expect(pinned.reason).toBe("pinned");
    expect(router.state(input.key)?.pinned).toBe(true);
    expect(router.fallbackChain(input.key)).toEqual(["test/first"]);
    router.verification(input.key, { id: "fail1", passed: false }); router.verification(input.key, { id: "fail2", passed: false });
    router.checkpoint(input.key, { id: "accept", kind: "accepted" });
    expect((await router.select({ ...input, turnId: TurnId.parse("trn_0000000000000000000000000b"), step: 2, pinnedModel: "test/first" })).model).toBe("test/first");
  });

  it("refreshes an inferred model when reviewed workspace chains disappear at the next ordinary boundary", async () => {
    const router = create();
    await router.select({ ...input, roles: { default: ["test/workspace"] } }); router.emitted(input.key);
    expect((await router.select({ ...input, step: 2, roles: { default: ["test/user"] } })).model).toBe("test/workspace");
    expect((await router.select({ ...input, turnId: TurnId.parse("trn_0000000000000000000000000b"), roles: { default: ["test/user"] } })).model).toBe("test/user");
  });

  it("resets ordinary-task file and edit counters while retaining cross-turn verifier failures", async () => {
    const router = create();
    for (let n = 1; n <= 6; n++) {
      await router.select({ ...input, turnId: TurnId.parse("trn_" + String(n).padStart(26, "0")) }); router.emitted(input.key);
      router.edited(input.key, { id: "edit-" + n, files: ["file" + n + ".ts"] });
      expect(router.state(input.key)?.pending).toBeNull();
      expect(router.state(input.key)?.files).toHaveLength(1);
    }
    expect((await router.select({ ...input, turnId: TurnId.parse("trn_00000000000000000000000007") })).model).toBe("test/first");
  });

  it("holds explicit pins even when escalation is pending", async () => {
    const router = create();
    expect((await router.select({ ...input, pinnedModel: "test/pin" })).reason).toBe("pinned");
    router.verification(input.key, { id: "v1", passed: false });
    router.verification(input.key, { id: "v2", passed: false });
    router.checkpoint(input.key, { id: "accepted", kind: "accepted" });
    expect((await router.select({ ...input, step: 2 })).model).toBe("test/pin");
  });

  it("requests escalation after two distinct failures but switches only at a genuine checkpoint", async () => {
    const router = create();
    await router.select(input); router.emitted(input.key);
    router.verification(input.key, { id: "v1", passed: false });
    router.verification(input.key, { id: "v1", passed: false });
    expect(router.state(input.key)?.pending).toBeNull();
    router.verification(input.key, { id: "v2", passed: false });
    expect((await router.select({ ...input, step: 2 })).model).toBe("test/first");
    router.checkpoint(input.key, { id: "accepted", kind: "accepted" });
    const escalated = await router.select({ ...input, step: 3 });
    expect(escalated).toMatchObject({ model: "test/second", reason: "escalation:verification" });
    router.emitted(input.key);
    router.verification(input.key, { id: "v3", passed: false });
    router.verification(input.key, { id: "v4", passed: false });
    router.verification(input.key, { id: "v5", passed: true });
    expect((await router.select({ ...input, step: 4 })).model).toBe("test/strong");
    expect(router.decisions(turnId).some((decision) => decision.reason === "escalation-pending:verification")).toBe(true);
  });

  it("counts repeated edits once per call and resets churn when new todos complete", async () => {
    const router = create(); await router.select(input); router.emitted(input.key);
    for (let n = 0; n < 3; n++) router.edited(input.key, { id: `edit${n}`, files: ["src/a.ts"] });
    router.edited(input.key, { id: "edit2", files: ["src/a.ts"] });
    expect(router.state(input.key)?.pending).toBeNull();
    router.todos(input.key, { id: "todos1", completed: ["one"] });
    for (let n = 3; n < 6; n++) router.edited(input.key, { id: `edit${n}`, files: ["src/a.ts"] });
    expect(router.state(input.key)?.pending).toBeNull();
    router.todos(input.key, { id: "todos2", completed: ["one"] });
    router.edited(input.key, { id: "edit6", files: ["src/a.ts"] });
    expect(router.state(input.key)?.pending).toBe("repeated-edits");
    expect((await router.select({ ...input, step: 2 })).model).toBe("test/first");
  });

  it("requests escalation when the unique file count crosses its configured limit", async () => {
    const router = create(); await router.select({ ...input, limits: { maxFilesBeforeEscalate: 2 } }); router.emitted(input.key);
    router.edited(input.key, { id: "one", files: ["a", "b", "a"] });
    expect(router.state(input.key)?.pending).toBeNull();
    router.edited(input.key, { id: "two", files: ["c"] });
    expect(router.state(input.key)?.pending).toBe("file-growth");
  });

  it("skips unavailable credentials and refuses to replace a missing task pin mid-task", async () => {
    const available = new Set(["test/second", "test/strong"]);
    const router = new Router({ available: async (id) => available.has(id) });
    expect((await router.select(input)).model).toBe("test/second"); router.emitted(input.key);
    available.delete("test/second");
    await expect(router.select({ ...input, step: 2 })).rejects.toThrow(/unavailable/i);
    await expect(router.select({ ...input, key: "explicit", pinnedModel: "test/first" })).rejects.toThrow(/unavailable/i);
  });

  it("does not borrow the escalation role when the initial role has no usable model", async () => {
    const router = new Router({ available: async (model) => model === "test/strong" });
    await expect(router.select(input)).rejects.toThrow(/unavailable/i);
  });

  it("does not save a selection after cancellation during credential checks", async () => {
    const abort = new AbortController();
    const router = new Router({ available: async () => { abort.abort(); return true; } });
    await expect(router.select(input, abort.signal)).rejects.toThrow();
    expect(router.state(input.key)).toBeUndefined();
    expect(router.decisions(turnId)).toEqual([]);
  });

  it("never switches between checkpoints across arbitrary failure and edit events", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("failure", "edit", "todo"), { maxLength: 40 }), async (events) => {
      const router = create(); const first = await router.select(input); router.emitted(input.key);
      for (const [index, event] of events.entries()) {
        if (event === "failure") router.verification(input.key, { id: `v${index}`, passed: false });
        if (event === "edit") router.edited(input.key, { id: `e${index}`, files: ["src/a.ts"] });
        if (event === "todo") router.todos(input.key, { id: `t${index}`, completed: [String(index)] });
        expect((await router.select({ ...input, step: index + 2 })).model).toBe(first.model);
      }
    }), { numRuns: 75 });
  });

  it("retains ordinary-session failures across user turns and treats a new user turn as a boundary", async () => {
    const router = create();
    await router.select(input); router.emitted(input.key);
    router.verification(input.key, { id: "reject1", passed: false });
    const next = { ...input, turnId: TurnId.parse("trn_0000000000000000000000000b") };
    expect((await router.select(next)).model).toBe("test/first"); router.emitted(input.key);
    router.verification(input.key, { id: "reject2", passed: false });
    expect((await router.select({ ...next, step: 2 })).model).toBe("test/first");
    expect((await router.select({ ...input, turnId: TurnId.parse("trn_0000000000000000000000000c") })).model).toBe("test/second");
  });

  it("can remove a session pin at the next user turn without changing an active task", async () => {
    const router = create(); await router.select({ ...input, pinnedModel: "test/pin" }); router.emitted(input.key);
    const next = await router.select({ ...input, pinnedModel: null, turnId: TurnId.parse("trn_0000000000000000000000000b") });
    expect(next).toMatchObject({ model: "test/first", reason: "role-first" });
  });

  it("handles ordinary file names that coincide with object properties", async () => {
    const router = create(); await router.select(input);
    router.edited(input.key, { id: "special", files: ["constructor", "__proto__"] });
    expect(router.state(input.key)?.edits).toMatchObject({ constructor: 1 });
    expect(Object.hasOwn(router.state(input.key)!.edits, "__proto__")).toBe(true);
  });

  it("never selects an unavailable model for any usable subset of a chain", async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 0, max: 2 }), { minLength: 1 }), async (indexes) => {
      const chain = ["test/a", "test/b", "test/c"], usable = new Set(indexes.map((index) => chain[index]!));
      const router = new Router({ available: async (id) => usable.has(id) });
      expect(usable.has((await router.select({ ...input, roles: { default: chain } })).model)).toBe(true);
    }), { numRuns: 50 });
  });
});
