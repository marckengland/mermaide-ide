import { parseArgs } from "node:util";
import { z } from "zod";

export const DataArgs = z.object({ operation: z.enum(["export", "inspect", "import", "recover", "undo", "summary", "clean-plan", "clean-apply"]), archive: z.string().min(1).optional(), category: z.enum(["sessions", "telemetry", "snapshots", "tool_output", "code_graph", "docs_cache", "agents"]).optional(), mode: z.enum(["all", "retention"]).default("retention"), planId: z.string().regex(/^[0-9a-f]{32}$/).optional(), confirmed: z.boolean().default(false), recovery: z.enum(["keep", "discard"]).default("keep"), recoveryId: z.string().regex(/^[0-9a-f]{32}$/).optional(), dataDir: z.string().min(1).optional(), configDir: z.string().min(1).optional(), approvalHash: z.string().regex(/^[0-9a-f]{64}$/).optional(), overwrite: z.boolean().default(false), workspaceMappings: z.array(z.string().regex(/^[0-9a-f]{32}=.+$/)).default([]), json: z.boolean().default(false) }).strict().superRefine((value, ctx) => {
  if (["export", "inspect", "import"].includes(value.operation) && !value.archive) ctx.addIssue({ code: "custom", message: "An archive path is required" });
  if (value.operation === "import" && !value.approvalHash) ctx.addIssue({ code: "custom", message: "Import requires --approve with the reviewed manifest hash" });
  if (value.operation === "undo" && !value.recoveryId) ctx.addIssue({ code: "custom", message: "Undo requires a recovery ID" });
  if (value.operation === "clean-plan" && !value.category) ctx.addIssue({ code: "custom", message: "Cleanup preview requires a category" });
  if (value.operation === "clean-apply" && (!value.planId || !value.approvalHash || !value.confirmed)) ctx.addIssue({ code: "custom", message: "Cleanup requires a reviewed plan, --approve and --confirm" });
  if (value.operation !== "import" && (value.overwrite || value.workspaceMappings.length) || !["import", "clean-apply"].includes(value.operation) && value.approvalHash) ctx.addIssue({ code: "custom", message: "Approval and overwrite flags apply only to import" });
});
export type DataArgs = z.infer<typeof DataArgs>;
export function parseData(argv: readonly string[]): { ok: true; command: { kind: "data"; args: DataArgs } } | { ok: false; message: string } {
  try {
    const [operation, ...rest] = argv;
    const { values, positionals } = parseArgs({ args: rest, strict: true, allowPositionals: true, options: { "data-dir": { type: "string" }, "config-dir": { type: "string" }, approve: { type: "string" }, "map-workspace": { type: "string", multiple: true }, overwrite: { type: "boolean" }, mode: { type: "string" }, confirm: { type: "boolean" }, recovery: { type: "string" }, json: { type: "boolean" } } });
    if (positionals.length > 1 || ["recover", "summary"].includes(operation ?? "") && positionals.length) throw new Error("Unexpected data command arguments");
    const parsed = DataArgs.parse({ operation, ...(operation === "undo" ? { recoveryId: positionals[0] } : operation === "clean-plan" ? { category: positionals[0] } : operation === "clean-apply" ? { planId: positionals[0] } : { archive: positionals[0] }), mode: values.mode, confirmed: values.confirm, recovery: values.recovery, dataDir: values["data-dir"], configDir: values["config-dir"], approvalHash: values.approve, workspaceMappings: values["map-workspace"], overwrite: values.overwrite, json: values.json });
    return { ok: true, command: { kind: "data", args: parsed } };
  } catch (error) { return { ok: false, message: error instanceof z.ZodError ? error.issues.map(issue => issue.message).join("; ") : error instanceof Error ? error.message : "Invalid data command" }; }
}
