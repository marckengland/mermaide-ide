import { Attention } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AttentionCard } from "../../webview/chat/AttentionCards.tsx";

it("renders both session and shared monthly limits with their reviewed identities and charges", () => {
  const base = { scopeRef: null, workspaceHash: null, timezone: "UTC", limitUsd: 1, enabled: true, period: "2026-11", spentUsd: 0.8, reservedUsd: 0.1, unresolvedCalls: 1, breaches: 0 };
  const limits = [{ ...base, id: "session-limit", scope: "session", scopeRef: "session-target", revision: 2 }, { ...base, id: "shared-month", scope: "month", revision: 4 }];
  const card = Attention.parse({ id: "att_00000000000000000000000000000002", sessionId: "ses_00000000000000000000000001", turnId: null, kind: "budget", status: "pending", summary: "Budget decision", allowText: true, answer: null, createdAt: "2026-11-03T04:00:00.000Z", resolvedAt: null,
    options: [{ id: "allow_once", label: "Allow this call" }],
    detail: { budgetId: "session-limit", scope: "session", limitUsd: 1, spentUsd: 0.8, projectedUsd: 1.2, limits },
  });
  const html = renderToStaticMarkup(<AttentionCard card={card} elsewhere={undefined} onAnswer={async () => null} onOpen={() => undefined} />);
  for (const text of ["session-target", "shared-month", "2026-11", "Revision 2", "Revision 4", "all limits", "unresolved"]) expect(html).toContain(text);
});

it("shows missing prices and the safety reservation separately, with an explicit USD limit input", () => {
  const card = Attention.parse({ id: "att_00000000000000000000000000000001", sessionId: "ses_00000000000000000000000001", turnId: null, kind: "budget", status: "pending", summary: "A budget decision is needed.", allowText: true, answer: null, createdAt: "2026-11-03T04:00:00.000Z", resolvedAt: null,
    options: ["raise", "allow_once", "cheaper", "stop"].map(id => ({ id, label: id })),
    detail: { budgetId: "daily", scope: "day", limitUsd: 1, spentUsd: 0.8, projectedUsd: null, reservedUsd: 0.1, reservationUsd: null, unresolvedCalls: 1, reason: "The model has no prices." },
  });
  const html = renderToStaticMarkup(<AttentionCard card={card} elsewhere={undefined} onAnswer={async () => null} onOpen={() => undefined} />);
  expect(html).toContain("Unknown");
  expect(html).toContain("New limit (USD)");
  expect(html).toContain("Reserved for other calls");
  expect(html).toContain("Safety reservation for this call");
  expect(html).toContain("The model has no prices.");
  expect(html).not.toContain("Type an answer");
});
