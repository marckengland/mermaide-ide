// permissions.yaml (R10.1–R10.2). Mirrors schemas/v1/permissions.schema.json and its
// `permissionRule` in defs.schema.json; test/policy.test.ts checks the two agree.
import { z } from "zod";

export const PermissionKind = z.enum(["read", "write", "shell", "network", "mcp", "external_directory"]);
export type PermissionKind = z.infer<typeof PermissionKind>;
export const PERMISSION_KINDS = PermissionKind.options;

export const Decision = z.enum(["allow", "ask", "deny"]);
export type Decision = z.infer<typeof Decision>;

/** A word of a Codex-style prefix: a literal, or a list of alternatives. */
const PrefixToken = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

export const PermissionRuleConfig = z
  .object({
    kind: PermissionKind,
    /** Wildcards (`*`, `?`, and `**` + `/` for folders). When several rules match, the last one wins. */
    pattern: z.string().min(1).optional(),
    /** Shell only: the command's leading words, each a literal or a list of alternatives (Codex prefix rules). */
    prefix: z.array(PrefixToken).min(1).optional(),
    decision: Decision,
    reason: z.string().optional(),
    /** Targets the rule must match. Checked when the file loads; a failing example fails the load. */
    match: z.array(z.string().min(1)).optional(),
    /** Targets the rule must not match. Checked when the file loads. */
    notMatch: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .superRefine((rule, context) => {
    if ((rule.pattern === undefined) === (rule.prefix === undefined)) context.addIssue({ code: "custom", message: "a rule needs exactly one of pattern and prefix" });
    if (rule.prefix !== undefined && rule.kind !== "shell") context.addIssue({ code: "custom", path: ["prefix"], message: "prefix is for shell rules; use pattern" });
  });
export type PermissionRuleConfig = z.infer<typeof PermissionRuleConfig>;

const defaults = {
  read: Decision.optional(),
  write: Decision.optional(),
  shell: Decision.optional(),
  network: Decision.optional(),
  mcp: Decision.optional(),
  external_directory: Decision.optional(),
} satisfies Record<PermissionKind, z.ZodOptional<typeof Decision>>;

export const PermissionsFile = z
  .object({
    version: z.literal(1),
    defaults: z.object(defaults).strict().optional(),
    rules: z.array(PermissionRuleConfig).optional(),
    reviewer: z
      .object({
        enabled: z.boolean().optional(),
        kinds: z.array(z.enum(["read", "write", "shell", "network", "mcp"])).optional(),
        maxDenials: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PermissionsFile = z.infer<typeof PermissionsFile>;
