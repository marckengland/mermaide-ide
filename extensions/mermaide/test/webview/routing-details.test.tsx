import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RoutingDecision } from "@mermaide/protocol";
import { RoutingDetails } from "../../webview/chat/RoutingDetails.tsx";

const decision = RoutingDecision.parse({ id: "one", sessionId: "ses_0000000000000000000000000a", turnId: "trn_0000000000000000000000000a", step: 1, model: "test/second", role: "frontend", reason: "fallback:server", estimatedCost: null, alternatives: [{ model: "test/first", available: false, estimatedCost: null }], at: "2026-11-03T00:00:00.000Z" });
it("shows the actual model, reason, alternatives and unknown cost without inventing zero", () => {
  const html = renderToStaticMarkup(<RoutingDetails decisions={[decision]} />);
  for (const value of ["Model details", "test/second", "frontend", "fallback:server", "Estimated cost unknown", "test/first", "Unavailable"]) expect(html).toContain(value);
  expect(html).not.toContain("$0.000000");
  expect(html).toContain("<details"); expect(html).toContain("<summary");
});
it("labels known costs as uncached estimates and renders no empty disclosure", () => {
  const html = renderToStaticMarkup(<RoutingDetails decisions={[{ ...decision, estimatedCost: 0.012 }]} />);
  expect(html).toContain("Estimated uncached cost"); expect(html).toContain("$0.012000");
  expect(renderToStaticMarkup(<RoutingDetails decisions={[]} />)).toBe("");
});
it('distinguishes observed-cache estimates and class evidence from uncached estimates', () => {
  const html = renderToStaticMarkup(<RoutingDetails decisions={[{ ...decision, reason: 'cache-keep', taskClass: 'frontend:task:S', expectedSuccess: 0.9, estimatedCost: 0.002 }]} />);
  expect(html).toContain('frontend:task:S'); expect(html).toContain('90%'); expect(html).toContain('Estimated call cost'); expect(html).not.toContain('Estimated uncached cost');
});
