// Keeps local-only mode (R24.3) the same in the IDE's settings and in the Core. The settings
// (`mermaide.network.localOnly` and `localOnlyAllowHosts`, machine scope) are the source of
// truth: the Core starts with them in its environment, and this sends them again with
// `putNetworkMode` whenever they change (Settings UI, settings.json, or the Privacy page's
// toggle, which writes them first) and each time the Core becomes healthy, so a restart or a
// change made while the Core was down can't leave the two apart. No `vscode` import, so it runs
// in unit tests.
import { LocalOnlyHost, NetworkModeResult, type RouteId, type WebviewCallError } from "@mermaide/protocol";

export type CallResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError };
export interface LocalOnlySettings {
  readonly localOnly: boolean;
  readonly allowHosts: readonly string[];
}
export interface NetworkSettingsPort {
  read(): { readonly localOnly: unknown; readonly allowHosts: unknown };
  write(settings: LocalOnlySettings): Promise<void>;
}

/** The settings as the Core takes them: entries that aren't a host are dropped and reported. */
export function normalizeLocalOnly(raw: { readonly localOnly: unknown; readonly allowHosts: unknown }): { readonly settings: LocalOnlySettings; readonly dropped: readonly string[] } {
  const entries = Array.isArray(raw.allowHosts) ? raw.allowHosts : [];
  const allowHosts: string[] = [];
  const dropped: string[] = [];
  for (const entry of entries) {
    const parsed = LocalOnlyHost.safeParse(entry);
    if (parsed.success) allowHosts.push(parsed.data);
    else dropped.push(String(entry));
  }
  return { settings: { localOnly: raw.localOnly === true, allowHosts: allowHosts.slice(0, 100) }, dropped: [...dropped, ...allowHosts.slice(100)] };
}

export class NetworkModeSync {
  readonly #settings: NetworkSettingsPort;
  readonly #call: (route: RouteId, request: unknown) => Promise<CallResult>;
  readonly #log: (line: string) => void;
  /** Applies run one at a time, in order, so the Core ends with the latest settings. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: { readonly settings: NetworkSettingsPort; readonly call: (route: RouteId, request: unknown) => Promise<CallResult>; readonly log: (line: string) => void }) {
    this.#settings = options.settings;
    this.#call = options.call;
    this.#log = options.log;
  }

  /** Send the current settings to the Core. The result is the Core's `NetworkModeResult`. */
  apply(): Promise<CallResult> {
    const run = this.#queue.then(async (): Promise<CallResult> => {
      const { settings, dropped } = normalizeLocalOnly(this.#settings.read());
      if (dropped.length > 0) this.#log(`[network] left out local-only allowlist entries that aren't host names or addresses: ${dropped.join(", ")}`);
      const result = await this.#call("putNetworkMode", { body: { localOnly: settings.localOnly, allowHosts: [...settings.allowHosts] } });
      if (!result.ok) {
        this.#log(`[network] the Core didn't take local-only mode (${settings.localOnly ? "on" : "off"}): ${result.error.message}`);
        return result;
      }
      const parsed = NetworkModeResult.safeParse(result.value);
      if (!parsed.success) return { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
      if (parsed.data.cut > 0) this.#log(`[network] local-only mode closed ${parsed.data.cut} open connection(s)`);
      return { ok: true, value: parsed.data };
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** The Privacy page's toggle: write the settings, then apply them. */
  async set(settings: LocalOnlySettings): Promise<CallResult> {
    try {
      await this.#settings.write(settings);
    } catch (error) {
      return { ok: false, error: { status: 0, code: "settings", message: `The setting couldn't be saved: ${error instanceof Error ? error.message : String(error)}` } };
    }
    return this.apply();
  }
}
