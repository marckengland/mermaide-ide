import { expect, it } from "vitest";
import { portOffsets } from "../../src/worktree/ports.ts";

it.each(["base", "BASE"])("reserves MERMAIDE_PORT_BASE against project port name %s", name => {
  expect(() => portOffsets({ devPort: 3000, ports: { [name]: 3001 } })).toThrow(/reserved|port name/i);
});

it("refuses more named ports than a worktree block can contain", () => {
  const ports = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`role${index}`, 3000 + index]));
  expect(() => portOffsets({ devPort: 3000, ports })).toThrow(/ten/i);
});
