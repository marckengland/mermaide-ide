// Where project setup's drafts go (R4.6, `/init`). Each document has one target in the
// workspace: Mermaide's own `.mermaide/steering/<name>.md` when it's there (or when nothing is),
// else the steering file a connector reads in place (`.kiro/steering/<name>.md`), so an existing
// file is updated where it lives and the review diff shows the update instead of a new copy. The
// root AGENTS.md is the fourth. User-level steering (`~/.mermaide`, `~/.kiro`) is never a target.
import { existsSync } from "node:fs";
import path from "node:path";
import type { ConfigItem } from "@mermaide/config";
import { pathBelow } from "@mermaide/policy";
import type { ProjectSetupDocument, ProjectSetupTarget } from "@mermaide/protocol";

const STEERING: readonly Exclude<ProjectSetupDocument, "agents">[] = ["product", "tech", "structure"];

const relative = (workspace: string, file: string): string | undefined => pathBelow(workspace, file) || undefined;

/** The four targets, in order: product, tech, structure, then AGENTS.md. `items` is the config's effective list. */
export function projectSetupTargets(input: { readonly workspace: string; readonly items: readonly ConfigItem[] }): ProjectSetupTarget[] {
  const { workspace } = input;
  const targets = STEERING.map((document): ProjectSetupTarget => {
    const own = `.mermaide/steering/${document}.md`;
    if (existsSync(path.join(workspace, own))) return { document, path: own, exists: true, connector: null };
    const item = input.items.find((candidate) => candidate.kind === "steering" && candidate.id === `steering:${document}` && candidate.scope === "workspace" && candidate.overriddenBy === undefined && candidate.source.connector !== "mermaide");
    const inPlace = item ? relative(workspace, item.source.path) : undefined;
    if (item && inPlace && existsSync(item.source.path)) return { document, path: inPlace, exists: true, connector: item.source.connector };
    return { document, path: own, exists: false, connector: null };
  });
  return [...targets, { document: "agents", path: "AGENTS.md", exists: existsSync(path.join(workspace, "AGENTS.md")), connector: null }];
}
