import { DoctorCheck, DoctorOutcome, DoctorReport, type DoctorCategory } from "@mermaide/protocol";

export interface RegisteredCheck {
  readonly id: string;
  readonly category: DoctorCategory;
  readonly label: string;
  readonly fix: string;
  readonly run: (signal: AbortSignal) => Promise<DoctorOutcome>;
}

/** Checks diagnose current state; fixes are instructions, never automatic actions. */
export class DoctorRegistry {
  readonly #checks: RegisteredCheck[] = [];
  readonly #timeoutMs: number;
  readonly #concurrency: number;

  constructor(options: { timeoutMs?: number; concurrency?: number } = {}) {
    this.#timeoutMs = options.timeoutMs ?? 5000; this.#concurrency = options.concurrency ?? 4;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 30_000 || !Number.isInteger(this.#concurrency) || this.#concurrency < 1 || this.#concurrency > 4) throw new Error("Invalid diagnostic limits.");
  }

  register(check: RegisteredCheck): void {
    DoctorCheck.parse({ id: check.id, category: check.category, label: check.label, fix: check.fix, status: "pass", code: "ok" });
    if (this.#checks.length >= 128 || this.#checks.some(candidate => candidate.id === check.id)) throw new Error("Duplicate diagnostic ID or too many checks.");
    this.#checks.push({ ...check });
  }

  async #run(check: RegisteredCheck, parent?: AbortSignal): Promise<DoctorCheck> {
    const control = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      const interruption = new Promise<DoctorOutcome>(resolve => {
        cancel = () => { resolve({ status: "warn", code: "cancelled" }); control.abort(); };
        if (parent?.aborted) { cancel(); return; }
        parent?.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(() => { resolve({ status: "warn", code: "timeout" }); control.abort(); }, this.#timeoutMs);
      });
      const work = control.signal.aborted ? interruption : Promise.resolve().then(() => control.signal.aborted ? { status: "warn" as const, code: "cancelled" as const } : check.run(control.signal));
      const outcome = DoctorOutcome.parse(await Promise.race([interruption, work]));
      return DoctorCheck.parse({ id: check.id, category: check.category, label: check.label, fix: check.fix, ...outcome });
    } catch {
      return { id: check.id, category: check.category, label: check.label, fix: check.fix, status: "fail", code: "error" };
    } finally { clearTimeout(timer); if (cancel) parent?.removeEventListener("abort", cancel); control.abort(); }
  }

  async run(signal?: AbortSignal): Promise<DoctorReport> {
    const checks = [...this.#checks], results: DoctorCheck[] = new Array(checks.length); let next = 0;
    await Promise.all(Array.from({ length: Math.min(checks.length, this.#concurrency) }, async () => {
      for (;;) { const index = next++; if (index >= checks.length) return; results[index] = await this.#run(checks[index]!, signal); }
    }));
    return DoctorReport.parse({ version: 1, at: new Date().toISOString(), complete: !results.some(check => ["error", "timeout", "cancelled"].includes(check.code)), checks: results });
  }
}
