import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { matchHost, parseHostRules } from "@mermaide/egress";
import { analyzeShell, canonicalPath, isSubpath, wildcard } from "@mermaide/policy";
import type { ToolAction } from "@mermaide/engine";
import type { PackageManifest } from "../packages/manifest.ts";

type Capabilities = { readonly fs?: { readonly read?: readonly string[] | undefined; readonly write?: readonly string[] | undefined } | undefined; readonly network?: readonly string[] | undefined; readonly shell?: readonly string[] | undefined; readonly secrets?: readonly string[] | undefined };
export interface PluginRoots { readonly workspace: string; readonly package: string; readonly data: string; }
interface Scope { readonly written: string; readonly resolved: string; readonly base: string; readonly directory: boolean; }
const reserved = /^(?:MERMAIDE_|NODE_|LD_|DYLD_|OPENSSL_|SSL_|UV_|NPM_|npm_|HOME$|PATH$|SHELL$|TMP|USER|LOGNAME$|PWD$|OLDPWD$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i;
const denied = (): never => { throw Error("Plugin capability scope denied."); };

/** Declarations constrain broker-derived actions; a plugin cannot supply its own authority. */
export class PluginCapabilities {
  readonly read: readonly Scope[];
  readonly write: readonly Scope[];
  readonly network;
  readonly roots: PluginRoots;
  readonly manifest: PackageManifest;
  constructor(manifest: PackageManifest, roots: PluginRoots) {
    this.manifest = manifest;
    this.roots = { workspace: canonicalPath(roots.workspace), package: canonicalPath(roots.package), data: canonicalPath(roots.data) };
    const scope = (value: string, writing: boolean): Scope => {
      const match = /^\$\{(workspace|package|data)\}(?:\/(.+))?$/.exec(value);
      if (!match || /[\x00-\x1f\x7f\\*?\[\]{}]/.test(match[2] ?? "") || (match[2] ?? "").split("/").some(part => part === "." || part === ".." || part === "" && !!match[2])) denied();
      const marker = match![1] as keyof PluginRoots;
      if (writing && marker === "package") throw Error("Plugin package content is immutable.");
      const base = this.roots[marker];
      const written = path.join(base, match![2] ?? "");
      const resolved = canonicalPath(written);
      if (!isSubpath(base, resolved)) denied();
      return { written, resolved, base, directory: existsSync(written) && statSync(written).isDirectory() };
    };
    this.read = (manifest.capabilities.fs?.read ?? []).map(value => scope(value, false));
    this.write = (manifest.capabilities.fs?.write ?? []).map(value => scope(value, true));
    this.network = parseHostRules(manifest.capabilities.network ?? []);
    for (const name of manifest.capabilities.secrets ?? []) if (reserved.test(name) || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw Error("Reserved or invalid plugin secret name.");
  }
  assertActions(actions: readonly ToolAction[]): void {
    if (!actions.length) denied();
    for (const action of actions) {
      if (action.kind === "shell") { this.shell(action.target, action.cwd ?? this.roots.workspace); continue; }
      if (action.kind !== "read" && action.kind !== "write") denied();
      if (!path.isAbsolute(action.target) || /[\x00-\x1f\x7f]/.test(action.target)) denied();
      const target = canonicalPath(action.target);
      if (action.kind === "write" && isSubpath(this.roots.package, target)) throw Error("Plugin package content is immutable.");
      const scopes = action.kind === "read" ? this.read : this.write;
      if (!scopes.some(scope => canonicalPath(scope.written) === scope.resolved && isSubpath(scope.base, target) && (scope.directory ? existsSync(scope.written) && statSync(scope.written).isDirectory() && isSubpath(scope.resolved, target) : target === scope.resolved && (!existsSync(scope.written) || !statSync(scope.written).isDirectory())))) denied();
    }
  }
  assertNetwork(host: string, port: number): void { if (!matchHost(this.network, host, port)) denied(); }
  assertSecret(name: string): void { if (reserved.test(name) || !this.manifest.capabilities.secrets?.includes(name)) denied(); }
  shell(command: string, cwd: string): readonly string[] {
    if (!isSubpath(this.roots.workspace, canonicalPath(cwd)) || !this.manifest.capabilities.shell?.some(pattern => wildcard.match(command, pattern))) denied();
    const analysis = analyzeShell(command);
    const one = analysis.commands[0];
    if (!analysis.parsed || analysis.asks.length || analysis.redirects.length || analysis.commands.length !== 1 || !one || one.text.trim() !== command.trim() || one.origin !== "command" || one.wrappers.length || one.dynamic.some(Boolean) || /^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command) || one.argv.some(word => /[*?\[\]{}\x00-\x1f]/.test(word))) denied();
    return one!.argv;
  }
}
export function capabilityDiff(before: Capabilities, after: Capabilities): { kind: string; value: string }[] {
  const entries = (value: Capabilities): [string, readonly string[]][] => [["fs.read", value.fs?.read ?? []], ["fs.write", value.fs?.write ?? []], ["network", value.network ?? []], ["shell", value.shell ?? []], ["secrets", value.secrets ?? []]];
  const old = new Map(entries(before));
  return entries(after).flatMap(([kind, values]) => [...new Set(values)].sort().filter(value => !old.get(kind)?.includes(value)).map(value => ({ kind, value })));
}
