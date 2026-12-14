import { z } from "zod";
export const FinishCiRun = z.object({ id: z.string().regex(/^ci-run-[a-f0-9-]{36}$/) }).strict();
export const CiRunFinal = FinishCiRun.extend({ cost: z.object({ usd: z.number().nonnegative().nullable(), complete: z.boolean() }).strict(), denied: z.boolean() }).strict();
export type CiRunFinal = z.infer<typeof CiRunFinal>;
