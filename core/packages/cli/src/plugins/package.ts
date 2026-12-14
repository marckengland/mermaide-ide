import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { InspectedPackage } from "../packages/format.ts";
export function privateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || typeof process.getuid === "function" && info.uid !== process.getuid()) throw Error("Plugin directory must be private and owned by this user.");
}
export const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
/** Only verified inventory bytes are materialized. Never extract an untrusted archive here. */
export function materialize(root: string, inspected: InspectedPackage, bootstrap: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (lstatSync(root).isSymbolicLink() || (lstatSync(root).mode & 0o077) !== 0) throw Error("Plugin root must be private and not a symlink.");
  const directory = realpathSync(mkdtempSync(path.join(root, "host-"))), pkg = path.join(directory, "package"), worker = path.join(directory, "worker.mjs");
  mkdirSync(pkg, { mode: 0o700 });
  try {
    for (const file of inspected.files) { const target = path.join(pkg, file.path); mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 }); writeFileSync(target, file.bytes, { flag: "wx", mode: file.executable ? 0o500 : 0o400 }); }
    writeFileSync(worker, bootstrap, { mode: 0o400, flag: "wx" });
    const inventory = new Map(inspected.files.map(file => [file.path, digest(file.bytes)]));
    const check = () => {
      if (lstatSync(directory).isSymbolicLink() || lstatSync(pkg).isSymbolicLink() || lstatSync(worker).isSymbolicLink() || digest(readFileSync(worker)) !== digest(bootstrap)) throw Error("Plugin package changed.");
      const seen: string[] = [];
      const walk = (dir: string) => { for (const item of readdirSync(dir, { withFileTypes: true })) { const target = path.join(dir, item.name); if (item.isDirectory()) walk(target); else if (item.isFile() && !lstatSync(target).isSymbolicLink()) { const name = path.relative(pkg, target).split(path.sep).join("/"); if (inventory.get(name) !== digest(readFileSync(target))) throw Error("Plugin package changed."); seen.push(name); } else throw Error("Plugin package changed."); } };
      walk(pkg); if (seen.length !== inventory.size) throw Error("Plugin package changed.");
    };
    return { directory, package: pkg, worker, check, close: () => rmSync(directory, { recursive: true, force: true }) };
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}
