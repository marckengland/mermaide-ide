import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { packagePath } from "../packages/manifest.ts";
import { canonical } from "../packages/signatures.ts";
import { readRegistryFile, readRegistryJson, readSite, registryFiles } from "./files.ts";
import { boundedResponse } from "./http.ts";
import { Settings, identity } from "./schema.ts";
import { inspectRegistrySnapshot, verifyRegistrySnapshot, type RegistrySnapshot } from "./feed.ts";

const Sha = z.string().regex(/^[a-f0-9]{40}$/);
const TreeEntry = z.object({ path: z.string().max(4096), type: z.enum(["blob", "tree", "commit"]), mode: z.string(), sha: Sha, size: z.number().int().nonnegative().optional() });
type TreeEntry = z.infer<typeof TreeEntry>;
interface Port { fetch: typeof fetch; token?: string }
function github(registry: string, port: Port) {
  return async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", missing = false): Promise<unknown> => {
    const response = await port.fetch(`https://api.github.com/repos/${registry}${path}`, { method, headers: { accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10", ...(port.token ? { authorization: "Bearer " + port.token } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, redirect: "error", signal: AbortSignal.timeout(30_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (missing && response.status === 404) return null;
    if (!response.ok) throw Error("Registry GitHub request failed; remote writes may need reconciliation.");
    return JSON.parse((await boundedResponse(response, path.startsWith("/git/blobs/") ? 48 * 1024 * 1024 : 4 * 1024 * 1024)).toString()) as unknown;
  };
}
type Api = ReturnType<typeof github>;
async function treeForCommit(api: Api, sha: string): Promise<{ tree: string; files: Map<string, TreeEntry> }> {
  Sha.parse(sha); const commit = z.object({ sha: Sha, tree: z.object({ sha: Sha }) }).parse(await api("/git/commits/" + sha));
  if (commit.sha !== sha) throw Error("Registry commit identity changed.");
  const tree = z.object({ truncated: z.literal(false), tree: z.array(TreeEntry).max(5000) }).parse(await api(`/git/trees/${commit.tree.sha}?recursive=1`));
  const files = new Map<string, TreeEntry>();
  for (const entry of tree.tree) { packagePath(entry.path); if (files.has(entry.path)) throw Error("Duplicate registry tree path."); if (entry.type !== "tree") files.set(entry.path, entry); }
  return { tree: commit.tree.sha, files };
}
async function blob(api: Api, entry: TreeEntry, max = 32 * 1024 * 1024) {
  if (entry.type !== "blob" || entry.mode !== "100644" || entry.size !== undefined && entry.size > max) throw Error("Registry data must be bounded regular non-executable blobs.");
  const value = z.object({ sha: Sha, encoding: z.literal("base64"), size: z.number().int().nonnegative().max(max), content: z.string().max(Math.ceil(max * 1.4)) }).parse(await api("/git/blobs/" + entry.sha));
  const text = value.content.replace(/\s/g, ""); if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) throw Error("Invalid registry blob encoding.");
  const bytes = Buffer.from(text, "base64"), digest = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (value.sha !== entry.sha || bytes.length !== value.size || digest !== entry.sha) throw Error("Registry blob identity changed."); return bytes;
}
function writeData(output: string, source: string, files: ReadonlyMap<string, Buffer>) {
  const requested = resolve(output), target = join(realpathSync(dirname(requested)), basename(requested)), root = realpathSync(source);
  if (target === root || target.startsWith(root + sep) || root.startsWith(target + sep)) throw Error("Registry staging output must be outside its source tree.");
  mkdirSync(target, { mode: 0o700 }); const owned = lstatSync(target);
  try { for (const [name, bytes] of files) { packagePath(name); mkdirSync(dirname(join(target, name)), { recursive: true }); writeFileSync(join(target, name), bytes, { flag: "wx" }); } }
  catch (error) { const current = lstatSync(target); if (current.ino === owned.ino && current.dev === owned.dev && !current.isSymbolicLink()) rmSync(target, { recursive: true }); throw error; }
}
function trustedData(source: string) {
  const files = new Map<string, Buffer>();
  for (const name of ["registry.json", "trust/publishers.json", "trust/revocations.json", ...registryFiles(source, "publishers"), ...registryFiles(source, "submissions")]) files.set(name, readRegistryFile(source, name, name.endsWith(".mpkg") ? 32 * 1024 * 1024 : 1_048_576));
  return files;
}
export async function collectPullRequest(input: Port & { source: string; output: string; number: number; base: string; head: string }) {
  const settings = Settings.parse(readRegistryJson(input.source, "registry.json")), api = github(settings.registry, input);
  if (!Number.isSafeInteger(input.number) || input.number < 1) throw Error("Invalid pull request number."); Sha.parse(input.base); Sha.parse(input.head);
  const pullSchema = z.object({ state: z.literal("open"), base: z.object({ sha: Sha }), head: z.object({ sha: Sha }) });
  const check = async () => { const pull = pullSchema.parse(await api("/pulls/" + input.number)); if (pull.base.sha !== input.base || pull.head.sha !== input.head) throw Error("Pull request moved after workflow admission."); };
  await check(); const base = await treeForCommit(api, input.base), head = await treeForCommit(api, input.head), changed: TreeEntry[] = [];
  for (const name of new Set([...base.files.keys(), ...head.files.keys()])) {
    const old = base.files.get(name), item = head.files.get(name);
    if (old?.sha === item?.sha && old?.mode === item?.mode) continue;
    if (old || !item || item.type !== "blob" || item.mode !== "100644" || !/^(?:submissions\/[a-z0-9-]+\/[a-z0-9-]+\/[^/]+\/[a-f0-9]{64}\.(?:mpkg|json)|publishers\/[a-z0-9-]+\.json)$/.test(name)) throw Error("Package proposals may only add submission data and namespace profiles.");
    changed.push(item);
  }
  if (!changed.length || changed.length > 100 || !changed.some(item => item.path.endsWith(".mpkg"))) throw Error("A bounded package submission is required.");
  const files = trustedData(input.source); let size = 0;
  for (const item of changed) { const bytes = await blob(api, item, item.path.endsWith(".mpkg") ? 32 * 1024 * 1024 : 1_048_576); size += bytes.length; if (size > 64 * 1024 * 1024) throw Error("Proposal byte bound exceeded."); files.set(item.path, bytes); }
  await check(); writeData(input.output, input.source, files);
  return { status: "proposal-only", registry: settings.registry, head: input.head, changed: changed.map(item => item.path) };
}
function prefix(settings: Settings) { const path = new URL(settings.baseUrl).pathname; if (!/^\/(?:[a-z0-9_-]+\/)*$/.test(path)) throw Error("Registry publication path is not portable."); return path.slice(1); }
async function branch(api: Api) { const value = await api("/git/ref/heads/gh-pages", undefined, "GET", true); if (value === null) return null; return z.object({ object: z.object({ type: z.literal("commit"), sha: Sha }) }).parse(value).object.sha; }
export async function downloadPrevious(input: Port & { source: string; output: string; receipt: string }) {
  const settings = Settings.parse(readRegistryJson(input.source, "registry.json")), api = github(settings.registry, input), head = await branch(api), path = prefix(settings);
  if (head) {
    const tree = await treeForCommit(api, head), files = new Map<string, Buffer>(); let size = 0;
    for (const [name, entry] of tree.files) if (name.startsWith(path)) { const relative = name.slice(path.length); if (!["index.json", "revocations.json", ".complete"].includes(relative) && !/^packages\/[a-f0-9]{64}\.mpkg$/.test(relative)) continue; const bytes = await blob(api, entry); size += bytes.length; if (size > 128 * 1024 * 1024) throw Error("Previous deployment byte bound exceeded."); files.set(relative, bytes); }
    writeData(input.output, input.source, files); readSite(input.output, settings);
  }
  writeFileSync(input.receipt, canonical({ format: 1, registry: settings.registry, head }), { flag: "wx", mode: 0o600 });
  return { status: head ? "verified-previous-deployment" : "initial-deployment", head };
}
export async function publishSite(input: Port & { source: string; site: string; receipt: string; now: Date }) {
  const settings = Settings.parse(readRegistryJson(input.source, "registry.json")), api = github(settings.registry, input), previous = z.object({ format: z.literal(1), registry: z.string(), head: Sha.nullable() }).strict().parse(JSON.parse(readRegistryFile(dirname(input.receipt), basename(input.receipt)).toString()));
  if (!input.token || previous.registry !== settings.registry) throw Error("Authenticated publication and matching prior-state receipt are required.");
  const site = readSite(input.site, settings); verifyRegistrySnapshot(site.snapshot, { settings, now: input.now, minimumSequence: 1 });
  const head = await branch(api); if (head !== previous.head) throw Error("Registry publication branch changed; review fresh state before retrying.");
  const prior = head ? await treeForCommit(api, head) : null, path = prefix(settings), host = new URL(settings.baseUrl).hostname, cname = prior?.files.get("CNAME");
  if (prior) {
    const oldIndex = prior.files.get(path + "index.json"), oldRevocations = prior.files.get(path + "revocations.json");
    if (!oldIndex || !oldRevocations) throw Error("Existing publication branch has no trusted snapshot.");
    const old = inspectRegistrySnapshot({ index: JSON.parse((await blob(api, oldIndex, 4 * 1024 * 1024)).toString()), revocations: JSON.parse((await blob(api, oldRevocations, 4 * 1024 * 1024)).toString()) } as RegistrySnapshot, settings);
    if (site.index.sequence !== old.index.sequence + 1 || old.index.packages.some(entry => !site.index.packages.some(next => identity(next.manifest) === identity(entry.manifest) && next.archiveDigest === entry.archiveDigest)) || old.revocations.entries.some(entry => !site.revocations.entries.some(next => canonical(next) === canonical(entry)))) throw Error("Publication must advance the sequence and preserve immutable versions and revocations.");
  } else if (site.index.sequence !== 1) throw Error("Initial publication must start at sequence one.");
  if (cname && (await blob(api, cname, 1024)).toString().trim() !== host) throw Error("Existing Pages domain differs from the reviewed registry domain.");
  const updates = [], files = new Map<string, Buffer>([[path + "index.json", readRegistryFile(input.site, "index.json", 4 * 1024 * 1024)], [path + "revocations.json", readRegistryFile(input.site, "revocations.json", 4 * 1024 * 1024)], [path + ".complete", readRegistryFile(input.site, ".complete", 64)], ["CNAME", Buffer.from(host + "\n")], [".nojekyll", Buffer.alloc(0)]]);
  for (const [name, bytes] of site.archives) files.set(path + name, bytes);
  for (const [name, bytes] of files) { const value = z.object({ sha: Sha }).parse(await api("/git/blobs", { encoding: "base64", content: bytes.toString("base64") })); updates.push({ path: name, type: "blob", mode: "100644", sha: value.sha }); }
  const tree = z.object({ sha: Sha }).parse(await api("/git/trees", { ...(prior ? { base_tree: prior.tree } : {}), tree: updates }));
  const commit = z.object({ sha: Sha }).parse(await api("/git/commits", { message: `Publish signed registry sequence ${site.index.sequence}`, tree: tree.sha, parents: head ? [head] : [] }));
  if (await branch(api) !== head) throw Error("Publication branch changed before update; orphaned objects are retained without an automatic retry.");
  if (head) await api("/git/refs/heads/gh-pages", { sha: commit.sha, force: false }, "PATCH"); else await api("/git/refs", { ref: "refs/heads/gh-pages", sha: commit.sha });
  if (await branch(api) !== commit.sha) throw Error("Publication result is uncertain; reconcile the branch before retrying.");
  const pages = await api("/pages", undefined, "GET", true);
  const configured = z.object({ source: z.object({ branch: z.literal("gh-pages"), path: z.literal("/") }), cname: z.literal(host), https_enforced: z.literal(true) }).safeParse(pages);
  if (!configured.success) return { status: "pages-configuration-required", registry: settings.registry, commit: commit.sha, sequence: site.index.sequence, url: settings.baseUrl };
  z.object({ status: z.enum(["queued", "building", "built"]) }).parse(await api("/pages/builds", {}));
  return { status: "pages-build-requested", registry: settings.registry, commit: commit.sha, sequence: site.index.sequence, url: settings.baseUrl };
}
export async function remoteCommand(command: string, flags: Map<string, string>, source: string, port: Port) {
  const get = (name: string) => { const value = flags.get(name); if (!value) throw Error("Missing registry command option " + name); return value; };
  if (command === "fetch-pr") return collectPullRequest({ source, output: resolve(get("--output")), number: z.coerce.number().int().positive().parse(get("--pr")), base: get("--base"), head: get("--head"), ...port });
  if (command === "previous") return downloadPrevious({ source, output: resolve(get("--output")), receipt: resolve(get("--receipt")), ...port });
  if (command === "publish") return publishSite({ source, site: resolve(get("--site")), receipt: resolve(get("--receipt")), now: new Date(), ...port });
  throw Error("Unknown registry remote command.");
}
