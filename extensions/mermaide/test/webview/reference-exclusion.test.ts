// Task 4.8: #File and #Folder against a real Core's exclusion check (R38). Excluded files
// (.mermaideignore, connector files) are never attached, #Folder leaves out excluded and
// .gitignore'd entries, and a Core that can't answer attaches nothing.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { RouteId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { checkExclusion, ExclusionCheckError, listFolder } from "../../src/chat/exclusion.ts";
import type { CoreCall } from "../../src/chat/store.ts";
import { startCore, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const FILES = {
  ".mermaideignore": "secrets/\n*.pem\n",
  ".cursorignore": "notes/private.md\n",
  ".gitignore": "dist/\n",
  "secrets/key.txt": "k",
  "certs/site.pem": "p",
  "certs/readme.md": "r",
  "notes/private.md": "x",
  "notes/public.md": "y",
  "dist/out.js": "d",
  "src/a.ts": "a",
};

async function live(): Promise<{ call: CoreCall; workspace: string }> {
  const core = await startCore(cleanups, { replies: [], files: FILES });
  return { call: (route: RouteId, request) => core.bridge.call(route, request), workspace: core.workspace };
}

describe("reference exclusion (R38)", () => {
  it("the Core says which files are excluded and which #Folder leaves out", async () => {
    const { call, workspace } = await live();
    const statuses = await checkExclusion(call, ["secrets/key.txt", "certs/site.pem", "notes/private.md", "dist/out.js", "src/a.ts"].map((file) => join(workspace, file)));
    expect(statuses).toEqual([
      { excluded: "excluded by .mermaideignore", ignored: true },
      { excluded: "excluded by .mermaideignore", ignored: true },
      { excluded: "excluded by .cursorignore", ignored: true },
      // .gitignore'd: left out of #Folder, but a #File may still attach it.
      { excluded: null, ignored: true },
      { excluded: null, ignored: false },
    ]);
  });

  it("#Folder skips excluded and ignored entries and doesn't walk into them", async () => {
    const { call, workspace } = await live();
    const listing = await listFolder({
      call,
      root: workspace,
      heading: "ws/",
      readDirectory: async (folder) => (await readdir(folder, { withFileTypes: true })).map((entry) => ({ name: entry.name, directory: entry.isDirectory() })),
      join,
      maxEntries: 500,
      maxDepth: 4,
      skipped: new Set([".git"]),
    });
    expect(listing.lines).toEqual(["ws/", "  certs/", "    readme.md", "  notes/", "    public.md", "  src/", "    a.ts", "  .cursorignore", "  .gitignore", "  .mermaideignore"]);
    // secrets/, dist/, certs/site.pem, notes/private.md.
    expect(listing.left).toBe(4);
  });

  it("fails closed when the Core can't answer", async () => {
    const failing: CoreCall = () => Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: "The Core isn't running." } });
    await expect(checkExclusion(failing, ["/any/file"])).rejects.toBeInstanceOf(ExclusionCheckError);
    await expect(listFolder({ call: failing, root: "/tmp", heading: "tmp/", readDirectory: () => Promise.resolve([{ name: "a", directory: false }]), join, maxEntries: 10, maxDepth: 1, skipped: new Set() })).rejects.toBeInstanceOf(ExclusionCheckError);
  });
});
