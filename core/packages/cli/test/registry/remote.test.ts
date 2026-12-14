import { createHash } from "node:crypto";
import { readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registryFixture } from "./support.ts";
import { collectPullRequest } from "../../src/registry/remote.ts";

it("rejects any PR change outside package data before reading blobs or creating a proposal", async () => {
  const h = registryFixture(), output = join(h.root, "proposal"); let blobReads = 0;
  const base = "1".repeat(40), head = "2".repeat(40), baseTree = "3".repeat(40), headTree = "4".repeat(40);
  const fetcher: typeof fetch = async input => {
    const url = String(input); expect(url.startsWith("https://api.github.com/repos/mermaide/registry/")).toBe(true);
    if (url.endsWith("/pulls/1")) return Response.json({ state: "open", base: { sha: base }, head: { sha: head } });
    if (url.endsWith("/git/commits/" + base)) return Response.json({ sha: base, tree: { sha: baseTree } });
    if (url.endsWith("/git/commits/" + head)) return Response.json({ sha: head, tree: { sha: headTree } });
    if (url.includes("/git/trees/" + baseTree)) return Response.json({ truncated: false, tree: [] });
    if (url.includes("/git/trees/" + headTree)) return Response.json({ truncated: false, tree: [{ path: ".github/workflows/scan.yml", type: "blob", mode: "100644", sha: "5".repeat(40), size: 12 }] });
    blobReads++; throw Error("Unexpected download");
  };
  try { await expect(collectPullRequest({ source: h.source, output, number: 1, base, head, fetch: fetcher })).rejects.toThrow(); expect(blobReads).toBe(0); expect(existsSync(output)).toBe(false); }
  finally { rmSync(h.root, { recursive: true, force: true }); }
});
it("downloads only blob-bound proposal data and keeps protected authorizations from the base checkout", async () => {
  const h = registryFixture(), output = join(h.root, "proposal");
  const base = "1".repeat(40), head = "2".repeat(40), baseTree = "3".repeat(40), headTree = "4".repeat(40), path = `submissions/acme/hello/1.0.0/${h.digest}.mpkg`;
  const metadataPath = path.slice(0, -5) + ".json", metadata = readFileSync(join(h.source, metadataPath));
  const hash = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const blobs = new Map([[hash(h.bytes), h.bytes], [hash(metadata), metadata]]);
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    if (url.endsWith("/pulls/1")) return Response.json({ state: "open", base: { sha: base }, head: { sha: head } });
    if (url.endsWith("/git/commits/" + base)) return Response.json({ sha: base, tree: { sha: baseTree } });
    if (url.endsWith("/git/commits/" + head)) return Response.json({ sha: head, tree: { sha: headTree } });
    if (url.includes("/git/trees/" + baseTree)) return Response.json({ truncated: false, tree: [] });
    if (url.includes("/git/trees/" + headTree)) return Response.json({ truncated: false, tree: [{ path, type: "blob", mode: "100644", sha: hash(h.bytes), size: h.bytes.length }, { path: metadataPath, type: "blob", mode: "100644", sha: hash(metadata), size: metadata.length }] });
    const sha = url.split("/").at(-1)!, bytes = blobs.get(sha); if (!bytes) throw Error("Unexpected blob");
    return Response.json({ sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
  };
  try {
    await collectPullRequest({ source: h.source, output, number: 1, base, head, fetch: fetcher });
    expect(readFileSync(join(output, path))).toEqual(h.bytes);
    expect(readFileSync(join(output, "trust/publishers.json"))).toEqual(readFileSync(join(h.source, "trust/publishers.json")));
    expect(existsSync(join(output, "registry-tool.mjs"))).toBe(false);
  } finally { rmSync(h.root, { recursive: true, force: true }); }
});

it("refuses expired deployment metadata before contacting a publication endpoint", async () => {
  const h = registryFixture(), site = join(h.root, "site"), receipt = join(h.root, "receipt.json"); let requests = 0;
  const { releaseRepository } = await import("../../src/registry/repository.ts"), { publishSite } = await import("../../src/registry/remote.ts");
  const { writeFileSync } = await import("node:fs");
  try {
    await releaseRepository({ ...h, output: site, key: h.marketplace.privateKey });
    writeFileSync(receipt, JSON.stringify({ format: 1, registry: h.settings.registry, head: null }));
    await expect(publishSite({ source: h.source, site, receipt, token: "synthetic-test-token", now: new Date("2026-11-17T00:00:00Z"), fetch: async () => { requests++; throw Error("Must not contact publication endpoint"); } })).rejects.toThrow();
    expect(requests).toBe(0);
  } finally { rmSync(h.root, { recursive: true, force: true }); }
});

it("publishes only the reviewed static tree to gh-pages and explicitly requests the configured Pages build", async () => {
  const h = registryFixture(), site = join(h.root, "site"), receipt = join(h.root, "receipt.json");
  const { releaseRepository } = await import("../../src/registry/repository.ts"), { publishSite } = await import("../../src/registry/remote.ts"), { writeFileSync } = await import("node:fs");
  const commit = "a".repeat(40), tree = "b".repeat(40); let head: string | null = null, buildRequests = 0; const paths: string[] = [], writes: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input), path = new URL(url).pathname.replace("/repos/mermaide/registry", ""), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    expect(new URL(url).origin).toBe("https://api.github.com");
    if (body) writes.push(path);
    if (path === "/git/ref/heads/gh-pages") return head ? Response.json({ object: { type: "commit", sha: head } }) : new Response(null, { status: 404 });
    if (path === "/git/blobs") { const bytes = Buffer.from(body.content, "base64"); return Response.json({ sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") }); }
    if (path === "/git/trees") { paths.push(...body.tree.map((entry: { path: string }) => entry.path)); expect(body.base_tree).toBeUndefined(); return Response.json({ sha: tree }); }
    if (path === "/git/commits") { expect(body.parents).toEqual([]); expect(body.tree).toBe(tree); return Response.json({ sha: commit }); }
    if (path === "/git/refs") { expect(body).toEqual({ ref: "refs/heads/gh-pages", sha: commit }); head = commit; return Response.json({}); }
    if (path === "/pages") return Response.json({ source: { branch: "gh-pages", path: "/" }, cname: "mermaide.marckengland.com", https_enforced: true });
    if (path === "/pages/builds") { buildRequests++; return Response.json({ status: "queued" }); }
    throw Error("Unexpected endpoint");
  };
  try {
    await releaseRepository({ ...h, output: site, key: h.marketplace.privateKey }); writeFileSync(receipt, JSON.stringify({ format: 1, registry: h.settings.registry, head: null }));
    const result = await publishSite({ source: h.source, site, receipt, token: "synthetic-test-token", now: h.now, fetch: fetcher });
    expect(result.status).toBe("pages-build-requested"); expect(buildRequests).toBe(1); expect(paths).toContain("registry/v1/index.json"); expect(paths).toContain("registry/v1/revocations.json"); expect(paths.some(path => path.startsWith("registry/v1/packages/"))).toBe(true); expect(writes).not.toContain("/git/refs/heads/main");
  } finally { rmSync(h.root, { recursive: true, force: true }); }
});
