import type { Egress } from "@mermaide/egress";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Tool } from "@mermaide/engine";
import type { Sandbox } from "@mermaide/sandbox";
import { verifyPackage, type InspectedPackage } from "../packages/format.ts";
import { PluginCapabilities, capabilityDiff } from "./capabilities.ts";
import { PluginHost, type PluginBroker } from "./host.ts";
import { digest, materialize, privateDirectory } from "./package.ts";
import { PLUGIN_WORKER } from "./worker.ts";
export interface PluginRuntimeOptions { readonly root: string; readonly workspace: string; readonly sandbox: Sandbox; readonly egress?: Egress; readonly broker: PluginBroker; readonly redact: (text: string) => string; readonly warn?: (message:string)=>void; readonly usage?: (context:import("@mermaide/engine").ToolContext)=>unknown; readonly clock?: () => number; readonly timeoutMs?: number; readonly admitted?: (pluginId: string) => boolean; }
export interface PluginReview { readonly id: string; readonly pluginId: string; readonly digest: string; readonly contentDigest: string; readonly manifest: InspectedPackage["manifest"]; readonly added: readonly { kind: string; value: string }[]; readonly expiresAt: number; }
export type PluginContributionKind = "tool" | "provider" | "hook" | "connector" | "context" | "usage";
export interface PluginContribution { readonly pluginId: string; readonly contentDigest:string; readonly name: string; readonly kind: PluginContributionKind; readonly trigger?: string; readonly tool: Tool; busy():boolean; activeCall():Pick<import("@mermaide/engine").ToolContext,"sessionId"|"turnId"|"callId">|undefined; run(args: unknown, context: import("@mermaide/engine").ToolContext): Promise<import("@mermaide/engine").ToolOutput>; }
interface Pending { review: PluginReview; inspected: InspectedPackage; }
interface Loaded { host: PluginHost; close(): void; manifest: InspectedPackage["manifest"]; check(): void; }
/** Embedding service only: callers must present the review before confirming its exact digest. */
export class PluginRuntime {
  #reviews = new Map<string, Pending>();
  #loaded = new Map<string, Loaded>();
  #tools: readonly Tool[] = [];
  #contributions: readonly PluginContribution[] = [];
  #closed = false;
  #loading = false;
  #epoch = 0;
  #loadingHost: PluginHost | undefined;
  #loadIdle: Promise<void> = Promise.resolve();
  #draining = new Set<Promise<void>>();
  readonly options: PluginRuntimeOptions;
  constructor(options: PluginRuntimeOptions) { this.options = options; }
  tools(): readonly Tool[] { return this.#tools; }
  contributions(): readonly PluginContribution[] { return this.#contributions; }
  provider(id:string):PluginContribution|undefined {return this.#contributions.find(item=>item.kind==="provider"&&item.tool.name===id);}

  review(bytes: Buffer, trust: Parameters<typeof verifyPackage>[1]): PluginReview {
    if (this.#closed) throw Error("Plugin runtime closed.");
    const now = (this.options.clock ?? Date.now)();
    for (const [id, value] of this.#reviews) if (value.review.expiresAt <= now) this.#reviews.delete(id);
    if (this.#reviews.size >= 4) throw Error("Plugin review limit reached.");
    const inspected = verifyPackage(Buffer.from(bytes), trust);
    if (!["plugin", "connector", "model-provider"].includes(inspected.manifest.type) || !inspected.manifest.main) throw Error("A plugin JS entry is required.");
    const pluginId = `${inspected.manifest.publisher}/${inspected.manifest.name}`;
    // Validate declarative syntax before asking a user to review it. Paths are resolved again at load.
    const data = path.join(this.options.root, "data", digest(pluginId).slice(0, 24));
    privateDirectory(this.options.root); privateDirectory(path.join(this.options.root, "data")); privateDirectory(data);
    new PluginCapabilities(inspected.manifest, { workspace: this.options.workspace, package: path.join(this.options.root, "review-package"), data });
    const review: PluginReview = { id: randomBytes(24).toString("hex"), pluginId, digest: digest(bytes), contentDigest: inspected.contentDigest, manifest: structuredClone(inspected.manifest), added: this.#loaded.has(pluginId) ? capabilityDiff(this.#loaded.get(pluginId)!.manifest.capabilities, inspected.manifest.capabilities) : [], expiresAt: now + 300000 };
    this.#reviews.set(review.id, { review: structuredClone(review), inspected });
    return review;
  }
  async load(id: string, confirmedDigest: string): Promise<readonly Tool[]> {
    if (this.#closed || this.#loading) throw Error("Plugin runtime closed or loading.");
    const pending = this.#reviews.get(id);
    if (!pending || pending.review.digest !== confirmedDigest || pending.review.expiresAt <= (this.options.clock ?? Date.now)()) throw Error("Plugin review expired or digest not confirmed.");
    this.#reviews.delete(id);
    const { review, inspected } = pending;
    if (!this.#loaded.has(review.pluginId) && this.#loaded.size >= 4) throw Error("Loaded plugin limit reached.");
    this.#loading = true; const epoch = this.#epoch;
    let loadDone!: () => void; this.#loadIdle = new Promise(resolve => { loadDone = resolve; });
    let files: ReturnType<typeof materialize> | undefined, host: PluginHost | undefined;
    try {
      files = materialize(path.join(this.options.root, "packages"), inspected, PLUGIN_WORKER);
      const caps = new PluginCapabilities(inspected.manifest, { workspace: this.options.workspace, package: files.package, data: path.join(this.options.root, "data", digest(review.pluginId).slice(0, 24)) });
      host = new PluginHost({ ...this.options, caps, package: files.package, worker: files.worker, main: path.join(files.package, inspected.manifest.main!) });
      this.#loadingHost = host;
      files.check(); const metadata = await host.metadata(); files.check();
      const requiredKind = inspected.manifest.type === "connector" ? "connector" : inspected.manifest.type === "model-provider" ? "provider" : undefined;
      if (requiredKind && metadata.some(item => item.kind !== requiredKind)) throw Error("Package contributions do not match the declared package kind.");
      if (this.#closed || epoch !== this.#epoch) throw Error("Plugin review invalidated.");
      await this.unload(review.pluginId);
      const loaded: Loaded = { host, manifest: inspected.manifest, close: files.close, check: files.check };
      this.#loaded.set(review.pluginId, loaded);
      const cap = inspected.manifest.capabilities;
      // Every non-read capability needs a checkpoint and must stay unavailable to read-only agents.
      const effect = cap.fs?.write?.length || cap.shell?.length || cap.network?.length || cap.secrets?.length ? "side-effect" : "read-only";
      const tools: Tool[] = metadata.map(item => ({ ...item, name: `plugin_${digest(review.pluginId).slice(0, 12)}_${item.name}`, effect, parallel: false, usesProcess: true, timeoutMs: 30000,
        run: async (args, context) => { if (this.#loaded.get(review.pluginId) !== loaded || this.#closed || context.signal.aborted || this.options.admitted?.(review.pluginId) === false) throw Error("Plugin unloaded, admission withdrawn or invocation aborted."); loaded.check(); return loaded.host.invoke(item.name, item.kind==="usage"&&this.options.usage?this.options.usage(context):args, context); } }));
      const contributions = metadata.map((item, index): PluginContribution => ({ pluginId: review.pluginId, contentDigest:review.contentDigest, name: item.name, kind: item.kind, ...(item.trigger ? { trigger: item.trigger } : {}), tool: tools[index]!, busy:()=>loaded.host.busy(), activeCall:()=>loaded.host.activeCall(), run: (args, context) => tools[index]!.run(args, context) }));
      this.#contributions = [...this.#contributions, ...contributions];
      // Context and connector callbacks are explicit tools. Their output remains untrusted;
      // configuration writes still pass the existing review gate through the broker.
      const exposed = contributions.filter(item => ["tool", "context", "connector", "usage"].includes(item.kind)).map(item => item.tool);
      this.#tools = [...this.#tools, ...exposed]; return exposed;
    } catch (error) { await host?.close(); files?.close(); throw error; }
    finally { this.#loading = false; this.#loadingHost = undefined; loadDone(); }
  }
  async unload(id: string): Promise<void> {
    const loaded = this.#loaded.get(id); if (!loaded) return;
    this.#loaded.delete(id); this.#contributions = this.#contributions.filter(item => item.pluginId !== id); const prefix = `plugin_${digest(id).slice(0, 12)}_`; this.#tools = this.#tools.filter(tool => !tool.name.startsWith(prefix));
    const closing = loaded.host.close().then(() => loaded.close()); this.#draining.add(closing);
    try { await closing; } finally { this.#draining.delete(closing); }
  }
  invalidate(): void { void this.#loadingHost?.close(); this.#epoch++; this.#reviews.clear(); const ids = [...this.#loaded.keys()]; for (const id of ids) void this.unload(id); }
  async close(): Promise<void> { this.#closed = true; this.#epoch++; this.#reviews.clear(); await this.#loadingHost?.close(); await this.#loadIdle; await Promise.all([...this.#loaded.keys()].map(id => this.unload(id))); await Promise.all([...this.#draining]); }
}
