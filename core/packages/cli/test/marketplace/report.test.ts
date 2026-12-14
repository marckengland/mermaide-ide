import { expect, it } from "vitest";
import { MarketplaceService } from "../../src/marketplace/service.ts";
import { marketplaceFixture } from "./support.ts";
it("prepares a fixed selected-package issue destination without posting or including local state", async () => {
 const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
 try {
  await service.refresh(); const before = h.requests.length;
  const result = service.report({ id: "package:acme/hello", version: "1.0.0" }), url = new URL(result.url);
  expect(url.origin + url.pathname).toBe("https://github.com/mermaide/registry/issues/new");
  expect(url.searchParams.get("title")).toContain("acme/hello@1.0.0"); expect(h.requests).toHaveLength(before);
  expect(() => service.report({ id: "package:other/unknown", version: "1.0.0" })).toThrow();
 } finally { await service.close(); h.close(); }
});
it("prepares editor reports at the fixed Open VSX entry without accepting an arbitrary destination", async () => {
 const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
 try { expect(service.report({ id: "editor:acme.sample", version: "1.0.0" }).url).toBe("https://open-vsx.org/extension/acme/sample"); expect(h.requests).toEqual([]); }
 finally { await service.close(); h.close(); }
});
