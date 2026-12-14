import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MarketplaceService } from "../../src/marketplace/service.ts";
import { marketplaceFixture } from "./support.ts";
it("reclaims expired declined archives while retaining installed and live-review bytes", async () => {
 const h = await marketplaceFixture(), service = new MarketplaceService(h.options), files = () => readdirSync(join(h.root, "archives"));
 try {
  h.addVersion("1.1.0"); await h.publish(); await service.refresh();
  await service.prepare({ id: "package:acme/hello", operation: "install", version: "1.0.0" });
  await service.prepare({ id: "package:acme/hello", operation: "install", version: "1.1.0" }); expect(files()).toHaveLength(2);
  h.advance(300001); const reviewed = await service.prepare({ id: "package:acme/hello", operation: "install", version: "1.1.0" }); expect(files()).toHaveLength(1);
  await service.apply({ review: reviewed.id, digest: reviewed.digest, reviewed: true }); expect(files()).toHaveLength(1);
 } finally { await service.close(); h.close(); }
});
it("reclaims superseded installed bytes after a successful update and abandoned bytes on restart", async () => {
 const h = await marketplaceFixture(); let service = new MarketplaceService(h.options); const files = () => readdirSync(join(h.root, "archives"));
 try {
  await service.refresh(); let review = await service.prepare({ id: "package:acme/hello", operation: "install" }); await service.apply({ review: review.id, digest: review.digest, reviewed: true });
  h.addVersion("1.1.0"); await h.publish(); await service.refresh(); review = await service.prepare({ id: "package:acme/hello", operation: "update" });
  expect(files()).toHaveLength(2); await service.apply({ review: review.id, digest: review.digest, reviewed: true }); expect(files()).toHaveLength(1);
  await service.close(); service = new MarketplaceService(h.options); await service.start(); expect(files()).toHaveLength(1);
  review = await service.prepare({ id: "package:acme/hello", operation: "remove" }); await service.apply({ review: review.id, digest: review.digest, reviewed: true }); expect(files()).toHaveLength(0);
 } finally { await service.close(); h.close(); }
});
it("drops abandoned review references on restart but keeps installed archives", async () => {
 const h = await marketplaceFixture(); let service = new MarketplaceService(h.options); const files = () => readdirSync(join(h.root, "archives"));
 try { await service.refresh(); await service.prepare({ id: "package:acme/hello", operation: "install" }); expect(files()).toHaveLength(1); await service.close(); service = new MarketplaceService(h.options); await service.start(); expect(files()).toHaveLength(0); }
 finally { await service.close(); h.close(); }
});
