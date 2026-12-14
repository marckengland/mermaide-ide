import type { DecisionPointId } from "@mermaide/protocol";

export interface DecisionPoint {
  readonly id: DecisionPointId;
  readonly title: string;
  readonly data: string;
  readonly fallback: string;
  readonly threshold: number;
  readonly statistic: "confidence" | "positiveProbability";
  readonly stateCap: number;
  readonly timeoutMs: number;
  readonly shadowOnly: boolean;
}
const point = (id: DecisionPointId, title: string, data: string, fallback: string, threshold: number, positive = false, stateCap = 16_000, shadowOnly = false): DecisionPoint => ({ id, title, data, fallback, threshold, statistic: positive ? "positiveProbability" : "confidence", stateCap, timeoutMs: 1000, shadowOnly });

export const decisionPoints: readonly DecisionPoint[] = [
  point("task_difficulty", "Task difficulty", "Task text and at most 2,000 characters of recent context", "Role chain order", 0.6),
  point("task_role", "Task role", "Task text and candidate file paths", "File globs, then the default role", 0.6),
  point("steer_or_queue", "Steer or queue", "New message and a short running-turn excerpt", "Queue the message", 0.7, false, 8000),
  point("skill_select", "Skill selection", "Message excerpt and eligible skill or pearl names and descriptions", "Description matching", 0.6),
  point("steering_auto", "Auto steering", "Message excerpt and steering description", "Include only when requested", 0.7, true, 8000),
  point("goal_met", "Goal completion", "Goal, latest reply, todo list, and verification results", "Continue within the goal limits", 0.85, true),
  point("loop_suspect", "Loop suspicion", "Recent tool-call signatures", "Deterministic loop detection", 0.9, true, 8000),
  point("escalation_hint", "Escalation hint", "Bounded recent turns", "Deterministic escalation triggers", 0.8, true),
  point("tool_risk", "Tool risk note", "Tool name, redacted arguments, and message excerpt", "Keep the policy result", 0.8),
  point("injection_flag", "Injection flag", "Untrusted text excerpt", "Rule-based scanning", 0.8, true, 8000),
  point("memory_keep", "Memory relevance", "Recall query and at most 20 entry excerpts", "Keep every close match", 0.5),
  point("correction_detect", "Correction detection", "User message and previous agent message", "Do not propose a lesson", 0.8, true),
  point("compaction_keep", "Compaction retention", "Tool inputs and output sizes; never tool output", "Keep the survival contract", 0.5, true, 8000, true),
  point("monitor_trigger", "Monitor trigger", "Bounded observed monitor output", "Use the monitor condition", 0.8, true, 8000),
  point("review_triage", "Review triage", "Review findings", "Show every finding without sorting", 0.6),
];

export function decisionPoint(id: DecisionPointId): DecisionPoint {
  const value = decisionPoints.find(item => item.id === id);
  if (!value) throw new Error("Unknown decision point");
  return value;
}
