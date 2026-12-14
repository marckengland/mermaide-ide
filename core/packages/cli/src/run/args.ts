import { parseArgs } from "node:util";
import { z } from "zod";
import { ModelRef, SpecIdSchema, SpecRoot, SpecTaskId } from "@mermaide/protocol";

const value = z.string().trim().min(1).max(100_000);
const options = z.object({
  policy: value, budget: z.string().trim().min(1).pipe(z.coerce.number<string>().finite().min(0).max(1_000_000)),
  workspace: value.optional(), dataDir: value.optional(), model: ModelRef.optional(), root: SpecRoot.optional(),
  json: z.boolean().default(false), timeout: z.coerce.number().int().min(1).max(86400).default(600),
});
export interface RunInput { readonly kind: "prompt" | "task" | "command"; readonly value: string }
export type RunArgs = z.infer<typeof options> & { readonly input: RunInput };
export function parseRunArgs(argv: readonly string[]): RunArgs {
  try {
    const { values } = parseArgs({ args: [...argv], strict: true, allowPositionals: false, options: {
      prompt: { type: "string" }, task: { type: "string" }, command: { type: "string" },
      policy: { type: "string" }, budget: { type: "string" }, workspace: { type: "string" }, "data-dir": { type: "string" },
      model: { type: "string" }, root: { type: "string" }, json: { type: "boolean" }, timeout: { type: "string" },
    } });
    const kinds = (["prompt", "task", "command"] as const).filter(kind => values[kind] !== undefined);
    if (kinds.length !== 1) throw new Error();
    const kind = kinds[0]!, text = value.parse(values[kind]);
    if (kind === "task") { const [spec, task, extra] = text.split(":"); SpecIdSchema.parse(spec); SpecTaskId.parse(task); if (extra !== undefined) throw new Error(); }
    const parsed = options.parse({ policy: values.policy, budget: values.budget, workspace: values.workspace, dataDir: values["data-dir"], model: values.model, root: values.root, json: values.json, timeout: values.timeout });
    return { ...parsed, input: { kind, value: text } };
  } catch { throw new Error("Invalid run arguments. Supply exactly one --prompt, --task <spec>:<task>, or --command, with --policy <file> and --budget <USD>. Optional --json, --workspace, --data-dir, --model, --root and --timeout <1..86400 seconds>."); }
}
