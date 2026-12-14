import { z } from "zod";
export const JobId = z.string().min(1).max(160).regex(/^[A-Za-z0-9:_-]+$/);
export const JobParams = z.object({ id: JobId });
export const JobMetadata = z.object({
  id: JobId, kind: z.enum(["turn","subagent","spec","scheduled","monitor"]),
  status: z.enum(["queued","running","waiting","completed","failed","cancelled","blocked"]),
  attempts: z.number().int().nonnegative(), createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
}).strict();
export const JobControl = z.object({ paused: z.boolean(), ready: z.boolean() }).strict();
export const PutJobControl = z.object({ paused: z.boolean() }).strict();
export const JobList = z.object({ jobs: z.array(JobMetadata).max(500), control: JobControl }).strict();
export type JobList = z.infer<typeof JobList>;
export const JobCancelled = z.object({ cancelled: z.boolean() }).strict();
