import { inspectStorage, readRetention } from "@mermaide/storage";
import { prepareCleanup, applyCleanup } from "../../storage/src/lifecycle/cleanup.ts";
import { dataCleanupAdapter } from "./data-cleanup.ts";
import { exportData, importData, inspectArchive, recoverDataRestore, restoreDataBackup, manifestDigest } from "@mermaide/storage";
import { statSync } from "node:fs";
import { migrateImportedDatabase, rewriteImportedWorkspaces } from "./data-migrations.ts";
import { defaultConfigDir, defaultDataDir, workspaceHash } from "./runfile.ts";
import type { DataArgs } from "./data-args.ts";

export async function runDataCommand(args: DataArgs): Promise<number> {
  const roots = { dataDir: args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir(), configDir: args.configDir ?? process.env.MERMAIDE_CONFIG_DIR ?? defaultConfigDir() };
  try {
    const workspaceMap: Record<string, string> = {};
    for (const value of args.workspaceMappings) {
      const source = value.slice(0, 32), workspace = value.slice(33);
      if (Object.hasOwn(workspaceMap, source) || !statSync(workspace).isDirectory()) throw new Error("Each workspace mapping needs a distinct source and an existing workspace directory");
      workspaceMap[source] = workspaceHash(workspace);
    }
    let result: unknown;
    switch (args.operation) {
      case "summary": { const { entries: _entries, ...summary } = await inspectStorage(roots); result = { summary, retention: readRetention(roots) }; break; }
      case "clean-plan": result = await prepareCleanup(roots, { category: args.category!, mode: args.mode }, { adapter: dataCleanupAdapter }); break;
      case "clean-apply": result = await applyCleanup(roots, { planId: args.planId!, approvalHash: args.approvalHash!, confirmed: args.confirmed, recovery: args.recovery, adapter: dataCleanupAdapter }); break;
      case "export": result = await exportData(roots, args.archive!); break;
      case "inspect": { const manifest = await inspectArchive(args.archive!); result = { manifest, manifestSha256: manifestDigest(manifest) }; break; }
      case "recover": result = await recoverDataRestore(roots); break;
      case "undo": result = await restoreDataBackup(roots, args.recoveryId!); break;
      case "import": result = await importData(roots, args.archive!, {
        approvalHash: args.approvalHash!, overwrite: args.overwrite,
        workspaceMap, rewriteWorkspaceReferences: rewriteImportedWorkspaces, migrateDatabase: migrateImportedDatabase,
      }); break;
    }
    process.stdout.write(JSON.stringify(result, null, args.json ? undefined : 2) + "\n"); return 0;
  } catch (error) { process.stderr.write(`Data ${args.operation} failed: ${error instanceof Error ? error.message : "Operation failed"}\n`); return 1; }
}
