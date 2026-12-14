import { stripVTControlCharacters } from "node:util";
import { BuiltinCommandName, type UsageReport } from "@mermaide/protocol";
export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}
export function parseTerminalSubmission(text: string, commands: readonly string[] = BuiltinCommandName.options): { kind: "command"; command: string; arguments: string } | { kind: "prompt"; text: string } {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return { kind: "prompt", text: trimmed };
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed), name = match?.[1];
  if (!name || !/^[a-z][a-z0-9-]*$/.test(name) || !commands.includes(name)) throw new Error("Unknown slash command. Type / to see available commands.");
  return { kind: "command", command: name, arguments: match?.[2] ?? "" };
}
export function usageText(report: UsageReport): string {
  const cost = report.rows.reduce((total, row) => total + row.costUsd.total, 0);
  const incomplete = report.truncated || report.rows.some((row) => row.incompleteCalls > 0 || row.unpricedCalls > 0);
  return (incomplete ? "Usage at least $" : "Usage $") + cost.toFixed(4) + (incomplete ? " (incomplete)" : "");
}
