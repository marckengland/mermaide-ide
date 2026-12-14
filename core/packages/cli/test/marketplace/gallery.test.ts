import { expect, it } from "vitest";
import { MarketplaceGallery } from "../../src/marketplace/gallery.ts";
const entry = { namespace: "acme", name: "sample", version: "1.0.0", description: "Editor helper", verified: true, downloadCount: 25, targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/api/acme/sample/1.0.0/file/acme.sample-1.0.0.vsix" }, engines: { vscode: "^1.100.0" }, license: "MIT", dependencies: [], bundledExtensions: [], files: { changelog: "https://open-vsx.org/api/acme/sample/1.0.0/file/CHANGELOG.md" } };
function fixture(overrides: Record<string, unknown> = {}) {
 const requests: string[] = [], values = new Map<string, unknown>([["/api/-/search?query=hello&size=25&offset=0", { extensions: [entry], offset: 0, totalSize: 1 }], ["/api/acme", { name: "acme", verified: true }], ["/api/acme/sample/1.0.0", { ...entry, ...overrides }]]);
 const gallery = new MarketplaceGallery({ async fetch(url) { requests.push(url); const u = new URL(url), value = values.get(u.pathname + u.search); return value ? new Response(JSON.stringify(value)) : u.pathname.endsWith("CHANGELOG.md") ? new Response("# Changes\nA reviewed change.") : new Response(null, { status: 404 }); } }, new AbortController().signal, "1.109.0");
 return { gallery, requests };
}
it("keeps editor identities and unavailable scan/capabilities separate from signed packages", async () => {
 const h = fixture(), list = await h.gallery.search({ query: "hello" });
 expect(list.items[0]).toMatchObject({ id: "editor:acme.sample", source: "editor", scan: "unavailable", capabilities: null, installCount: 25, verifiedDomain: null });
 const item = await h.gallery.inspect("editor:acme.sample", "1.0.0");
 expect(item).toMatchObject({ compatible: true, license: "MIT", changelog: "# Changes\nA reviewed change." });
 expect(h.requests.every(url => new URL(url).origin === "https://open-vsx.org")).toBe(true);
});
it.each([{ dependencies: ["other.extension"] }, { targetPlatform: "darwin-arm64" }, { downloads: {} }, { engines: { vscode: ">=9" } }, { namespace: "other" }])("refuses an unreviewed dependency, platform, incompatible engine or different identity: %j", async override => {
 const h = fixture(override); await expect(h.gallery.inspect("editor:acme.sample", "1.0.0")).rejects.toThrow();
});
it("does not follow catalog-provided external changelog URLs", async () => {
 const h = fixture({ files: { changelog: "https://evil.example/leak" } });
 expect((await h.gallery.inspect("editor:acme.sample", "1.0.0")).changelog).toBeNull();
 expect(h.requests.some(url => url.includes("evil.example"))).toBe(false);
});
