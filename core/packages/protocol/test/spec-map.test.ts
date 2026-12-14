import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.ts";

describe("Spec Map protocol", () => {
  it("exports a strict read-only bounded query and route", () => {
    expect(protocol).toHaveProperty("SpecMapQuery");
    const { SpecMapQuery, routes } = protocol;
    expect(SpecMapQuery.parse({})).toEqual({});
    expect(SpecMapQuery.parse({ limit: "60", criterion: "R3.10" })).toEqual({ limit: 60, criterion: "R3.10" });
    for (const query of [{ limit: 201 }, { limit: 0 }, { state: "done" }, { path: "secret" }]) expect(SpecMapQuery.safeParse(query).success).toBe(false);
    expect(routes.getSpecMap).toMatchObject({ method: "GET", path: "/mermaide/v1/specs/:id/map" });
  });
  it("rejects source paths outside the workspace and inverted locations", () => {
    expect(protocol).toHaveProperty("SpecMapSource");
    const source = { file: ".kiro/specs/a/tasks.md", line: 0, endLine: 1, sha256: "a".repeat(64) };
    expect(protocol.SpecMapSource.safeParse(source).success).toBe(true);
    for (const file of ["/tmp/a", "../a", "a/../../b", "C:\\secret", "a\\b"]) expect(protocol.SpecMapSource.safeParse({ ...source, file }).success).toBe(false);
    expect(protocol.SpecMapSource.safeParse({ ...source, endLine: -1 }).success).toBe(false);
  });
});
