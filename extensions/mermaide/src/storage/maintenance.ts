import { z } from "zod";
import { StorageCategory } from "@mermaide/protocol";

export const CleanupPreview = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/), approvalHash: z.string().regex(/^[a-f0-9]{64}$/), candidates: z.array(z.object({ id: z.string(), path: z.string(), bytes: z.number().nonnegative(), reason: z.string() })).max(100000), protectedRecords: z.number().nonnegative(), notice: z.string() });
export type CleanupPreview = z.infer<typeof CleanupPreview>;
export const ImportPreview = z.object({ manifest: z.object({ files: z.array(z.object({ path: z.string() })).max(100000), omissions: z.array(z.unknown()), databases: z.array(z.unknown()) }), manifestSha256: z.string().regex(/^[a-f0-9]{64}$/) });
export type ImportPreview = z.infer<typeof ImportPreview>;
const receipt = z.object({ recoveryId: z.string().regex(/^[a-f0-9]{32}$/).nullable(), reclaimedBytes: z.number().nonnegative(), recoverableBytes: z.number().nonnegative() });
export interface StorageMaintenanceOptions {
  readonly offline: <T>(run: () => Promise<T>) => Promise<T>;
  readonly run: (args: readonly string[]) => Promise<unknown>;
  readonly pickMode: () => Promise<"all" | "retention" | null>;
  readonly reviewCleanup: (plan: CleanupPreview) => Promise<"keep" | "discard" | null>;
  readonly saveArchive: () => Promise<string | null>;
  readonly openArchive: () => Promise<string | null>;
  readonly reviewImport: (preview: ImportPreview) => Promise<{ readonly mapping?: string } | null>;
  readonly reviewInstalledImport?: () => Promise<"keep" | "undo">;
  readonly notify: (message: string, recoveryId?: string) => void;
}
export class StorageMaintenance {
  readonly #options: StorageMaintenanceOptions;
  #busy = false;
  constructor(options: StorageMaintenanceOptions) { this.#options = options; }
  async #operation<T>(run: () => Promise<T>): Promise<T> {
    if (this.#busy) throw new Error("A storage operation is already open");
    this.#busy = true; try { return await run(); } finally { this.#busy = false; }
  }
  async clean(raw: z.infer<typeof StorageCategory>): Promise<void> {
    const parsed = StorageCategory.safeParse(raw); if (!parsed.success) throw new Error("Invalid storage category");
    const category = parsed.data;
    return this.#operation(async () => {
      const mode = await this.#options.pickMode(); if (!mode) return;
      const result = await this.#options.offline(async () => {
        const plan = CleanupPreview.parse(await this.#options.run(["clean-plan", category, "--mode", mode]));
        if (!plan.candidates.length) return null;
        const recovery = await this.#options.reviewCleanup(plan); if (!recovery) return null;
        return receipt.parse(await this.#options.run(["clean-apply", plan.id, "--approve", plan.approvalHash, "--confirm", "--recovery", recovery]));
      });
      if (result) this.#options.notify(`Cleanup finished. ${result.reclaimedBytes} bytes reclaimed; ${result.recoverableBytes} bytes held for recovery.`, result.recoveryId ?? undefined);
      else this.#options.notify("No retained data was removed.");
    });
  }
  async export(): Promise<void> {
    return this.#operation(async () => {
      const path = await this.#options.saveArchive(); if (!path) return;
      await this.#options.offline(() => this.#options.run(["export", path])); this.#options.notify("Mermaide backup saved.");
    });
  }
  async import(): Promise<void> {
    return this.#operation(async () => {
      const path = await this.#options.openArchive(); if (!path) return;
      const preview = ImportPreview.parse(await this.#options.run(["inspect", path])), choice = await this.#options.reviewImport(preview); if (!choice) return;
      const result = await this.#options.offline(async () => {
        const imported = z.object({ recoveryId: z.string().regex(/^[a-f0-9]{32}$/) }).parse(await this.#options.run(["import", path, "--approve", preview.manifestSha256, "--overwrite", ...(choice.mapping ? ["--map-workspace", choice.mapping] : [])]));
        // Startup writes bookkeeping. Offer exact rollback while our Core is still offline.
        let decision: "keep" | "undo";
        try { decision = await this.#options.reviewInstalledImport?.() ?? "keep"; }
        catch (error) { await this.#options.run(["undo", imported.recoveryId]); throw error; }
        if (decision === "undo") await this.#options.run(["undo", imported.recoveryId]);
        return { ...imported, undone: decision === "undo" };
      });
      if (result.undone) this.#options.notify("Import undone. Previous retained data restored.");
      else this.#options.notify("Data imported. Review imported configuration before using it. Recovery receipt: " + result.recoveryId);
    });
  }
  async undo(id: string): Promise<void> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid recovery ID");
    return this.#operation(async () => { await this.#options.offline(() => this.#options.run(["undo", id])); this.#options.notify("Previous retained data restored."); });
  }
}
