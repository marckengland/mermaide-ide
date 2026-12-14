// ripgrep for `grep` and `glob` (design: "Search: @vscode/ripgrep"). The binary comes from the
// @vscode/ripgrep platform package, which the bundled Core ships next to mermaide.mjs
// (build/scripts/bundle-core.mjs); MERMAIDE_RG points at another one. rg runs in the Core with
// arguments the tool builds (the pattern after `-e`, paths after `--`), never through a shell.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

let located: string | undefined;

/** The ripgrep binary: MERMAIDE_RG, else the @vscode/ripgrep package's. Throws with a clear message when there's none. */
export function ripgrepPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MERMAIDE_RG) return env.MERMAIDE_RG;
  if (located) return located;
  const require = createRequire(import.meta.url);
  const arch = process.arch;
  const name = process.platform === "win32" ? "rg.exe" : "rg";
  try {
    located = require.resolve(`@vscode/ripgrep-${process.platform}-${arch}/bin/${name}`);
  } catch {
    throw new Error(`ripgrep isn't installed for ${process.platform}-${arch} (@vscode/ripgrep-${process.platform}-${arch}); set MERMAIDE_RG to an rg binary.`);
  }
  if (!existsSync(located)) throw new Error(`ripgrep is missing at ${located}`);
  return located;
}

export interface RipgrepResult {
  /** 0: matches, 1: none, 2: an error (some files may still have matched). */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Output stopped at the byte cap. */
  readonly truncated: boolean;
}

/** Run rg with `args` in `cwd`, collecting at most `maxBytes` of stdout. */
export function runRipgrep(input: { readonly args: readonly string[]; readonly cwd: string; readonly signal: AbortSignal; readonly maxBytes?: number }): Promise<RipgrepResult> {
  const maxBytes = input.maxBytes ?? 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(ripgrepPath(), [...input.args], { cwd: input.cwd, signal: input.signal, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
    const out: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      size += chunk.length;
      out.push(chunk);
      if (size >= maxBytes) {
        truncated = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: truncated ? 0 : (code ?? 2), stdout: Buffer.concat(out).toString("utf8"), stderr, truncated }));
  });
}
