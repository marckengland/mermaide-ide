import { matchesGlob } from "node:path";

export interface RoleContext {
  readonly roles: Readonly<Record<string, readonly string[]>>;
  readonly roleGlobs?: Readonly<Record<string, readonly string[]>>;
  readonly taskRole?: string | null;
  readonly agentRole?: string | null;
  readonly files?: readonly string[];
}
export interface ResolvedRole { readonly role: string; readonly source: "task" | "agent" | "files" | "default" }

/** R13.3: pins are handled by selection; role inference never invents an unconfigured role. */
export function resolveRole(context: RoleContext): ResolvedRole {
  const known = (role: string | null | undefined): role is string => Boolean(role && context.roles[role]?.length);
  if (known(context.taskRole)) return { role: context.taskRole, source: "task" };
  if (known(context.agentRole)) return { role: context.agentRole, source: "agent" };
  const votes = new Map<string, number>();
  const files = [...new Set((context.files ?? []).map((file) => file.replaceAll("\\", "/").replace(/^\.\//, "")))];
  for (const [role, patterns] of Object.entries(context.roleGlobs ?? {})) {
    if (!known(role)) continue;
    const count = files.filter((file) => patterns.some((pattern) => matchesGlob(file, pattern.replaceAll("\\", "/")))).length;
    if (count) votes.set(role, count);
  }
  const maximum = Math.max(0, ...votes.values()), winners = [...votes].filter(([, count]) => count === maximum);
  return winners.length === 1 ? { role: winners[0]![0], source: "files" } : { role: "default", source: "default" };
}

/** An explicit pin fails visibly if unavailable; ordinary role chains skip unavailable entries. */
export async function selectRoleModel(context: RoleContext & { readonly pinnedModel?: string | null; readonly available: (model: string) => Promise<boolean> }): Promise<ResolvedRole & { readonly model: string; readonly reason: "pinned" | "role-first" }> {
  const resolved = resolveRole(context);
  if (context.pinnedModel) {
    if (!(await context.available(context.pinnedModel))) throw new Error("The pinned model is unavailable: " + context.pinnedModel);
    return { ...resolved, model: context.pinnedModel, reason: "pinned" };
  }
  for (const model of context.roles[resolved.role] ?? []) if (await context.available(model)) return { ...resolved, model, reason: "role-first" };
  throw new Error("No usable model for role " + resolved.role + ". Configure a callable model in that role's chain.");
}
