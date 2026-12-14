import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WorkspaceLink } from "@mermaide/protocol";
import { checkExclusion } from "../chat/exclusion.ts";
import type { CallResult, CoreCall } from "../chat/store.ts";

export interface EditorSource { readonly file: string; readonly startLine: number; readonly endLine: number }
const inside = (root: string, file: string) => { const relative = path.relative(root, file); return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };

/** Only existing, admitted workspace files can cross from Markdown into the native editor. */
export class WorkspaceNavigator {
  constructor(readonly options: { readonly workspace: string; readonly call: CoreCall; readonly open: (source: EditorSource) => Promise<void> }) {}
  async open(raw: unknown): Promise<CallResult> {
    try {
      const { href } = WorkspaceLink.parse(raw);
      const match = /^(.*?)(?:#L?(\d+)(?:-L?(\d+))?)?$/.exec(href);
      if (!match) throw new Error("This link has an unsupported source range.");
      const target = match[1] ?? "";
      const startLine = Number(match[2] ?? 1); const endLine = Number(match[3] ?? startLine);
      if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine || /[\0?#]/.test(target)) throw new Error("This link has an invalid source range.");
      let file: string;
      if (/^file:/i.test(target)) file = fileURLToPath(target);
      else {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) throw new Error("Only workspace file links can open in the editor.");
        file = decodeURIComponent(target);
      }
      const root = await realpath(this.options.workspace); const absolute = path.resolve(root, file);
      if (!inside(root, absolute)) throw new Error("The source is outside this workspace.");
      const canonical = await realpath(absolute);
      if (!inside(root, canonical) || !(await stat(canonical)).isFile()) throw new Error("The source is outside this workspace or is not a file.");
      for (const candidate of new Set([absolute, canonical])) {
        const [status] = await checkExclusion(this.options.call, [candidate]);
        if (!status || status.excluded !== null) throw new Error("The source is excluded.");
      }
      if (await realpath(absolute) !== canonical) throw new Error("The source changed. Open the link again.");
      await this.options.open({ file: canonical, startLine, endLine });
      return { ok: true, value: null };
    } catch (error) { return { ok: false, error: { status: 409, code: "conflict", message: error instanceof Error ? error.message : "The workspace link could not be opened." } }; }
  }
}
