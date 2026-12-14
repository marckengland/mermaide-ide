import type { ContentPart, Session, SessionExport, StoredPart, Turn } from "@mermaide/protocol";
import type { StoredMessageRecord, ToolCallRecord } from "@mermaide/storage";
import { base64Bytes } from "./turn/turn-engine.ts";

/** Stored content without image data or reference text, for clients that rebuild a chat. */
export function toStoredParts(content: readonly ContentPart[]): StoredPart[] {
  return content.map((part): StoredPart => {
    switch (part.type) {
      case "text":
        return part.steerId === undefined ? { type: "text", text: part.text } : { type: "text", text: part.text, steerId: part.steerId };
      case "reasoning":
        return { type: "reasoning", text: part.text };
      case "reference":
        return { type: "reference", kind: part.kind, label: part.label, source: part.source, ...(part.truncated === undefined ? {} : { truncated: part.truncated }) };
      case "image":
        return { type: "image", name: part.name, mediaType: part.mediaType, bytes: base64Bytes(part.data) };
      case "tool-call":
        return { type: "tool-call", callId: part.callId, name: part.name };
      case "tool-result":
        return { type: "tool-result", callId: part.callId, isError: part.isError };
      default: {
        const _exhaustive: never = part;
        return _exhaustive;
      }
    }
  });
}

/** A file name the IDE's save dialog accepts: letters, digits, `.`, `_`, and `-`. */
export function exportFilename(title: string, createdAt: string, extension: "md" | "json"): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 60);
  return `mermaide-${slug || "session"}-${createdAt.slice(0, 10)}.${extension}`;
}

const kib = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`);

/** Quote each line of `text` as Markdown. */
const quote = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

/** A fence longer than any backtick run inside `text`, so the content can't close it. */
function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(longest + 1);
}

interface ExportInput {
  readonly session: Session;
  readonly turns: readonly Turn[];
  readonly messages: readonly StoredMessageRecord[];
  readonly toolCalls: (turnId: Turn["id"]) => readonly ToolCallRecord[];
  readonly format: "markdown" | "json";
  readonly now?: string;
}

/**
 * A session as Markdown or JSON (R2.11). Markdown is for reading: prompts, references,
 * thinking (collapsed), replies, tool calls by name and result, and steering messages, turn by
 * turn. JSON keeps every stored message, tool output included. Image data is never exported;
 * each image is listed by name and size.
 */
export function exportSession(input: ExportInput): SessionExport {
  const { session, turns, messages, format } = input;
  if (format === "json") {
    const document = {
      format: "mermaide-session",
      version: 1,
      exportedAt: input.now ?? new Date().toISOString(),
      session,
      turns,
      messages: messages.map((record) => ({
        turnId: record.turnId,
        ordinal: record.ordinal,
        role: record.message.role,
        createdAt: record.createdAt,
        content: record.message.content.map((part) => (part.type === "image" ? { type: "image", name: part.name, mediaType: part.mediaType, bytes: base64Bytes(part.data) } : part)),
      })),
    };
    return { filename: exportFilename(session.title, session.createdAt, "json"), mediaType: "application/json", content: `${JSON.stringify(document, null, 2)}\n` };
  }

  const out: string[] = [`# ${session.title.replace(/\n/g, " ")}`, ""];
  out.push(`- Session: \`${session.id}\``, `- Created: ${session.createdAt}`, `- Mode: ${session.mode}`, `- Agent: ${session.agent}`, `- Model: ${session.model ?? "default role"}${session.effort ? ` (effort: ${session.effort})` : ""}`, "");
  for (const turn of turns) {
    const own = messages.filter((record) => record.turnId === turn.id);
    const calls = new Map(input.toolCalls(turn.id).map((call) => [call.providerCallId, call]));
    out.push(`## You`, "", turn.prompt, "");
    for (const reference of turn.references) out.push(`> ${reference.label} (\`${reference.source}\`)${reference.truncated ? ", cut to fit" : ""}`);
    for (const image of turn.images) out.push(`> Image: ${image.name} (${image.mediaType}, ${kib(image.bytes)})`);
    if (turn.references.length + turn.images.length > 0) out.push("");
    out.push(`## Mermaide${turn.agent === session.agent ? "" : ` (${turn.agent})`}`, "");
    for (const record of own) {
      const { role, content } = record.message;
      content.forEach((part, index) => {
        switch (part.type) {
          case "text":
            // The prompt is written above; engine notes (nudges, interrupt markers) aren't the user's words.
            if (role === "assistant") out.push(part.text, "");
            else if (part.steerId !== undefined) out.push(quote(`**You, while it worked:** ${part.text}`), "");
            break;
          case "reasoning": {
            // Redacted thinking has no text to show.
            if (!part.text) break;
            const marks = fence(part.text);
            out.push("<details><summary>Thinking</summary>", "", `${marks}text`, part.text, marks, "", "</details>", "");
            break;
          }
          case "tool-call": {
            const call = calls.get(part.callId);
            out.push(`- Tool \`${part.name}\`: ${call?.status ?? "pending"}`);
            if (index === content.length - 1) out.push("");
            break;
          }
          case "reference":
          case "image":
          case "tool-result":
            break;
          default: {
            const _exhaustive: never = part;
            return _exhaustive;
          }
        }
      });
    }
    for (const steer of turn.steers) if (steer.status !== "injected") out.push(quote(`**You, while it worked (${steer.status === "dropped" ? "not delivered" : "waiting"}):** ${steer.text}`), "");
    if (turn.error) out.push(quote(`**${turn.state === "failed" ? "Failed" : "Stopped"}:** ${turn.error}`), "");
  }
  return { filename: exportFilename(session.title, session.createdAt, "md"), mediaType: "text/markdown", content: `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n` };
}
