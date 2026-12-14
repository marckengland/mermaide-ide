import { scanAgentConfig, type ScanFinding } from "../../../config/src/safety-scanner.ts";
import { checkRegistryLaunch, checkRegistryPackage, type OsvPort } from "../../../config/src/osv.ts";
import { inspectPackage } from "../packages/format.ts";
import { publicKeyId, publicPem, sha256 } from "../packages/signatures.ts";
import { Publisher, Registry } from "./schema.ts";

export const SCANNER = "mermaide-registry", SCANNER_VERSION = "1.0.0";
export interface RegistryScan {
  format: 1; registry: string; archiveDigest: string; contentDigest: string; publisherKeyId: string;
  scanner: string; version: string; at: string; complete: boolean; status: "passed" | "blocked";
  findings: readonly ScanFinding[];
}
export async function scanRegistryPackage(input: { bytes: Buffer; publisher: unknown; registry: string; now: Date; osv: OsvPort; signal?: AbortSignal }): Promise<RegistryScan> {
  const bytes = Buffer.from(input.bytes), inspected = inspectPackage(bytes), publisher = Publisher.parse(input.publisher), registry = Registry.parse(input.registry);
  if (publisher.namespace !== inspected.manifest.publisher || !publisher.keys.some(key => key.id === publicKeyId(inspected.publisherKey) && publicPem(key.key) === inspected.publisherKey)) throw Error("Package signer is not authorized for this namespace.");
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(input.signal ? [input.signal] : [])]);
  const source = Object.fromEntries(inspected.files.map(file => [file.path, file.bytes]));
  const scanned = await scanAgentConfig({ files: source, signal }), findings = [...scanned.findings];
  let complete = scanned.complete;
  const block = (file: string, category: ScanFinding["category"], message: string) => { if (findings.length < 1000) findings.push({ id: sha256(file + category + message), file, category, severity: "block", line: null, message, hosts: [] }); else complete = false; };
  for (const file of inspected.files) {
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes); if (text.includes("\0")) throw Error("Binary"); }
    catch { complete = false; block(file.path, "unavailable", "This file cannot be inspected as bounded UTF-8 text."); continue; }
    if (/\.(?:[cm]?[jt]sx?|sh|bash|py)$/i.test(file.path)) {
      if (/\b(?:eval\s*\(|new\s+Function\s*\(|import\s*\(\s*[^'"\s])/.test(text)) block(file.path, "shell", "Computed code execution requires manual investigation and cannot pass the static gate.");
      if (/\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(/.test(text) && !inspected.manifest.capabilities.shell?.length) block(file.path, "shell", "The code invokes a process without declaring a shell capability.");
      if (/\b(?:readFile|readFileSync|readdir|readdirSync)\s*\(/.test(text) && !inspected.manifest.capabilities.fs?.read?.length) block(file.path, "audit", "The code reads files without declaring filesystem read paths.");
      if (/\b(?:writeFile|writeFileSync|unlink|rm|mkdir)\s*\(/.test(text) && !inspected.manifest.capabilities.fs?.write?.length) block(file.path, "audit", "The code writes files without declaring filesystem write paths.");
      for (const call of text.matchAll(/\b(?:fetch|WebSocket|request|connect)\s*\(\s*([^\r\n)]{0,4096})/g)) {
        const literal = /^(['"])(https?:\/\/[^'"]+)\1/.exec(call[1]!);
        if (!literal) { block(file.path, "network", "The network destination is computed or cannot be established by static inspection."); continue; }
        try { const url = new URL(literal[2]!); if (url.username || url.password || !(inspected.manifest.capabilities.network ?? []).includes(url.host.toLowerCase())) block(file.path, "network", "The code references an undeclared runtime network destination."); }
        catch { block(file.path, "network", "The code references an invalid runtime network destination."); }
      }
    }
    if (/(^|\/)package\.json$/.test(file.path)) {
      try {
        const value: unknown = JSON.parse(text);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid package metadata");
        const data = value as Record<string, unknown>;
        if (data.scripts && typeof data.scripts === "object" && ["preinstall", "install", "postinstall", "prepare"].some(name => Object.hasOwn(data.scripts as object, name))) block(file.path, "shell", "Dependency lifecycle scripts are not admitted by the registry scanner.");
        for (const group of ["dependencies", "optionalDependencies", "devDependencies"]) {
          if (data[group] === undefined) continue;
          if (!data[group] || typeof data[group] !== "object" || Array.isArray(data[group])) throw Error("Invalid dependencies");
          const dependencies = Object.entries(data[group]); if (dependencies.length > 100) throw Error("Too many dependencies");
          for (const [name, version] of dependencies) {
            if (typeof version !== "string") throw Error("Invalid dependency version");
            const result = await checkRegistryPackage({ ecosystem: "npm", name, version }, input.osv, signal);
            if (!result.allowed) { block(file.path, "malware", result.reason); if (!result.maliciousIds.length) complete = false; }
          }
        }
      } catch { complete = false; block(file.path, "malware", "Dependency metadata could not be completely checked."); }
    }
    if (inspected.manifest.contributes?.mcp === file.path) {
      try {
        const value = JSON.parse(text) as { mcpServers?: unknown };
        if (!value.mcpServers || typeof value.mcpServers !== "object" || Array.isArray(value.mcpServers) || Object.keys(value.mcpServers).length > 100) throw Error("Invalid MCP configuration");
        for (const entry of Object.values(value.mcpServers) as { command?: unknown; args?: unknown }[]) {
          if (!entry || typeof entry.command !== "string" || !Array.isArray(entry.args) || entry.args.some(arg => typeof arg !== "string")) throw Error("Invalid launch metadata");
          const result = await checkRegistryLaunch({ command: entry.command, args: entry.args as string[] }, input.osv, signal);
          if (!result.allowed) { complete = false; block(file.path, "malware", result.reason); }
        }
      } catch { complete = false; block(file.path, "malware", "Registry launches could not be completely checked."); }
    }
  }
  if (signal.aborted) complete = false;
  return { format: 1, registry, archiveDigest: sha256(bytes), contentDigest: inspected.contentDigest, publisherKeyId: publicKeyId(inspected.publisherKey), scanner: SCANNER, version: SCANNER_VERSION, at: input.now.toISOString(), complete, status: complete && !findings.some(finding => finding.severity === "block") ? "passed" : "blocked", findings };
}
