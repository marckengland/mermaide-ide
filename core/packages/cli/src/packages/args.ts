import { parseArgs } from "node:util";
import { z } from "zod";
import { Registry } from "./receipts.ts";
export type PackageArgs = { kind: "pack"; directory: string; output: string; keyFile: string; json: boolean } | { kind: "publish"; file: string; registry: string; dryRun: boolean; confirm?: string; tokenRef?: string; dataDir?: string; json: boolean };
export function parsePackageArgs(kind: "pack" | "publish", args: readonly string[]): PackageArgs {
  if (kind === "pack") { const { values, positionals } = parseArgs({ args: [...args], options: { out: { type: "string" }, "key-file": { type: "string" }, json: { type: "boolean", default: false } }, strict: true, allowPositionals: true }); if (positionals.length !== 1 || !values.out || !values["key-file"]) throw Error("Use pack <directory> --out <file.mpkg> --key-file <private.pem> [--json]."); return { kind, directory: positionals[0]!, output: values.out, keyFile: values["key-file"], json: values.json ?? false }; }
  const { values, positionals } = parseArgs({ args: [...args], options: { registry: { type: "string" }, "dry-run": { type: "boolean", default: false }, confirm: { type: "string" }, "token-ref": { type: "string" }, "data-dir": { type: "string" }, json: { type: "boolean", default: false } }, strict: true, allowPositionals: true });
  if (positionals.length !== 1 || !values.registry || values["dry-run"] && values.confirm) throw Error("Use publish <file.mpkg> --registry <owner/repo> [--dry-run | --confirm <sha256>] [--token-ref <reference>] [--json].");
  const registry = Registry.parse(values.registry.toLowerCase()), confirm = values.confirm === undefined ? undefined : z.string().regex(/^[a-f0-9]{64}$/).parse(values.confirm), tokenRef = values["token-ref"] === undefined ? undefined : z.string().regex(/^(?:env:[A-Z_][A-Z0-9_]{0,127}|registry:[A-Za-z0-9._-]{1,150})$/).parse(values["token-ref"]);
  return { kind, file: positionals[0]!, registry, dryRun: values["dry-run"] ?? false, ...(confirm ? { confirm } : {}), ...(tokenRef ? { tokenRef } : {}), ...(values["data-dir"] ? { dataDir: values["data-dir"] } : {}), json: values.json ?? false };
}
