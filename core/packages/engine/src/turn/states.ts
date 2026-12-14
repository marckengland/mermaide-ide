import type { Session, TurnState } from "@mermaide/protocol";

/**
 * Allowed transitions (design: "Turn state machine and crash safety").
 * `calling_model` and `running_tools` may also transition to themselves: recovery re-enters
 * them after a restart, and a max-tokens nudge or a compaction starts another model step.
 */
const TRANSITIONS: { readonly [S in TurnState]: readonly TurnState[] } = {
  queued: ["preparing", "failed", "interrupted"],
  // preparing → running_tools finishes a step whose tool calls were cut off (resume after a crash).
  preparing: ["calling_model", "running_tools", "failed", "interrupted"],
  calling_model: ["calling_model", "running_tools", "completed", "awaiting_review", "failed", "interrupted"],
  running_tools: ["running_tools", "calling_model", "awaiting_user", "failed", "interrupted"],
  awaiting_user: ["running_tools", "interrupted"],
  awaiting_review: ["completed"],
  completed: [],
  failed: [],
  interrupted: ["preparing"],
};

export const canTransition = (from: TurnState, to: TurnState): boolean => TRANSITIONS[from].includes(to);

/** States in which nothing runs: the turn is finished or waiting on a person. */
export const isSettled = (state: TurnState): boolean =>
  state === "completed" || state === "failed" || state === "interrupted" || state === "awaiting_user" || state === "awaiting_review";

/** States in which the turn holds its session: later turns in the same session wait behind it. */
export const holdsSession = (state: TurnState): boolean => !(state === "completed" || state === "failed" || state === "interrupted");

export function sessionStatusFor(state: TurnState): Session["status"] {
  switch (state) {
    case "queued":
    case "preparing":
    case "calling_model":
    case "running_tools":
      return "working";
    case "awaiting_user":
      return "awaiting_user";
    case "awaiting_review":
      return "awaiting_review";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}
