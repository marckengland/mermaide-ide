import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { canonicalDataDir } from "../daemon/service.ts";
import { defaultDataDir, workspaceHash } from "../discovery.ts";
import { Keychain } from "@mermaide/keychain";
import { SurfaceCredentialRef, SurfaceKind, SurfaceStore } from "./store.ts";
export interface SurfacesArgs { action: "status" | "configure" | "disable" | "secret"; provider?: SurfaceKind; secretRef?: string; workspace?: string; dataDir?: string }
export function parseSurfaces(args: readonly string[]): SurfacesArgs {
  const { positionals, values } = parseArgs({ args: [...args], options: { workspace: { type: "string" }, "data-dir": { type: "string" } }, strict: true, allowPositionals: true });
  const action = positionals[0] ?? "status"; if (!["status", "configure", "disable", "secret"].includes(action) || positionals.length > (["disable", "secret"].includes(action) ? 2 : 1)) throw new Error("Invalid messaging command.");
  const provider = action === "disable" ? SurfaceKind.parse(positionals[1]) : undefined;
  const secretRef = action === "secret" ? SurfaceCredentialRef.parse(positionals[1]) : undefined;
  return { action: action as SurfacesArgs["action"], ...(provider ? { provider } : {}), ...(secretRef ? { secretRef } : {}), ...(values.workspace ? { workspace: values.workspace } : {}), ...(values["data-dir"] ? { dataDir: values["data-dir"] } : {}) };
}
export function configureSurfaces(store: SurfaceStore, args: Pick<SurfacesArgs, "action" | "provider">, input?: string) {
  if (args.action === "configure") { if (!input || Buffer.byteLength(input) > 4096) throw new Error("Provide a bounded JSON setup through stdin."); store.configure(JSON.parse(input)); }
  else if (args.action === "secret") throw new Error("Credentials must go to the keychain.");
  else if (args.action === "disable") { if (!args.provider) throw new Error("Choose a provider to disable."); store.disable(args.provider); }
  return { configured: store.config().map(({ id: _, ...config }) => config) };
}
export async function runSurfaces(args: SurfacesArgs): Promise<number> {
  try {
    const workspace = realpathSync(resolve(args.workspace ?? process.cwd())), dataDir = canonicalDataDir(args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir());
    const store = new SurfaceStore(dataDir, workspaceHash(workspace)); let input = "";
    if (args.action === "configure" || args.action === "secret") {
      if (process.stdin.isTTY) throw new Error("Pipe a setup JSON with credential references, not tokens.");
      for await (const chunk of process.stdin) { input += String(chunk); if (Buffer.byteLength(input) > 4096) throw new Error("Setup input is too large."); }
    }
    if (args.action === "secret") {
      if (!args.secretRef || !input || input.length > 512 || /[\r\n]/.test(input.replace(/\r?\n$/, ""))) throw new Error("Invalid credential input.");
      const stored = await new Keychain().set(args.secretRef, input.replace(/\r?\n$/, "")); if (!stored.ok) throw new Error("Credential unavailable.");
      process.stdout.write("Messaging credential stored in the keychain.\n"); return 0;
    }
    process.stdout.write(JSON.stringify(configureSurfaces(store, args, input)) + "\n"); return 0;
  } catch { process.stderr.write("Messaging setup failed. Use surfaces status|configure|disable <provider>|secret <messaging:reference>. Configure reads JSON on stdin with allowlisted user IDs, messaging: keychain references and disclose:true. Secret reads a token on stdin into the keychain. No tokens belong in arguments or files.\n"); return 2; }
}
