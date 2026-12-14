import { basename, dirname, join } from "node:path";
import { checkText, parsePearlBundle, type ConfigItem } from "@mermaide/config";
import type { InspectedPackage } from "../packages/format.ts";
import { packageGlob } from "../packages/glob.ts";
import { sha256 } from "../packages/signatures.ts";

export interface ManagedContributions { items: ConfigItem[]; generated: Map<string, Buffer>; templates: { id: string; version: string; text: string }[]; themes: { name: string; json: string }[] }
/** Only manifest-declared resources become contributions. Incidental files remain inert. */
export function packageContributions(pkg: InspectedPackage, root: string, workspace: string, dataRoot: string): ManagedContributions {
  const result: ManagedContributions = { items: [], generated: new Map(), templates: [], themes: [] };
  const original = join(root, "original"), registered = join(root, "registered"), budget = { remaining: 500000 };
  const select = (patterns: readonly string[] = []) => pkg.files.filter(file => patterns.some(pattern => packageGlob(file.path, pattern, budget)));
  const fields = [["skills", "skill"], ["steering", "steering"], ["agents", "agent"], ["commands", "command"], ["hooks", "hook"]] as const;
  const pearl = pkg.manifest.type === "pearl" || pkg.manifest.contributes?.mcp !== undefined;
  const virtual = new Map<string, Buffer>();
  if (pearl) virtual.set("PEARL.md", Buffer.from(`---\n${JSON.stringify({ name: "marketplace-" + sha256(pkg.manifest.publisher + "/" + pkg.manifest.name).slice(0, 16), displayName: pkg.manifest.publisher + "/" + pkg.manifest.name, description: (pkg.manifest.description ?? pkg.manifest.name).slice(0, 1024), keywords: [...new Set([pkg.manifest.publisher, pkg.manifest.name])], pearlVersion: pkg.manifest.version })}\n---\n`));
  for (const [field, kind] of fields) for (const file of select(pkg.manifest.contributes?.[field])) {
    if (kind === "skill" && basename(file.path) !== "SKILL.md") continue;
    if (kind !== "skill" && !file.path.endsWith(kind === "hook" ? ".json" : ".md")) continue;
    const checked = checkText(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes), { schema: kind === "hook" ? "hooks" : kind, source: kind === "hook" ? "json" : "front-matter", frontMatterRequired: kind !== "steering" });
    if (!checked.ok) throw Error("A package contribution does not match its native schema.");
    const metadata = checked.data as Record<string, unknown>, name = typeof metadata.name === "string" ? metadata.name : basename(file.path, kind === "hook" ? ".json" : ".md");
    if (pearl && ["skill", "steering", "hook"].includes(kind)) {
      const target = kind === "skill" ? `skills/${name}/SKILL.md` : `${field}/${basename(file.path)}`;
      if (virtual.has(target)) throw Error("Package contributions have colliding names.");
      virtual.set(target, file.bytes);
      if (kind === "skill") {
        const prefix = dirname(file.path) === "." ? "" : dirname(file.path) + "/";
        for (const asset of pkg.files) if (prefix && asset.path.startsWith(prefix) && asset.path !== file.path) virtual.set(`skills/${name}/${asset.path.slice(prefix.length)}`, asset.bytes);
      }
    } else result.items.push({ kind, id: `${kind}:${name}`, scope: "user", source: { connector: "mermaide", path: join(original, file.path) }, data: checked.data });
  }
  if (pearl) {
    const mcp = pkg.manifest.contributes?.mcp;
    if (mcp) { const source = pkg.files.find(file => file.path === mcp); if (!source) throw Error("Declared MCP configuration is missing."); virtual.set("mcp.json", source.bytes); }
    const bundle = parsePearlBundle(Object.fromEntries(virtual), { root: registered, workspace, dataRoot });
    if (bundle.findings.some(finding => finding.severity === "block")) throw Error("Package bundle registration is blocked.");
    const manifest = join(registered, "PEARL.md");
    result.items.push({ kind: "pearl", id: `pearl:${bundle.name}`, scope: "user", source: { connector: "mermaide", path: manifest }, data: bundle });
    for (const [kind, resources] of [["skill", bundle.skills], ["steering", bundle.steering], ["hook", bundle.hooks]] as const) for (const item of resources) result.items.push({ kind, id: `${kind}:${item.name}`, scope: "user", source: { connector: "mermaide", path: join(registered, item.path) }, data: item.data, pearl: { root: registered, dataRoot, manifest, env: {}, literalConfig: false } });
    for (const [name, bytes] of virtual) result.generated.set("registered/" + name, bytes);
  }
  for (const file of select(pkg.manifest.contributes?.prompts)) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    if (text.length > 100000) throw Error("Package prompt template exceeds its bound.");
    result.templates.push({ id: `packages/${pkg.manifest.publisher}/${pkg.manifest.name}/${sha256(file.path).slice(0, 24)}`, version: pkg.manifest.version, text });
  }
  for (const file of select(pkg.manifest.contributes?.themes)) {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes), value = JSON.parse(json) as Record<string, unknown>;
    if (!value || Array.isArray(value) || typeof value !== "object" || value.include !== undefined || typeof value.tokenColors === "string" || Buffer.byteLength(json) > 1048576) throw Error("Theme files must be bounded local color-theme JSON without external includes.");
    result.themes.push({ name: basename(file.path, ".json"), json });
  }
  return result;
}
