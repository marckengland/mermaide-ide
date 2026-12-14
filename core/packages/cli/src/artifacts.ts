import { SaveArtifact, ArtifactId } from "@mermaide/protocol";
import { z } from "zod";
import type { Tool } from "@mermaide/engine";
import type { ArtifactStore } from "@mermaide/storage";

const Args = z.object({ action: z.enum(["save", "read", "list"]), id: ArtifactId.optional(), kind: SaveArtifact.shape.kind.optional(), title: SaveArtifact.shape.title.optional(), content: SaveArtifact.shape.content.optional(), language: SaveArtifact.shape.language }).strict();
export function artifactTool(store: ArtifactStore, emit: (event: { type: "session.artifacts"; data: { sessionId: string } }) => void): Tool {
  return {
    name: "artifact", description: "Save durable session documents (Markdown), diagrams (Mermaid), code, or PNG images (canonical base64). Read or list earlier artifacts by ID. No workspace files are written and previews never execute code.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["save", "read", "list"] }, id: { type: "string" }, kind: { type: "string", enum: ["document", "diagram", "code", "image"] }, title: { type: "string", maxLength: 200 }, content: { type: "string" }, language: { type: "string" } }, required: ["action"], additionalProperties: false },
    effect: "read-only", timeoutMs: 5000, permissions: () => [],
    run: async (input, context) => {
      const parsed = Args.safeParse(input); if (!parsed.success) return { output: "Invalid artifact request. Use save with kind/title/content, read with id, or list. Session and turn come from the calling context.", isError: true };
      try {
        const args = parsed.data;
        if (args.action === "list") return { output: JSON.stringify({ artifacts: store.list(context.sessionId) }) };
        if (args.action === "read") {
          const value = args.id ? store.get(context.sessionId, args.id) : undefined;
          if (!value) return { output: "No such artifact in this session.", isError: true };
          return { output: JSON.stringify(value.artifact.kind === "image" ? { artifact: value.artifact, note: "The PNG is available in the session artifact preview." } : value) };
        }
        const request = SaveArtifact.safeParse({ kind: args.kind, title: args.title, content: args.content, ...(args.language ? { language: args.language } : {}), turnId: context.turnId, operationKey: context.idempotencyKey });
        if (!request.success) return { output: "Saving needs a valid kind, title and bounded content. Only code has a language.", isError: true };
        const artifact = store.save(context.sessionId, request.data);
        emit({ type: "session.artifacts", data: { sessionId: context.sessionId } }); return { output: JSON.stringify({ artifact }) };
      } catch (error) { return { output: error instanceof Error ? error.message : "Artifact storage is unavailable.", isError: true }; }
    },
  };
}
