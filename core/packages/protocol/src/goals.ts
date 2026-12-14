import { z } from "zod";
import { SessionId, TurnId } from "./schemas.ts";

export const SESSION_GOAL_EVENT = "session.goal";
/** Runtime state only; a Core restart requires an explicit new goal. */
export const SessionGoal = z.object({
  sessionId: SessionId,
  objective: z.string().min(1).max(100_000),
  status: z.enum(["running", "waiting", "evaluating", "met", "stopped", "blocked", "limit"]),
  turns: z.number().int().min(0).max(30),
  reason: z.string().max(4000),
  turnId: TurnId.nullable(),
}).strict();
export type SessionGoal = z.infer<typeof SessionGoal>;
export const SessionGoalStatus = z.object({ goal: SessionGoal.nullable() }).strict();
