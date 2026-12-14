import type { z } from "zod";
import type { MarketplaceQuery, MarketplaceList, MarketplaceReview, MarketplaceApplied, PrepareMarketplace, ApplyMarketplace, MarketplaceReportRequest, MarketplaceReport, MarketplaceItem, MarketplaceContributions } from "@mermaide/protocol";
/** The port is scoped to the Core's already-owned workspace. */
export interface MarketplacePort {
 list(input: MarketplaceQuery): Promise<z.infer<typeof MarketplaceList>>;
 refresh(): Promise<void>;
 prepare(input: PrepareMarketplace): Promise<MarketplaceReview>;
 apply(input: ApplyMarketplace): Promise<MarketplaceApplied>;
 report(input: z.infer<typeof MarketplaceReportRequest>): z.infer<typeof MarketplaceReport>;
 item(id: string, version: string): MarketplaceItem;
 editor(id: string, version: string): Promise<MarketplaceItem>;
 contributions?(): z.infer<typeof MarketplaceContributions>;
}
