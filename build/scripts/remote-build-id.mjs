// Bind desktop and remote-server compatibility to Mermaide inputs, not just Code-OSS.
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
export function remoteBuildId(root) {
  const files = new Set();
  const visit = path => {
    if (!existsSync(path)) return;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw Error("Remote build inputs must not be symlinks.");
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) {
      if (!["node_modules", "dist", "test", "tests", ".git"].includes(name)) visit(join(path, name));
    } else if (stat.isFile()) files.add(path);
  };
  for (const path of ["package.json", "package-lock.json", "core/build.mjs", "core/licenses", "prompts", "catalog", "build/patches", "build/scripts", "build/product.json", "build/upstream.json", "build/node.json", "extensions/mermaide/src", "extensions/mermaide/webview", "extensions/mermaide/l10n", "extensions/mermaide/package.json", "extensions/mermaide/package.nls.json", "extensions/mermaide/build.mjs", "extensions/mermaide/remote/package.json", "extensions/mermaide/remote/package.nls.json"]) visit(join(root, path));
  const packages = join(root, "core/packages");
  if (existsSync(packages)) for (const name of readdirSync(packages).sort()) { visit(join(packages, name, "src")); visit(join(packages, name, "package.json")); }
  const hash = createHash("sha256").update("mermaide-remote-build-v1\0");
  for (const file of [...files].sort()) hash.update(relative(root, file).split("\\").join("/")).update("\0").update(createHash("sha256").update(readFileSync(file)).digest());
  return hash.digest("hex");
}
