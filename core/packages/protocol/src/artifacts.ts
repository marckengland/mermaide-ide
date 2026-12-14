import { z } from "zod";
import { OperationKey, SessionId, TurnId } from "./schemas.ts";

export const MAX_ARTIFACT_TEXT_BYTES = 256 * 1024;
export const MAX_ARTIFACT_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ARTIFACT_ENCODED = Math.ceil(MAX_ARTIFACT_IMAGE_BYTES / 3) * 4;
export const ArtifactId = z.string().regex(/^art_[a-f0-9]{32}$/);
export const ArtifactKind = z.enum(["document", "diagram", "code", "image"]);
export const SaveArtifact = z.object({
  kind: ArtifactKind, title: z.string().trim().min(1).max(200), content: z.string().min(1).max(MAX_ARTIFACT_ENCODED),
  language: z.string().regex(/^[A-Za-z0-9_+-]{1,40}$/).optional(), turnId: TurnId.optional(), operationKey: OperationKey,
}).strict().refine(value => value.kind === "code" || value.language === undefined, "Only code artifacts have a language.").meta({ id: "SaveArtifact" });
export type SaveArtifact = z.infer<typeof SaveArtifact>;
export const Artifact = z.object({
  id: ArtifactId, sessionId: SessionId, turnId: TurnId.nullable(), kind: ArtifactKind,
  title: z.string().min(1).max(1000), mediaType: z.enum(["text/markdown", "text/vnd.mermaid", "text/plain", "image/png"]),
  language: z.string().max(40).nullable(), bytes: z.number().int().nonnegative().max(MAX_ARTIFACT_IMAGE_BYTES), sha256: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.iso.datetime(),
}).strict().meta({ id: "Artifact" });
export type Artifact = z.infer<typeof Artifact>;
export const ArtifactContent = z.object({ artifact: Artifact, content: z.string().max(MAX_ARTIFACT_ENCODED) }).strict().meta({ id: "ArtifactContent" });
export type ArtifactContent = z.infer<typeof ArtifactContent>;
export const ArtifactList = z.object({ artifacts: z.array(Artifact).max(100) }).strict();
export const ArtifactResult = z.object({ artifact: Artifact }).strict();
export const ArtifactParams = z.object({ id: SessionId, artifact: ArtifactId }).strict();
export const ArtifactOpen = z.object({ type: z.literal("artifact.open"), id: z.string().min(1).max(64), sessionId: SessionId, artifact: ArtifactId }).strict();
