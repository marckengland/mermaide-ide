import { describe, expect, it } from "vitest";
import { CommitMessageInput } from "../../src/editor/commit.ts";

describe("SCM commit input", () => {
  it("fills the selected repository input through Core without committing", async () => {
    const calls: unknown[] = []; const input = { value: "" };
    const controller = new CommitMessageInput(async (route, request) => { calls.push({ route, request }); return { ok: true, value: { message: "Implement editor actions\n\nRefs: R35.8", model: "fake/cheap" } }; });
    expect(await controller.generate({ repository: "/workspace/repo", input })).toMatchObject({ ok: true });
    expect(input.value).toContain("Implement editor actions"); expect(calls).toEqual([{ route: "generateCommitMessage", request: { body: { repository: "/workspace/repo" } } }]);
  });
  it("retains user edits made while Core is generating", async () => {
    const input = { value: "initial" }; let finish!: (value: unknown) => void;
    const controller = new CommitMessageInput(async () => ({ ok: true, value: await new Promise((resolve) => { finish = resolve; }) }));
    const pending = controller.generate({ repository: "/workspace", input }); input.value = "my edit"; finish({ message: "generated", model: "fake/cheap" });
    expect(await pending).toMatchObject({ ok: false }); expect(input.value).toBe("my edit");
  });
  it("keeps the prior input when Core fails or sends an invalid result", async () => {
    const input = { value: "keep" };
    for (const value of [{ ok: false as const, error: { status: 403, code: "forbidden", message: "excluded" } }, { ok: true as const, value: { message: "" } }]) {
      const controller = new CommitMessageInput(async () => value); expect(await controller.generate({ repository: "/workspace", input })).toMatchObject({ ok: false }); expect(input.value).toBe("keep");
    }
  });
});
