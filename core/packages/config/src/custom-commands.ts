import path from "node:path";
import { CommandDefinition } from "@mermaide/protocol";
import type { ConfigItem, ConfigProblem } from "./model.ts";
import type { SafetyGate } from "./safety.ts";
import { checkData, parseConfig, splitFrontMatter } from "./validate.ts";

export interface CustomCommand {
  readonly name: string;
  readonly description: string;
  readonly template: string;
  readonly agent?: string;
  readonly role?: string;
  readonly model?: string;
  readonly argumentHint?: string;
  readonly source: ConfigItem;
  readonly identity: string;
}

/** Compile the approved content-addressed source, never a second read of the live file. */
export function compileCustomCommands(input: { items: readonly ConfigItem[]; safety: SafetyGate; reservedNames?: readonly string[] }): { commands: CustomCommand[]; problems: ConfigProblem[] } {
  const commands: CustomCommand[] = [], problems: ConfigProblem[] = [], names = new Set<string>();
  for (const item of input.items.filter(item => item.kind === "command")) {
    try {
      const text = input.safety.approvedText(item);
      if (text === undefined) throw new Error("The command source awaits exact-content review.");
      if (path.extname(item.source.path) !== ".md") throw new Error("Runtime commands require Markdown front matter and a prompt template body.");
      const normalized = text.replace(/^\uFEFF/, ""), data = parseConfig(normalized, { schema: "command", source: "front-matter", frontMatterRequired: true }) as Record<string, unknown>;
      const checked = checkData("command", data);
      if (!checked.ok) throw new Error(checked.issues.map(issue => `${issue.path}: ${issue.message}`).join("; "));
      const name = item.id.replace(/^command:/, "");
      if (!CommandDefinition.shape.name.safeParse(name).success) throw new Error("Command names must start with a lowercase letter, use lowercase letters, numbers and hyphens, and contain at most 200 characters.");
      if (input.reservedNames?.includes(name)) throw new Error(`The built-in command name ${name} is reserved.`);
      if (names.has(name)) throw new Error(`Ambiguous custom command name ${name}.`);
      const template = splitFrontMatter(normalized).body.trim();
      if (!template) throw new Error("The command prompt template cannot be empty.");
      if (template.length > 1_000_000) throw new Error("The command template exceeds the prompt size limit.");
      if (typeof data.description !== "string" || data.description.length > 2000) throw new Error("The command description exceeds the listing limit.");
      if (typeof data["argument-hint"] === "string" && data["argument-hint"].length > 1000) throw new Error("The argument hint exceeds the listing limit.");
      const identity = input.safety.approvedHash(item);
      if (!identity) throw new Error("The command source changed during compilation; review it again.");
      names.add(name);
      commands.push({ name, description: data.description, template, identity, source: item, ...(typeof data.agent === "string" ? { agent: data.agent } : {}), ...(typeof data.role === "string" ? { role: data.role } : {}), ...(typeof data.model === "string" ? { model: data.model } : {}), ...(typeof data["argument-hint"] === "string" ? { argumentHint: data["argument-hint"] } : {}) });
    } catch (error) { problems.push({ file: item.source.path, path: "", message: error instanceof Error ? error.message : "The custom command could not be compiled.", scope: item.scope, connector: item.source.connector }); }
  }
  return { commands, problems };
}

/** Literal replacement only; measure the expanded prompt before constructing it. */
export function expandCommandTemplate(template: string, args: string): string {
  const placeholder = "$ARGUMENTS";
  let count = 0, offset = 0;
  while ((offset = template.indexOf(placeholder, offset)) !== -1) { count++; offset += placeholder.length; }
  const length = template.length + count * (args.length - placeholder.length);
  if (!Number.isSafeInteger(length) || length > 1_000_000) throw new Error("The expanded command exceeds the prompt size limit.");
  return template.replaceAll(placeholder, () => args);
}
