import { expect, it } from "vitest";
import { FirstRunOnboarding, type OnboardingHost } from "../src/onboarding/flow.ts";
import type { CoreCall } from "../src/chat/store.ts";
it("offers local hardware recommendations during provider setup without generation or credential writes", async () => {
  const commands: unknown[][] = [], calls: string[] = []; let offered = false;
  const host: OnboardingHost = {
    get: () => undefined, set: async () => {}, importEditor: async () => true, secret: async () => { throw new Error("No credential collection"); }, notify: async () => {}, localOnly: async () => {}, trusted: () => true,
    command: async (command, ...args) => { commands.push([command, ...args]); },
    choose: async (step, _title, choices) => {
      if (step === "providers") return "ollama";
      if (step === "providerAction") { offered = choices.some(choice => choice.id === "recommend"); return "recommend"; }
      if (step === "providerMore") return "done";
      return undefined;
    },
  };
  const call: CoreCall = async route => { calls.push(route); return { ok: true, value: route === "listProviders" ? { providers: [{ id: "ollama", name: "Ollama", sdk: "ollama", local: true, docs: null, secretName: "provider:ollama", env: [], credential: "not_needed", models: 2 }] } : { presets: [] } }; };
  await new FirstRunOnboarding(host, call).run();
  expect(offered).toBe(true); expect(commands).toEqual([["mermaide.localModels.open", "ollama"]]); expect(calls).toEqual(["listProviders", "listPresets"]);
});
