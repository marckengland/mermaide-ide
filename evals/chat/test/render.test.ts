import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { replyRenderer } from "../render.ts";
it("renders numeric replies with the production table, Mermaid and strict CSP", async () => {
 const directory = mkdtempSync(path.join(tmpdir(), "mermaide-live-render-"));
 let renderer: Awaited<ReturnType<typeof replyRenderer>> | undefined;
 try {
  renderer = await replyRenderer(directory);
  const view = await renderer.render("chart", 'Requests rose from 10 to 30.\n\n| Day | Requests |\n|---|---|\n| Mon | 10 |\n| Tue | 20 |\n| Wed | 30 |\n\n```mermaid\nxychart-beta\nx-axis [Mon, Tue, Wed]\ny-axis "Requests (count)" 0 --> 30\nbar [10, 20, 30]\n```', 1);
  expect(view.rendered, JSON.stringify(view)).toBe(true); expect(view.diagrams).toBe(1); expect(view.tables).toBe(1); expect(view.problems).toEqual([]); expect(view.text).toContain("Requests rose from 10 to 30.");
 } finally { await renderer?.close(); rmSync(directory, { recursive: true, force: true }); }
}, 45000);
