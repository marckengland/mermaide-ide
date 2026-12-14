import { z } from "zod";
import type { EgressRequest } from "@mermaide/egress";
import { boundedJson } from "../billing-transport.ts";
import { inspectPackage } from "./format.ts";
import { canonical, publicKeyId, publicPem, sha256 } from "./signatures.ts";
import { PublishReceipts, Registry, type PublicationReceipt } from "./receipts.ts";
const Sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/), Name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const PublisherKeys = z.object({ format: z.literal(1), namespace: z.string(), keys: z.array(z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), key: z.string().max(1024) }).strict()).min(1).max(20) }).strict();
export interface PublicationPlan { bytes: Buffer; registry: string; digest: string; branch: string; preview: { status: "proposal-only"; registry: string; archiveDigest: string; contentDigest: string; publisher: string; name: string; version: string; publisherKeyId: string; capabilities: unknown; paths: string[] } }
export function preparePublication(bytes: Buffer, target: string): PublicationPlan {
  const registry = Registry.parse(target.toLowerCase()), inspected = inspectPackage(bytes), digest = sha256(bytes), { publisher, name, version, capabilities } = inspected.manifest;
  const root = `submissions/${publisher}/${name}/${version}/${digest}`;
  return { bytes: Buffer.from(bytes), registry, digest, branch: "mpkg/" + digest, preview: { status: "proposal-only", registry, archiveDigest: digest, contentDigest: inspected.contentDigest, publisher, name, version, publisherKeyId: publicKeyId(inspected.publisherKey), capabilities, paths: [root + ".mpkg", root + ".json"] } };
}
interface Options { token: string; store: PublishReceipts; fetch: (url: string, request: EgressRequest) => Promise<Response> }
/** Proposes immutable artifacts. Registry scanning, countersigning and listing remain separate. */
export async function publishPackage(input: PublicationPlan, options: Options): Promise<PublicationReceipt> {
  if (sha256(input.bytes) !== input.digest) throw Error("Package bytes changed after publication review."); const plan = preparePublication(input.bytes, input.registry), inspected = inspectPackage(plan.bytes), existing = options.store.lookup(plan.registry, plan.digest); if (existing) return { ...existing, state: existing.state === "sending" ? "uncertain" : existing.state };
  if (!/^[A-Za-z0-9_.-]{8,16384}$/.test(options.token) || inspected.files.some(file => file.bytes.includes(Buffer.from(options.token)))) throw Error("Invalid registry credential or credential found in package contents.");
  const signal = AbortSignal.timeout(120000);
  const api = async (path: string, method: "GET" | "POST" = "GET", body?: unknown, optional = false): Promise<unknown> => {
    try { const response = await options.fetch("https://api.github.com" + path, { purpose: "registry", method, headers: { authorization: "Bearer " + options.token, accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10", ...(body === undefined ? {} : { "content-type": "application/json" }) }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (optional && response.status === 404) { await response.body?.cancel(); return null; } if (!response.ok) { await response.body?.cancel(); throw Error(); } return await boundedJson(response, 1024 * 1024);
    } catch { throw Error("GitHub registry request failed; inspect remote state before repeating a publication."); }
  };
  const repoPath = "/repos/" + plan.registry, repo = z.object({ full_name: z.string(), default_branch: z.string().min(1).max(200) }).parse(await api(repoPath)); if (repo.full_name.toLowerCase() !== plan.registry) throw Error("Registry repository identity changed.");
  const base = z.object({ object: z.object({ sha: Sha }) }).parse(await api(repoPath + "/git/ref/heads/" + encodeURIComponent(repo.default_branch))).object.sha;
  const tree = z.object({ tree: z.object({ sha: Sha }) }).parse(await api(repoPath + "/git/commits/" + base)).tree.sha;
  const registration = await api(repoPath + "/contents/publishers/" + plan.preview.publisher + ".json?ref=" + base, "GET", undefined, true);
  let newPublisher = false;
  if (registration === null) newPublisher = true;
  else { const file = z.object({ type: z.literal("file"), encoding: z.literal("base64"), content: z.string().max(65536) }).parse(registration), profile = PublisherKeys.parse(JSON.parse(Buffer.from(file.content, "base64").toString())); if (profile.namespace !== plan.preview.publisher || !profile.keys.some(key => key.id === publicKeyId(key.key) && key.id === plan.preview.publisherKeyId && publicPem(key.key) === inspected.publisherKey)) throw Error("Publisher key is not registered to this registry namespace."); }
  const login = Name.parse(z.object({ login: Name }).parse(await api("/user")).login).toLowerCase(), fork = login + "/" + plan.registry.split("/")[1], forkPath = "/repos/" + fork;
  const forkInfo = fork === plan.registry ? { full_name: plan.registry, fork: false } : await api(forkPath, "GET", undefined, true);
  const checkFork = (value: unknown) => { const info = z.object({ full_name: z.string(), fork: z.boolean(), parent: z.object({ full_name: z.string() }).optional() }).parse(value); if (info.full_name.toLowerCase() !== fork || fork !== plan.registry && (!info.fork || info.parent?.full_name.toLowerCase() !== plan.registry)) throw Error("Publication fork does not belong to this registry and operator."); };
  if (forkInfo) { checkFork(forkInfo); if (await api(forkPath + "/git/ref/heads/" + encodeURIComponent(plan.branch), "GET", undefined, true)) throw Error("A publication branch already exists. Inspect it; it will not be overwritten."); }
  const claim = options.store.claim(plan.registry, plan.digest); if (claim.kind === "existing") return { ...claim.record, state: claim.record.state === "sending" ? "uncertain" : claim.record.state };
  try {
    if (!forkInfo) { await api(repoPath + "/forks", "POST", { default_branch_only: true }); let ready: unknown; for (let attempt = 0; attempt < 5; attempt++) { ready = await api(forkPath, "GET", undefined, true); if (ready) break; await new Promise(resolve => setTimeout(resolve, 1000)); } checkFork(ready); if (await api(forkPath + "/git/ref/heads/" + encodeURIComponent(plan.branch), "GET", undefined, true)) throw Error("Publication branch already exists."); }
    const contents = [{ path: plan.preview.paths[0]!, bytes: plan.bytes }, { path: plan.preview.paths[1]!, bytes: Buffer.from(canonical({ format: 1, registry: plan.registry, archiveDigest: plan.digest, contentDigest: inspected.contentDigest, publisher: plan.preview.publisher, name: plan.preview.name, version: plan.preview.version, publisherKeyId: plan.preview.publisherKeyId, status: "pending" })) }];
    if (newPublisher) contents.push({ path: "publishers/" + plan.preview.publisher + ".json", bytes: Buffer.from(canonical({ format: 1, namespace: plan.preview.publisher, keys: [{ id: plan.preview.publisherKeyId, key: inspected.publisherKey }] })) });
    const entries: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
    for (const file of contents) { const blob = z.object({ sha: Sha }).parse(await api(forkPath + "/git/blobs", "POST", { content: file.bytes.toString("base64"), encoding: "base64" })); entries.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha }); }
    const proposedTree = z.object({ sha: Sha }).parse(await api(forkPath + "/git/trees", "POST", { base_tree: tree, tree: entries }));
    const commit = z.object({ sha: Sha }).parse(await api(forkPath + "/git/commits", "POST", { message: `Submit ${plan.preview.publisher}/${plan.preview.name}@${plan.preview.version}`, tree: proposedTree.sha, parents: [base] }));
    const ref = z.object({ ref: z.string(), object: z.object({ sha: Sha }) }).parse(await api(forkPath + "/git/refs", "POST", { ref: "refs/heads/" + plan.branch, sha: commit.sha })); if (ref.ref !== "refs/heads/" + plan.branch || ref.object.sha !== commit.sha) throw Error("Publication branch did not match its commit.");
    const result = z.object({ number: z.number().int().positive() }).parse(await api(repoPath + "/pulls", "POST", { title: `Submit ${plan.preview.publisher}/${plan.preview.name}@${plan.preview.version}`, head: login + ":" + plan.branch, base: repo.default_branch, body: `Package proposal; scan, marketplace countersignature and listing are pending.\n\nArchive SHA-256: ${plan.digest}\nContent SHA-256: ${inspected.contentDigest}\nPublisher key: ${plan.preview.publisherKeyId}\n${newPublisher ? "New namespace/key claim requires registry approval.\n" : ""}\nRequested capabilities:\n\n\`\`\`json\n${JSON.stringify(plan.preview.capabilities, null, 2)}\n\`\`\`\n` }));
    return options.store.settle(claim.record, "submitted", `https://github.com/${plan.registry}/pull/${result.number}`);
  } catch { return options.store.settle(claim.record, "uncertain", null); }
}
