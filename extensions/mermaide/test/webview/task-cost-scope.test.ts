import { describe, expect, it } from "vitest";
import { scopeKey, scopeQuery } from "../../webview/shared/cost.ts";

describe("task cost scope (FT7)", () => {
  it("keeps repeated task IDs in different specs and task sessions separate", () => {
    const first = { kind: "task" as const, id: "1.1", spec: "demo", session: "ses_first" };
    const second = { ...first, spec: "other", session: "ses_second" };
    expect(scopeQuery(first)).toEqual({ task: "1.1", spec: "demo", session: "ses_first", scope: "workspace" });
    expect(scopeKey(first)).not.toBe(scopeKey(second));
  });
});
