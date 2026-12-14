import { expect, it } from "vitest";
import { CompanionConfirmRequest, CompanionDevice, CompanionRequest, CompanionStatus } from "../src/index.ts";

it("rejects control and bidi characters in device identity shown during confirmation", () => {
  for (const name of ["Phone\nApprove", "Phone\u202e"]) {
    expect(CompanionRequest.safeParse({ id: "identify_0001", type: "identify", name }).success).toBe(false);
    expect(CompanionDevice.safeParse({ name, fingerprint: "a".repeat(16) }).success).toBe(false);
  }
});

it("keeps public companion status free of credentials and binds confirmation to the reviewed device", () => {
  const status = { version: 1, state: "off", relayUrl: null, routeId: null, device: null, expiresAt: null, connected: false };
  expect(CompanionStatus.parse(status)).toEqual(status);
  expect(CompanionStatus.safeParse({ ...status, secret: "private" }).success).toBe(false);
  expect(CompanionConfirmRequest.safeParse({ routeId: "a".repeat(64), fingerprint: "b".repeat(16), approved: true }).success).toBe(true);
  expect(CompanionConfirmRequest.safeParse({ approved: true }).success).toBe(false);
});

it("requires the displayed attention digest and permits explicit session handoff only", () => {
  const answer = { id: "request_0001", type: "answer_attention", sessionId: "ses_00000000000000000000000001", attentionId: "att_" + "a".repeat(32), answer: { optionId: "deny", text: null } };
  expect(CompanionRequest.safeParse(answer).success).toBe(false);
  expect(CompanionRequest.safeParse({ ...answer, reviewDigest: "b".repeat(64) }).success).toBe(true);
  expect(CompanionRequest.safeParse({ id: "request_0002", type: "attach", target: "desktop", sessionId: answer.sessionId }).success).toBe(true);
});
