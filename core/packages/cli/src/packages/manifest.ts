import { validateData } from "../../../../../schemas/validate.mjs";
import { archivePath } from "../external/archive.ts";

export interface PackageManifest {
  manifestVersion?: 1; name: string; publisher: string; version: string;
  type: "pearl" | "skill" | "agent" | "command-pack" | "hook-pack" | "steering-pack" | "prompt-pack" | "connector" | "model-provider" | "plugin" | "theme";
  license: string; description?: string; repository?: string; main?: string; files?: string[];
  engines: { mermaide: string; extensionApi?: string };
  capabilities: { fs?: { read?: string[]; write?: string[] }; network?: string[]; shell?: string[]; secrets?: string[] };
  contributes?: Partial<Record<"steering" | "skills" | "agents" | "commands" | "hooks" | "prompts" | "connectors" | "providers" | "themes", string[]>> & { mcp?: string };
}
/** Portable package paths are canonical, never normalized from an unsafe spelling. */
export function packagePath(value: string, glob = false): string {
  if (Buffer.from(value).toString("utf8") !== value || archivePath(value) !== value || value !== value.normalize("NFC") || !glob && /[?*\[\]{}]/.test(value)) throw Error("Invalid package-relative path.");
  if(glob&&/[\[\]{}()]/.test(value))throw Error("Package globs support only literals, *, ? and **; use separate entries for alternatives.");
  return value;
}
export function validateManifest(value: unknown): PackageManifest {
  if (validateData("package", value).length) throw Error("Manifest does not match the published package schema.");
  const result = value as PackageManifest;
  if (!result.engines.mermaide.trim() || result.engines.mermaide.length > 128) throw Error("A required Mermaide version must be declared.");
  if (result.main) packagePath(result.main);
  for (const path of result.files ?? []) { packagePath(path, true); }
  for (const [name, paths] of Object.entries(result.contributes ?? {})) for (const path of typeof paths === "string" ? [paths] : paths) packagePath(path, name !== "mcp");
  for (const path of [...result.capabilities.fs?.read ?? [], ...result.capabilities.fs?.write ?? []]) { const relative = path.replace(/^\$\{(?:workspace|package|data)\}\/?/, ""); if (relative) packagePath(relative, true); }
  for (const host of result.capabilities.network ?? []) { const port = host.split(":")[1]; if (port && Number(port) > 65535) throw Error("Invalid capability port."); }
  if (result.repository) { const url = new URL(result.repository); if (url.username || url.password || url.search || url.hash || url.protocol !== "https:") throw Error("Repository must be an HTTPS URL without credentials."); }
  return result;
}

export function privatePackagePath(path: string): boolean { return path.split("/").some(part => /^(?:\.env(?:\..*)?|\.git|\.hg|\.svn|\.mermaide|\.kiro|\.superpowers|node_modules|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx|keystore))$/i.test(part)); }
