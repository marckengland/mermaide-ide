// node-pty, loaded on first use (design: Efficiency). The Core uses its own pinned node-pty
// (design: "PTY: node-pty 1.1.0"), not the Code-OSS tree's 1.2.0 beta: the Core also runs
// headless, outside the IDE. node-pty 1.1.0's npm tarball ships `spawn-helper` without its
// executable bit on macOS (every spawn then fails with "posix_spawnp failed"), so it's fixed
// here before the first spawn; the bundled Core ships it as 0755.
import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export type PtyModule = typeof import("node-pty");
export type Pty = import("node-pty").IPty;

let loaded: PtyModule | undefined;

/** The folders node-pty loads its native files from, in its own order. */
export function ptyNativeDirs(packageDir: string): string[] {
  return ["build/Release", "build/Debug", `prebuilds/${process.platform}-${process.arch}`].map((dir) => path.join(packageDir, dir));
}

export function loadPty(): PtyModule {
  if (loaded) return loaded;
  const require = createRequire(import.meta.url);
  const packageDir = path.dirname(require.resolve("node-pty/package.json"));
  if (process.platform !== "win32") {
    for (const dir of ptyNativeDirs(packageDir)) {
      const helper = path.join(dir, "spawn-helper");
      if (!existsSync(helper)) continue;
      try {
        accessSync(helper, constants.X_OK);
      } catch {
        chmodSync(helper, 0o755);
      }
    }
  }
  // node-pty is CommonJS with a native addon: required, not bundled.
  loaded = require("node-pty") as PtyModule;
  return loaded;
}
