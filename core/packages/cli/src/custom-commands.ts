import { createHash } from "node:crypto";
import { compileCustomCommands, expandCommandTemplate, type ConfigItem, type SafetyGate } from "@mermaide/config";
import type { CommandsPort, Engine } from "@mermaide/engine";
import { BuiltinCommandName, err, ok } from "@mermaide/protocol";

/** Uses current reviewed sources; the shared dispatcher owns retry/result caching. */
export function createCustomCommands(options: {
  readonly engine: Engine;
  readonly safety: SafetyGate;
  readonly items: () => readonly ConfigItem[];
  readonly roleAvailable: (role: string) => boolean;
  readonly modelAvailable: (model: string) => boolean;
}): CommandsPort {
  const definitions = () => compileCustomCommands({ items: options.items(), safety: options.safety, reservedNames: BuiltinCommandName.options }).commands;
  return {
    list: () => definitions().map(command => ({ name: command.name, description: command.description, source: `${command.source.scope} (${command.source.source.connector})`, usage: `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : " [arguments]"}`, requiresSession: false })),
    async execute(sessionId, request) {
      const command = definitions().find(command => command.name === request.command);
      if (!command) return err({ kind: "invalid_input", message: `No reviewed command named /${request.command}.` });
      let prompt: string;
      try { prompt = expandCommandTemplate(command.template, request.arguments ?? ""); }
      catch (error) { return err({ kind: "invalid_input", message: error instanceof Error ? error.message : "The command template is invalid." }); }
      if (!prompt.trim()) return err({ kind: "invalid_input", message: "The expanded command prompt cannot be empty." });
      const found = sessionId === null ? null : options.engine.getSession(sessionId);
      if (found && !found.ok) return found;
      const current = found?.ok ? found.value : undefined;
      const selection = request.selection ?? {}, agent = command.agent ?? selection.agent ?? current?.agent ?? "build";
      const pin = selection.model === undefined ? current?.model : selection.model;
      const model = pin ?? command.model ?? (selection.model === null ? null : undefined);
      if (!options.engine.listAgents().some(candidate => candidate.name === agent)) return err({ kind: "invalid_input", message: `No reviewed agent named ${agent}.` });
      if (command.role !== undefined && !options.roleAvailable(command.role)) return err({ kind: "invalid_input", message: `The command role ${command.role} is not configured.` });
      if (model !== undefined && model !== null && !options.modelAvailable(model)) return err({ kind: "invalid_input", message: `The command model ${model} is not configured.` });
      // Hash-check again after resolving metadata; never submit changed source bytes.
      if (options.safety.approvedHash(command.source) !== command.identity) return err({ kind: "invalid_input", message: "The command source changed; review it again." });
      const owner = current ? ok(current) : options.engine.createSession(selection);
      if (!owner.ok) return owner;
      const submitted = options.engine.turns.submit(owner.value.id, { prompt, agent, ...(command.role === undefined ? {} : { role: command.role }), ...(model === undefined ? {} : { model }), ...(selection.effort === undefined ? {} : { effort: selection.effort }), ...(request.operationKey === undefined ? {} : { operationKey: `command:${createHash("sha256").update(request.operationKey).digest("hex")}` }) });
      return submitted.ok ? ok({ kind: "session", session: owner.value, turn: submitted.value }) : submitted;
    },
  };
}
