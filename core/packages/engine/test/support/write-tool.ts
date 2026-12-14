// Test support: a minimal `write` tool for the engine's own tests (checkpoints, review, rewind,
// permissions), which can't depend on @mermaide/tools. The Core registers the real `write` tool
// from @mermaide/tools (task 3.9).
import { realpathSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Tool } from "../../src/index.ts";

export const WRITE_TOOL_NAME = "write";

const WriteArgs = z.object({ path: z.string().min(1).max(4096), content: z.string().max(4 * 1024 * 1024) }).strict();

/** The nearest existing ancestor of `target`, resolved through symlinks. */
async function existingAncestor(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      return await realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) throw new Error("no existing parent folder");
      current = parent;
    }
  }
}

/** The `write` tool for one workspace. Paths are workspace-relative; nothing outside the workspace is written, through symlinks either. */
export function writeFileTool(workspace: string): Tool {
  const root = realpathSync.native(path.resolve(workspace));
  const inside = (candidate: string) => {
    const rel = path.relative(root, candidate);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  return {
    name: WRITE_TOOL_NAME,
    description: "Write a file in the workspace, replacing its content. The path is relative to the workspace root.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Workspace-relative path." }, content: { type: "string", description: "The file's new content." } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    effect: "idempotent",
    timeoutMs: 10_000,
    permissions(args) {
      const parsed = WriteArgs.safeParse(args);
      return parsed.success ? [{ kind: "write", target: parsed.data.path, cwd: root }] : undefined;
    },
    async run(args) {
      const parsed = WriteArgs.safeParse(args);
      if (!parsed.success) return { output: `The write tool needs {"path": "…", "content": "…"}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`, isError: true };
      const target = path.resolve(root, parsed.data.path);
      if (path.isAbsolute(parsed.data.path) || !inside(target)) return { output: "Refused: the path must be inside the workspace.", isError: true };
      // The folder the file lands in must resolve inside the workspace too (no symlinked escape).
      const ancestor = await existingAncestor(path.dirname(target));
      if (ancestor !== root && !inside(ancestor)) return { output: "Refused: the path must be inside the workspace.", isError: true };
      // A symlink would be written through: it must point inside the workspace as well.
      const resolved = await realpath(target).catch(() => undefined);
      if (resolved !== undefined && !inside(resolved)) return { output: "Refused: the path must be inside the workspace.", isError: true };
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, parsed.data.content);
      const rel = path.relative(root, target).replaceAll("\\", "/");
      return { output: `Wrote ${rel} (${Buffer.byteLength(parsed.data.content, "utf8")} bytes).`, editedFiles: [rel] };
    },
  };
}
