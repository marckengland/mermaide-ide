/** Serialize native layout transitions without replacing the mounted chat editor. */
export class FocusLayout {
  #active = false;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #port: { reveal(): Promise<void>; layout(active: boolean): Promise<void>; changed(active: boolean): void | Promise<void> };
  constructor(port: { reveal(): Promise<void>; layout(active: boolean): Promise<void>; changed(active: boolean): void | Promise<void> }) { this.#port = port; }
  get active(): boolean { return this.#active; }
  #run(run: () => Promise<void>): Promise<void> {
    const task = this.#queue.catch(() => {}).then(run);
    this.#queue = task;
    return task;
  }
  toggle(): Promise<void> { return this.#run(() => this.#set(!this.#active)); }
  close(): Promise<void> { return this.#run(() => this.#set(false)); }
  async #set(active: boolean): Promise<void> {
    if (active === this.#active) return;
    try { if (active) await this.#port.reveal(); await this.#port.layout(active); }
    catch (error) { if (active) { await this.#port.layout(false); await this.#port.changed(false); } throw error; }
    this.#active = active;
    await this.#port.changed(active);
  }
}
