import type { ProcessInfo, ProcessOutput } from "@mermaide/protocol";

export interface ProcessesClient {
  list(): Promise<readonly ProcessInfo[]>;
  output(id: string): Promise<ProcessOutput>;
  stop(id: string): Promise<unknown>;
  keep(id: string, keep: boolean): Promise<unknown>;
  endSession(id: string): Promise<unknown>;
}
export type ProcessNode = { readonly kind: "process"; readonly process: ProcessInfo } | { readonly kind: "message"; readonly message: string };

export class ProcessesModel {
  readonly #client: ProcessesClient; readonly #listeners = new Set<() => void>(); #processes: readonly ProcessInfo[] = []; #error: string | undefined; #generation = 0; #disposed = false;
  constructor(client: ProcessesClient) { this.#client = client; }
  onChange(listener: () => void): { dispose(): void } { this.#listeners.add(listener); return { dispose: () => this.#listeners.delete(listener) }; }
  #changed(): void { if (!this.#disposed) for (const listener of this.#listeners) listener(); }
  roots(): ProcessNode[] { return [...this.#processes.map((process): ProcessNode => ({ kind: "process", process })), ...(this.#error ? [{ kind: "message" as const, message: this.#error }] : [])]; }
  process(id: string): ProcessInfo | undefined { return this.#processes.find((process) => process.id === id); }
  async refresh(): Promise<void> { const generation = ++this.#generation; try { const processes = await this.#client.list(); if (this.#disposed || generation !== this.#generation) return; this.#processes = processes; this.#error = undefined; } catch (error) { if (generation !== this.#generation) return; this.#error = error instanceof Error ? error.message : "Processes could not be loaded."; } this.#changed(); }
  reset(): void { this.#generation++; this.#processes = []; this.#error = undefined; this.#changed(); }
  handle(event: { readonly type: string }): void { if (event.type === "processes.changed" || event.type === "process.changed" || event.type === "session.ended") void this.refresh(); }
  async #action(action: () => Promise<unknown>): Promise<void> { try { await action(); await this.refresh(); } catch (error) { this.#error = error instanceof Error ? error.message : "Process action failed."; this.#changed(); } }
  stop(id: string): Promise<void> { return this.#action(() => this.#client.stop(id)); }
  keep(id: string, keep: boolean): Promise<void> { return this.#action(() => this.#client.keep(id, keep)); }
  endSession(id: string): Promise<void> { return this.#action(() => this.#client.endSession(id)); }
  async output(id: string): Promise<string> { const result = await this.#client.output(id); return `${result.process.command}\nPID ${result.process.pid} · ${result.process.state}\n${result.truncated ? "Earlier output was omitted.\n" : ""}\n${result.output}`; }
  dispose(): void { this.#disposed = true; this.#generation++; this.#listeners.clear(); }
}
