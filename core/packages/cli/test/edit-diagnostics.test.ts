import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { LspService } from "@mermaide/lsp";
import { editDiagnostics } from "../src/edit-diagnostics.ts";

it("validates the admitted text snapshot without asking the language service to reread disk", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "edit-diagnostics-"))), file = join(root, "a.fake");
  const text = "admitted snapshot\n";
  writeFileSync(file, text);
  const diagnose = vi.fn(async () => ({ kind: "ok", diagnostics: [], server: "fake" }));
  const diagnoseText = vi.fn(async () => ({ kind: "no_server", message: "No versioned diagnostics available." }));
  try {
    const validate = editDiagnostics({ diagnose, diagnoseText } as unknown as LspService);
    expect(await validate(file, text)).toEqual({ available: false, errors: [] });
    expect(diagnoseText).toHaveBeenCalledWith(file, text, { timeoutMs: 2000 });
    expect(diagnose).not.toHaveBeenCalled();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
