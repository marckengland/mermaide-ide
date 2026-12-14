// Task 4.2: the AGENTS.md chain (R4.4, design: "Steering and AGENTS.md"). The root file is always
// in the chain; for each file in the turn's file set, the closest AGENTS.md above its folder is
// added, and nearer files come later so they take precedence.
import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentsMdConnector, agentsMdChain, ConfigService } from "../src/index.ts";
import { tempDirs, writeTree, type Dirs } from "./support.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(): Dirs {
  const dirs = tempDirs();
  cleanups.push(() => rmSync(dirs.root, { recursive: true, force: true }));
  writeTree(dirs.workspace, {
    "AGENTS.md": "# Root rules\n",
    "packages/AGENTS.md": "# Packages rules\n",
    "packages/api/AGENTS.md": "# API rules\n",
    "packages/api/src/server.ts": "",
    "packages/web/src/app.ts": "",
    "docs/guide.md": "",
    "node_modules/dep/AGENTS.md": "# Not ours\n",
    ".git/AGENTS.md": "# Not ours\n",
  });
  writeTree(dirs.home, { "AGENTS.md": "# My rules\n", "projects/other/AGENTS.md": "# Not walked\n" });
  return dirs;
}

const compile = (dirs: Dirs) => new ConfigService({ workspace: dirs.workspace, userConfigDir: dirs.userDir, home: dirs.home, connectors: [new AgentsMdConnector()] }).compile();
const paths = (items: readonly { readonly source: { readonly path: string } }[], dirs: Dirs) => items.map((item) => path.relative(dirs.root, item.source.path));

describe("the AGENTS.md chain", () => {
  it("loads every workspace AGENTS.md as instructions with its scope and path, and only ~/AGENTS.md for the user", async () => {
    const dirs = fixture();
    const config = await compile(dirs);
    const items = config.effective.filter((item) => item.kind === "instructions");
    expect(items.map((item) => [item.id, item.scope, path.relative(dirs.root, item.source.path), item.data])).toEqual([
      ["instructions:AGENTS.md", "workspace", path.join("workspace", "AGENTS.md"), { dir: "", depth: 0 }],
      ["instructions:packages/AGENTS.md", "workspace", path.join("workspace", "packages", "AGENTS.md"), { dir: "packages", depth: 1 }],
      ["instructions:packages/api/AGENTS.md", "workspace", path.join("workspace", "packages", "api", "AGENTS.md"), { dir: "packages/api", depth: 2 }],
      ["instructions:~/AGENTS.md", "user", path.join("home", "AGENTS.md"), { dir: "", depth: 0 }],
    ]);
    expect(items.every((item) => item.source.connector === "agents-md")).toBe(true);
  });

  it("puts the closest AGENTS.md last, so it wins, after the root's", async () => {
    const dirs = fixture();
    const { effective } = await compile(dirs);
    const chain = (files: string[]) => paths(agentsMdChain({ items: effective, workspace: dirs.workspace, files }), dirs);
    // The closest file above packages/api/src is packages/api/AGENTS.md; packages/AGENTS.md isn't the closest, so it's left out.
    expect(chain(["packages/api/src/server.ts"])).toEqual([path.join("home", "AGENTS.md"), path.join("workspace", "AGENTS.md"), path.join("workspace", "packages", "api", "AGENTS.md")]);
    // packages/web has none of its own: packages/AGENTS.md is the closest.
    expect(chain(["packages/web/src/app.ts"])).toEqual([path.join("home", "AGENTS.md"), path.join("workspace", "AGENTS.md"), path.join("workspace", "packages", "AGENTS.md")]);
    // Several files: each one's closest file, farthest first; absolute paths work too.
    expect(chain([path.join(dirs.workspace, "packages", "api", "src", "server.ts"), "packages/web/src/app.ts", "docs/guide.md"])).toEqual([
      path.join("home", "AGENTS.md"),
      path.join("workspace", "AGENTS.md"),
      path.join("workspace", "packages", "AGENTS.md"),
      path.join("workspace", "packages", "api", "AGENTS.md"),
    ]);
    // With no files, and for files outside the workspace, the root file is always there.
    expect(chain([])).toEqual([path.join("home", "AGENTS.md"), path.join("workspace", "AGENTS.md")]);
    expect(chain([path.join(dirs.home, "elsewhere.ts")])).toEqual([path.join("home", "AGENTS.md"), path.join("workspace", "AGENTS.md")]);
  });

  it("can be turned off in connectors.yaml, and only supports off and read in place", async () => {
    const dirs = fixture();
    writeTree(path.join(dirs.workspace, ".mermaide"), { "connectors.yaml": "version: 1\nconnectors:\n  agents-md: { mode: off }\n" });
    const config = await compile(dirs);
    expect(config.effective.filter((item) => item.kind === "instructions")).toEqual([]);
    expect(new AgentsMdConnector().modes).toEqual(["off", "read"]);
  });
});
