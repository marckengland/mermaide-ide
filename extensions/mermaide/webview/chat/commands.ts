import type { CommandDefinition } from "@mermaide/protocol";

/** A slash command is the leading token, never a slash embedded in a prompt or path. */
export function commandTrigger(text: string, caret: number): { readonly start: number; readonly query: string } | undefined {
  const match = /^(\s*)\/([a-z0-9.-]*)$/i.exec(text.slice(0, caret));
  return match ? { start: match[1]!.length, query: match[2]!.toLowerCase() } : undefined;
}
export function commandChoices(commands: readonly CommandDefinition[], query: string): readonly CommandDefinition[] {
  const filter = query.toLowerCase();
  return commands.filter((command) => command.name.startsWith(filter) || command.description.toLowerCase().includes(filter));
}
export function completeCommand(text: string, trigger: { readonly start: number; readonly query: string }, caret: number, name: string): string {
  const rest = text.slice(caret);
  return `${text.slice(0, trigger.start)}/${name}${/^\s/.test(rest) ? "" : " "}${rest}`;
}
