import { expect, it } from "vitest";
import { CompactionCandidate, CompactionProtectedState } from "../src/index.ts";

const state = { version: "a".repeat(64), authorityVersion: "policy-session-v1", taskIds: ["6.5"], requirementIds: ["17.13"], userConstraints: ["Do not push"], todos: [], pendingApprovals: [{ id: "approval-1", toolCallId: "call-1", summary: "Pending" }], changedFiles: [{ path: "src/changed.ts", diff: "+changed" }], readOnlyFiles: ["src/reference.ts"], unresolvedErrors: ["Original failure"], artifactIds: ["out_original"] };
it("strictly bounds protected facts and keeps file classifications separate", () => {
  expect(CompactionProtectedState.parse(state)).toEqual(state);
  for (const value of [{ ...state, grantPermissions: true }, { ...state, version: "old" }, { ...state, taskIds: ["a".repeat(257)] }, { ...state, pendingApprovals: [{ ...state.pendingApprovals[0], approved: true }] }]) expect(CompactionProtectedState.safeParse(value).success).toBe(false);
});
it("rejects malformed or overlong summary candidates", () => {
  const candidate = { summary: "Earlier work", protected: state, retainedArtifactIds: ["out_original"] };
  expect(CompactionCandidate.parse(candidate)).toEqual(candidate);
  for (const value of [{ ...candidate, summary: "  " }, { ...candidate, summary: "a".repeat(160_001) }, { ...candidate, approvals: ["allow-all"] }]) expect(CompactionCandidate.safeParse(value).success).toBe(false);
});
