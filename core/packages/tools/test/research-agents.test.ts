import { expect, it } from "vitest";
import { AgentRegistry, agentAllows } from "@mermaide/engine";

it("requires the web category for research, including inherited agent restrictions", () => {
  const base = new AgentRegistry().resolve("build");
  for (const name of ["webfetch", "websearch"]) {
    expect(agentAllows({ ...base, toolTags: ["read"] }, "read-only", name)).toBe(false);
    expect(agentAllows({ ...base, toolTags: ["web"] }, "read-only", name)).toBe(true);
    expect(agentAllows({ ...base, toolTags: ["web"], inheritedToolTags: ["read"] }, "read-only", name)).toBe(false);
  }
});
