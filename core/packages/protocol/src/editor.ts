import { z } from "zod";
import { ModelRef } from "./schemas.ts";

/** Core owns the staged-diff read and admission; callers only select a workspace repository. */
export const GenerateCommitMessage = z.object({ repository: z.string().min(1).max(4096) }).strict();
export type GenerateCommitMessage = z.infer<typeof GenerateCommitMessage>;
export const CommitMessageResult = z.object({ message: z.string().trim().min(1).max(10000), model: ModelRef }).strict();
export type CommitMessageResult = z.infer<typeof CommitMessageResult>;
export const WorkspaceLink = z.object({ href: z.string().min(1).max(4096) }).strict();
export type WorkspaceLink = z.infer<typeof WorkspaceLink>;
