// "Mermaide: Review Project Commands" (R3.5, task 5.4). design.md names no UI for confirming
// project.json, so this is the minimal surface: the Core's proposal (`GET /mermaide/v1/project`,
// detected from the manifests, each value with where it came from) is shown as a diff against
// what's there, and the user confirms it as shown, edits it first, or cancels. Only a confirm
// writes, through `PUT /mermaide/v1/project`, which checks the text against the schema, refuses
// a file that changed since this review (409), and records the confirmation outside the
// workspace. A cloned repo's project.json (R26) comes up here as unconfirmed: its commands are
// shown for review, and the verifier won't run them until they're confirmed. No VS Code APIs
// here: ui.ts supplies the diff, the prompt, and the editor.
import { ProjectState, SaveProjectResult } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

type T = (message: string, ...args: (string | number)[]) => string;
export type ReviewAnswer = "confirm" | "edit" | "cancel";

/** What's shown: the left side (the file now, or the detection), the text to confirm on the right, and the question. */
export interface ProjectReview {
  readonly state: ProjectState;
  readonly left: { readonly label: string; readonly text: string };
  readonly right: { readonly label: string; readonly text: string };
  readonly message: string;
  /** The files the detected commands came from, for the prompt. */
  readonly sources: readonly string[];
}

export interface ProjectReviewPorts {
  readonly call: CoreCall;
  /** Show the review; how the user answered. */
  review(review: ProjectReview): Promise<ReviewAnswer>;
  /** Let the user edit `text`; the edited text to confirm, or undefined when cancelled. */
  edit(text: string, problem: string | null): Promise<string | undefined>;
}

export type ProjectReviewOutcome =
  | { readonly kind: "saved"; readonly written: boolean; readonly path: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

/** The files the proposal's values came from, in order. */
function sourcesOf(state: ProjectState): string[] {
  const fields = new Set(Object.keys(state.detected.proposal));
  const files: string[] = [];
  for (const candidate of state.detected.candidates) {
    if (!fields.has(candidate.field) || state.detected.candidates.find((other) => other.field === candidate.field) !== candidate) continue;
    for (const evidence of candidate.evidence) if (!files.includes(evidence.file)) files.push(evidence.file);
  }
  return files;
}

/** What to show for a state: a new or unusable file gets the detection; an existing one is shown as it is. */
export function reviewOf(state: ProjectState, t: T): ProjectReview {
  const name = ".mermaide/project.json";
  const sources = sourcesOf(state);
  const from = sources.length > 0 ? t(" Detected from {0}.", sources.join(", ")) : t(" Nothing was detected, so only the version is filled in.");
  const current = state.current?.text ?? "";
  const detected = { label: t("Detected"), text: state.detected.text };
  const file = { label: name, text: current };
  switch (state.status) {
    case "missing":
      return { state, sources, left: { label: t("No file"), text: "" }, right: detected, message: t("Save these project commands to {0}?{1}", name, from) };
    case "invalid":
      return { state, sources, left: file, right: detected, message: t("{0} can't be used ({1}). Replace it with the detected commands?{2}", name, state.problems.join("; "), from) };
    case "unconfirmed":
      return { state, sources, left: detected, right: file, message: t("Confirm the commands in {0}? They haven't been confirmed on this machine, so the verifier won't run them until you do.", name) };
    case "changed":
      return { state, sources, left: detected, right: file, message: t("{0} changed since you confirmed it. Confirm its commands again?", name) };
    case "confirmed":
      return { state, sources, left: detected, right: file, message: t("{0} is confirmed. Confirm it again as it is, or edit it?", name) };
    default: {
      const _exhaustive: never = state.status;
      return _exhaustive;
    }
  }
}

export async function reviewProjectCommands(ports: ProjectReviewPorts, t: T): Promise<ProjectReviewOutcome> {
  const got = await ports.call("getProject", {});
  if (!got.ok) return { kind: "failed", message: got.error.message };
  const parsed = ProjectState.safeParse(got.value);
  if (!parsed.success) return { kind: "failed", message: parsed.error.message };
  const review = reviewOf(parsed.data, t);
  const answer = await ports.review(review);
  if (answer === "cancel") return { kind: "cancelled" };
  const baseSha256 = parsed.data.current?.sha256 ?? null;
  let text = review.right.text;
  let problem: string | null = null;
  // An edit that the Core refuses (not JSON, not the schema) goes back to the editor with why.
  for (let edits = 0; ; edits += 1) {
    if (answer === "edit") {
      const edited = await ports.edit(text, problem);
      if (edited === undefined) return { kind: "cancelled" };
      text = edited;
    }
    const saved = await ports.call("saveProject", { body: { text, baseSha256 } });
    if (saved.ok) {
      const result = SaveProjectResult.safeParse(saved.value);
      return result.success ? { kind: "saved", written: result.data.written, path: result.data.state.path } : { kind: "failed", message: result.error.message };
    }
    if (saved.error.status === 409) return { kind: "conflict", message: saved.error.message };
    if (saved.error.status !== 400 || answer !== "edit" || edits >= 4) return { kind: "failed", message: saved.error.message };
    problem = saved.error.message;
  }
}
