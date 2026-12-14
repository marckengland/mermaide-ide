import { describe, expect, it } from "vitest";
import type { CoreCall } from "../src/chat/store.ts";
import { FirstRunOnboarding, type OnboardingHost, type SetupChoice } from "../src/onboarding/flow.ts";

function fixture(answers: Record<string, string | undefined> = {}) {
  const saved = new Map<string, unknown>(); const events: unknown[][] = []; const prompts: string[] = []; const choicesByStep = new Map<string, readonly SetupChoice[]>();
  const host: OnboardingHost = {
    get: (key) => saved.get(key), set: async (key, value) => { saved.set(key, value); },
    choose: async (step, _title, choices) => { prompts.push(step); choicesByStep.set(step, choices); return Object.hasOwn(answers, step) ? answers[step] : "skip"; },
    secret: async () => "fixture-provider-key",
    notify: async (message) => { events.push(["notice", message]); },
    command: async (command) => { events.push(["command", command]); },
    importEditor: async () => { events.push(["import"]); return true; },
    localOnly: async () => { events.push(["localOnly"]); },
    trusted: () => false,
  };
  const call: CoreCall = async (route, request) => {
    events.push([route, request]);
    if (route === "listProviders") return { ok: true, value: { providers: [{ id: "openai", name: "OpenAI", sdk: "openai", local: false, docs: null, secretName: "provider:openai", env: [], credential: "missing", models: 1 }] } };
    if (route === "listPresets") return { ok: true, value: { presets: [{ id: "local-only", label: "Local-only", summary: "Local models", roles: { default: ["ollama/sample"], spec: ["ollama/sample"] } }] } };
    if (route === "listConnectors") return { ok: true, value: { priority: [], conflicts: 0, connectors: [{ id: "kiro", modes: ["off", "read", "import", "sync"], mode: "read", conflicts: 0, scopes: [{ id: "kiro", scope: "workspace", root: "/fixture/.kiro", detected: true, mode: "read", active: "read", loaded: true, items: 1, overridden: 0, problems: 0, unmapped: [] }] }] } };
    if (route === "getRoles") return { ok: true, value: { roles: { custom: ["openai/custom"], spec: ["ollama/old"] }, resolved: {} } };
    if (route === "checkProvider") return { ok: true, value: { status: "ok", models: 2, sample: ["model", "uncatalogued"], catalogMatches: ["openai/model"] } };
    return { ok: true, value: {} };
  };
  return { host, call, saved, events, prompts, choicesByStep };
}

describe("five-step first-run onboarding", () => {
  it("offers setup once for a clean profile and leaves all mutation paths untouched when deferred", async () => {
    const f = fixture({ welcome: "later" }); const onboarding = new FirstRunOnboarding(f.host, f.call);
    await onboarding.offer(); await onboarding.offer();
    expect(f.prompts).toEqual(["welcome"]); expect(f.events).toEqual([]);
  });
  it("allows a rerun after deferral and offers all five steps without trusting workspace config", async () => {
    const f = fixture({ welcome: "later", trust: "review" }); const onboarding = new FirstRunOnboarding(f.host, f.call);
    await onboarding.offer(); await onboarding.run();
    expect(f.events).toContainEqual(["import"]);
    expect(f.prompts).toEqual(["welcome", "providers", "preset", "connector:kiro", "trust", "finish"]);
    expect(f.events).toContainEqual(["command", "mermaide.skills.reviewConfig"]);
    expect(f.events.filter(([route]) => route === "applySkillUpdate" || route === "putConnectorMode")).toEqual([]);
  });
  it("stores keys only through Core, validates model listing, applies local-only before its preset, and confirms a chosen connector", async () => {
    const f = fixture({ providers: "openai", providerAction: "save", providerMore: "done", preset: "local-only", "connector:kiro": "off", "confirmConnector:kiro": "apply", trust: "skip", finish: "finish" });
    await new FirstRunOnboarding(f.host, f.call).run();
    expect(f.events).toContainEqual(["putSecret", { params: { name: "provider:openai" }, body: { value: "fixture-provider-key" } }]);
    expect(f.events).toContainEqual(["checkProvider", { params: { id: "openai" } }]);
    expect(f.events).toContainEqual(["putConnectorMode", { params: { id: "kiro" }, body: { mode: "off" } }]);
    expect(f.events.findIndex(([route]) => route === "localOnly")).toBeLessThan(f.events.findIndex(([route]) => route === "putRoles"));
    expect(JSON.stringify([...f.saved])).not.toContain("fixture-provider-key");
    expect(f.saved.get("mermaide.onboarding.complete.v1")).toBe(true);
  });
  it("offers a validated catalog model and applies it to the built-in user roles only when selected", async () => {
    const f = fixture({ providers: "openai", providerAction: "validate", providerMore: "done", preset: "openai/model", finish: "finish" });
    expect(await new FirstRunOnboarding(f.host, f.call).run()).toBe("finished");
    expect(f.choicesByStep.get("preset")?.map(({ id }) => id)).toEqual(["openai/model", "local-only", "skip"]);
    expect(f.events.filter(([route]) => route === "putRoles")).toEqual([
      ["putRoles", { body: { roles: { default: ["openai/model"], spec: ["openai/model"], custom: ["openai/custom"] } } }],
    ]);
    expect(f.events).not.toContainEqual(["localOnly"]);
  });
  it("cancels without marking setup complete or changing later choices", async () => {
    const f = fixture({ providers: undefined });
    expect(await new FirstRunOnboarding(f.host, f.call).run()).toBe("cancelled");
    expect(f.saved.get("mermaide.onboarding.complete.v1")).toBeUndefined();
    expect(f.events.some(([route]) => route === "putRoles" || route === "putConnectorMode")).toBe(false);
  });
});
it("reports a failed provider check without exposing provider messages or granting config trust", async () => {
  const f = fixture({ providers: "openai", providerAction: "save", providerMore: "done", trust: "skip", finish: "finish" });
  const call: CoreCall = async (route, request) => route === "checkProvider" ? { ok: true, value: { status: "failed", reason: "unauthorized", message: "fixture-provider-key must never be echoed" } } : f.call(route, request);
  await new FirstRunOnboarding(f.host, call).run();
  expect(f.choicesByStep.get("preset")?.map(({ id }) => id)).toEqual(["local-only", "skip"]);
  const notices = f.events.filter(([route]) => route === "notice");
  expect(JSON.stringify(notices)).toContain("unauthorized"); expect(JSON.stringify(notices)).not.toContain("fixture-provider-key");
  expect(f.events.some(([route]) => route === "applySkillUpdate")).toBe(false);
});
