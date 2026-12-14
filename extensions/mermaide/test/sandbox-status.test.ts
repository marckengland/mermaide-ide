// Task 3.8: the "Sandbox: off" status-bar badge (R10.10).
import { SandboxOffReason, type SandboxStatus } from "@mermaide/protocol";
import { describe, expect, it } from "vitest";
import { describeSandbox, fetchSandboxStatus, sandboxReason } from "../src/sandbox/status.ts";

const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_whole, index: string) => String(args[Number(index)]));
const off = (reason: SandboxStatus["reason"], detail: string | null = null): SandboxStatus => ({ available: false, mechanism: null, reason, detail, layers: [], landlock: null });

describe("describeSandbox", () => {
  it("is hidden while the sandbox is on, and while the status is unknown", () => {
    expect(describeSandbox({ available: true, mechanism: "seatbelt", reason: null, detail: null, layers: ["seatbelt"], landlock: null }, t).visible).toBe(false);
    expect(describeSandbox(undefined, t).visible).toBe(false);
  });
  it("shows Sandbox: off with the reason, the probe's detail, and that floors and approvals still apply", () => {
    const badge = describeSandbox(off("bwrap_failed", "bwrap: setting up uid map: Permission denied"), t);
    expect(badge).toMatchObject({ visible: true, text: "$(shield) Sandbox: off" });
    expect(badge.tooltip.split("\n")).toEqual([
      "bubblewrap couldn't create its namespaces. Unprivileged user namespaces may be turned off.",
      "bwrap: setting up uid map: Permission denied",
      "Commands run without the OS sandbox. Hard floors and approval prompts still apply.",
      "Click for setup instructions.",
    ]);
    expect(badge.label).toBe("Sandbox: off. bubblewrap couldn't create its namespaces. Unprivileged user namespaces may be turned off.");
    expect(describeSandbox(off("windows"), t).tooltip).toMatch(/^Windows has no Mermaide sandbox yet\./);
  });
  it("has a sentence for every reason the Core can report", () => {
    const sentences = SandboxOffReason.options.map((reason) => sandboxReason(reason, t));
    expect(new Set(sentences).size).toBe(SandboxOffReason.options.length);
  });
});

describe("fetchSandboxStatus", () => {
  it("parses the Core's answer and treats errors or malformed answers as unknown", async () => {
    const status = off("bwrap_missing");
    expect(await fetchSandboxStatus(() => Promise.resolve({ ok: true, value: status }))).toEqual(status);
    expect(await fetchSandboxStatus(() => Promise.resolve({ ok: true, value: { available: "no" } }))).toBeUndefined();
    expect(await fetchSandboxStatus(() => Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: "down" } }))).toBeUndefined();
  });
});
