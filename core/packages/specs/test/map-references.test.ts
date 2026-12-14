import { expect, it } from "vitest";
import { referencedIds } from "../src/index.ts";

it("preserves explicit criterion ranges in declared coverage", () => {
  for (const text of ["R3.10–R3.17", "R3.10-3.17", "_Requirements: 3.10–3.17_", "Requirements: 3.1, 3.10–3.17"]) {
    const ids = referencedIds(text);
    for (let criterion = 10; criterion <= 17; criterion++) expect(ids.has(`3.${criterion}`)).toBe(true);
    expect(ids.has("3")).toBe(false);
  }
});
it("keeps a broad requirement broad and does not expand malformed or unbounded ranges", () => {
  expect([...referencedIds("R3")]).toEqual(["3"]);
  expect(referencedIds("R3.17–R3.10").has("3.11")).toBe(false);
  expect(referencedIds("R3.10–R4.17").has("3.11")).toBe(false);
  expect(referencedIds("R3.1–R3.999999999").size).toBeLessThan(10);
  expect(referencedIds("Version 3.10–3.17").size).toBe(0);
});
