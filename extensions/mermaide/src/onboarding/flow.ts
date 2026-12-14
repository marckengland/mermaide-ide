import { ConnectorList, PresetList, ProviderCheck, ProviderList, RoleConfig } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

export interface SetupChoice { readonly id: string; readonly label: string; readonly description?: string }
export interface OnboardingHost {
  get(key: string): unknown;
  set(key: string, value: boolean): Promise<void>;
  choose(step: string, title: string, choices: readonly SetupChoice[]): Promise<string | undefined>;
  secret(name: string): Promise<string | undefined>;
  notify(message: string): Promise<void>;
  command(command: string, ...args: unknown[]): Promise<void>;
  importEditor(): Promise<boolean>;
  localOnly(): Promise<void>;
  trusted(): boolean;
}
type T = (message: string, ...args: (string | number)[]) => string;
const OFFERED = "mermaide.onboarding.offered.v1";
const COMPLETE = "mermaide.onboarding.complete.v1";

/** Native controls drive the accepted five steps; Core remains the authority for every policy. */
export class FirstRunOnboarding {
  #active: Promise<"finished" | "cancelled"> | undefined;
  #offering = false;
  constructor(private readonly host: OnboardingHost, private readonly call: CoreCall, private readonly t: T = (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)] ?? ""))) {}
  async offer(): Promise<void> {
    const t = this.t;
    if (this.#active || this.#offering || this.host.get(OFFERED) || this.host.get(COMPLETE)) return;
    this.#offering = true;
    try {
    await this.host.set(OFFERED, true);
    const answer = await this.host.choose("welcome", t("Welcome to Mermaide"), [
      { id: "start", label: t("Set up Mermaide"), description: t("Import an editor profile, add providers, and review workspace config") },
      { id: "later", label: t("Later"), description: t("Run Mermaide: Set Up Mermaide from the Command Palette") },
    ]);
    if (answer === "start") await this.run();
    } finally { this.#offering = false; }
  }
  run(): Promise<"finished" | "cancelled"> {
    if (this.#active) return this.#active;
    this.#active = this.host.set(OFFERED, true).then(() => this.#run()).finally(() => { this.#active = undefined; });
    return this.#active;
  }
  async #run(): Promise<"finished" | "cancelled"> {
    const t = this.t;
    if (!await this.host.importEditor()) return "cancelled";
    const validated = new Map<string, readonly string[]>();
    if (!await this.#providers(validated)) return "cancelled";
    const models = [...validated.values()].flat();
    const presets = await this.#request("listPresets", {});
    const presetList = PresetList.parse(presets);
    const preset = await this.host.choose("preset", t("3 of 5: Choose a role preset"), [
      ...models.map((model) => ({ id: model, label: t("Use {0} for built-in roles", model), description: t("Replace your user chains for built-in roles with this model") })),
      ...presetList.presets.map((entry) => ({ id: entry.id, label: entry.label, description: entry.summary })),
      { id: "skip", label: t("Keep current role settings") },
    ]);
    if (preset === undefined) return "cancelled";
    if (models.includes(preset)) {
      const current = RoleConfig.parse(await this.#request("getRoles", {}));
      const builtIn = new Set(["default", ...presetList.presets.flatMap((entry) => Object.keys(entry.roles))]);
      const roles = { ...current.roles, ...Object.fromEntries([...builtIn].map((role) => [role, [preset]])) };
      await this.#request("putRoles", { body: { roles } });
    } else if (preset !== "skip") {
      if (!presetList.presets.some((entry) => entry.id === preset)) throw new Error(t("Choose a listed role preset."));
      if (preset === "local-only") await this.host.localOnly();
      await this.#request("putRoles", { body: { preset } });
    }
    const inventory = ConnectorList.parse(await this.#request("listConnectors", {}));
    for (const connector of inventory.connectors.filter((entry) => entry.scopes.some((scope) => scope.detected))) {
      const mode = await this.host.choose(`connector:${connector.id}`, t("4 of 5: {0} connector (current mode: {1})", connector.id, connector.mode), [
        { id: "skip", label: t("Keep current connector mode") },
        ...connector.modes.map((id) => ({ id, label: id, description: t("Connector mode {0}", id) })),
      ]);
      if (mode === undefined) return "cancelled";
      if (mode !== "skip") {
        if (!connector.modes.some((candidate) => candidate === mode)) throw new Error(t("Choose a supported connector mode."));
        const confirmation = await this.host.choose(`confirmConnector:${connector.id}`, t("Apply {0} mode to {1}? Imported or synced config still requires safety review.", mode, connector.id), [{ id: "apply", label: t("Apply connector choice") }, { id: "skip", label: t("Keep current connector mode") }]);
        if (confirmation === undefined) return "cancelled";
        if (confirmation === "apply") await this.#request("putConnectorMode", { params: { id: connector.id }, body: { mode } });
      }
    }
    const trust = await this.host.choose("trust", t("5 of 5: Workspace trust and agent config review"), [
      { id: "review", label: t("Review workspace agent config"), description: t("Inspect hooks, MCP servers, skills, exact content, and scanner findings before approval") },
      ...(this.host.trusted() ? [] : [{ id: "manage", label: t("Manage Workspace Trust"), description: t("Native workspace trust does not approve agent config") }]),
      { id: "skip", label: t("Leave pending config disabled") },
    ]);
    if (trust === undefined) return "cancelled";
    if (trust === "manage") { await this.host.command("workbench.trust.manage"); await this.host.command("mermaide.skills.reviewConfig"); }
    if (trust === "review") await this.host.command("mermaide.skills.reviewConfig");
    const finish = await this.host.choose("finish", t("Setup choices are saved. Agent config remains disabled until its exact review is approved."), [{ id: "finish", label: t("Finish setup") }, { id: "skip", label: t("Continue setup later") }]);
    if (finish !== "finish") return "cancelled";
    await this.host.set(COMPLETE, true);
    return "finished";
  }
  async #providers(validated: Map<string, readonly string[]>): Promise<boolean> {
    const t = this.t;
    while (true) {
      const listed = ProviderList.parse(await this.#request("listProviders", {}));
      const chosen = await this.host.choose("providers", t("2 of 5: Add and validate providers"), [
        ...listed.providers.map((provider) => ({ id: provider.id, label: provider.name, description: t("Credential: {0}", provider.credential) })),
        { id: "skip", label: t("Continue without adding a provider") },
      ]);
      if (chosen === undefined) return false;
      if (chosen === "skip") return true;
      const provider = listed.providers.find((entry) => entry.id === chosen);
      if (!provider) throw new Error(t("Choose a listed provider."));
      const action = await this.host.choose("providerAction", t("Configure {0}", provider.name), [
        ...(!provider.local ? [{ id: "save", label: t("Save a key and validate it"), description: t("Store in the Core keychain, then list models without a paid generation") }] : []),
        ...(provider.local ? [{ id: "recommend", label: t("Check hardware and recommend local models"), description: t("Compare catalog quantizations without downloading or generating; calibration is a separate choice") }] : []),
        { id: "validate", label: t("Validate the current provider"), description: t("List models using the current credential or local endpoint") },
        { id: "skip", label: t("Skip this provider") },
      ]);
      if (action === undefined) return false;
      if (action === "recommend") await this.host.command("mermaide.localModels.open", provider.id);
      if (action === "save") {
        let key = await this.host.secret(provider.name);
        if (key === undefined) return false;
        if (!key.trim()) { await this.host.notify(t("The provider key is empty. Nothing was stored.")); continue; }
        try { await this.#request("putSecret", { params: { name: provider.secretName }, body: { value: key } }); }
        finally { key = undefined; }
      }
      if (action === "save" || action === "validate") {
        const checked = ProviderCheck.parse(await this.#request("checkProvider", { params: { id: provider.id } }));
        if (checked.status === "ok") {
          validated.set(provider.id, (checked.catalogMatches ?? []).filter((model) => model.startsWith(provider.id + "/")));
        } else {
          validated.delete(provider.id);
        }
        // VS Code resolves a notification when it is dismissed. Keep the setup picker moving.
        void this.host.notify(checked.status === "ok" ? t("{0} validated: {1} models available.", provider.name, checked.models) : t("{0} validation failed ({1}). Reopen provider settings to retry or remove the key.", provider.name, checked.reason)).catch(() => undefined);
      }
      const more = await this.host.choose("providerMore", t("Provider setup"), [{ id: "another", label: t("Add or validate another provider") }, { id: "done", label: t("Continue to role presets") }]);
      if (more === undefined) return false;
      if (more === "done") return true;
    }
  }
  async #request(route: Parameters<CoreCall>[0], request: Parameters<CoreCall>[1]): Promise<unknown> {
    const t = this.t;
    const result = await this.call(route, request);
    if (!result.ok) throw new Error(t("Setup could not complete the Core request ({0}). Retry from the Command Palette.", result.error.code));
    return result.value;
  }
}
