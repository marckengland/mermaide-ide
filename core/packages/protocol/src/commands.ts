import { z } from "zod";
import { CreateSessionRequest, SessionMode, Session, SessionExport, SessionId, Turn } from "./schemas.ts";

export const BuiltinCommandName = z.enum(["spec", "plan", "bugfix", "compact", "rewind", "new", "model", "agent", "goal", "context", "usage", "init", "review", "mcp", "export"]);
export type BuiltinCommandName = z.infer<typeof BuiltinCommandName>;
export const CommandDefinition = z.object({ name: z.string().regex(/^[a-z][a-z0-9.-]*$/).max(200), description: z.string().min(1).max(2000), source: z.string().min(1).max(4000), usage: z.string().min(1).max(2000), requiresSession: z.boolean() }).strict();
export type CommandDefinition = z.infer<typeof CommandDefinition>;
export const CommandList = z.object({ commands: z.array(CommandDefinition).max(10_000) }).strict().meta({ id: "CommandList" });
export type CommandList = z.infer<typeof CommandList>;
export const CommandSelection = z.object({ agent: CreateSessionRequest.shape.agent, model: CreateSessionRequest.shape.model, effort: CreateSessionRequest.shape.effort, mode: SessionMode.optional() }).strict();
export type CommandSelection = z.infer<typeof CommandSelection>;
export const CommandInvocation = z.object({ command: z.string().regex(/^[a-z][a-z0-9.-]*$/).max(200), arguments: z.string().max(100_000).default(""), selection: CommandSelection.optional(), operationKey: z.string().min(1).max(200).optional() }).strict().meta({ id: "CommandInvocation" });
export type CommandInvocation = z.input<typeof CommandInvocation>;
export const CommandRequest = CommandInvocation.extend({ sessionId: SessionId.optional() }).strict().meta({ id: "CommandRequest" });
export type CommandRequest = z.input<typeof CommandRequest>;
export const CommandOutput = z.object({ kind: z.literal("output"), text: z.string().max(1_000_000), format: z.enum(["text", "markdown", "json"]) }).strict();
export type CommandOutput = z.infer<typeof CommandOutput>;
export const CommandResult = z.discriminatedUnion("kind", [
  CommandOutput,
  z.object({ kind: z.literal("session"), session: Session, turn: Turn.nullable() }).strict(),
  z.object({ kind: z.literal("turn"), turn: Turn }).strict(),
  z.object({ kind: z.literal("export"), export: SessionExport }).strict(),
]).meta({ id: "CommandResult" });
export type CommandResult = z.infer<typeof CommandResult>;
