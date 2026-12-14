// Project setup (`/init`, R4.6). A Supervised session runs the project-setup agent, which studies
// the codebase with read-only tools and writes four drafts: `product.md`, `tech.md`, and
// `structure.md` steering, and the root `AGENTS.md`. Review is task 3.5's change review: the turn
// is checkpointed before its first write, and in Supervised mode it stops in `awaiting_review`
// with a hunk per change, accepted or rejected in the Changes view and the diff editor. The
// session's allowance (`SessionWriteAllowances`) lets exactly those four files be written without
// a permission card on top; any other write goes through the policy as usual.
import type { ProjectSetupTarget } from "@mermaide/protocol";

/** What each document is, for the first message. */
const DOCUMENTS: Readonly<Record<ProjectSetupTarget["document"], string>> = {
  product: "product.md steering: the product, its users, and its features",
  tech: "tech.md steering: the stack, the commands, and the constraints",
  structure: "structure.md steering: the layout and where things go",
  agents: "AGENTS.md: operational instructions for coding agents",
};

const state = (target: ProjectSetupTarget): string => {
  if (!target.exists) return "new: create it";
  return target.connector ? `exists, read through the ${target.connector} connector: read it, then update it in place` : "exists: read it, then update it in place";
};

/** The setup turn's prompt: the four targets, each with where it goes and whether it's there. */
export function projectSetupPrompt(targets: readonly ProjectSetupTarget[]): string {
  const lines = targets.map((target) => `- ${DOCUMENTS[target.document]} → \`${target.path}\` (${state(target)})`);
  return [
    "/init: set up this project. Study the codebase, then draft its steering and AGENTS.md.",
    "",
    "Write exactly these files, each once:",
    ...lines,
    "",
    "Every draft goes to review as a diff before it's kept.",
  ].join("\n");
}
