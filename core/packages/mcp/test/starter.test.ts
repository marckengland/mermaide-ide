// Task 4.7 (stage 3): the starter MCP pack (R6.6). registry/mcp-starter.json must match its JSON
// Schema (each entry a valid settings/mcp.json server), use secrets only as the `$env:` names it
// lists, pin every npx package, hold nothing the secret scanner flags, and install into a
// settings/mcp.json without touching what's there.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Redactor, SECRET_REFERENCE } from "@mermaide/policy";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import { validateData } from "../../../../schemas/validate.mjs";
import { installStarter, STARTER_PACK } from "../src/index.ts";

const read = (relative: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8"));
const packFile = "../../../../registry/mcp-starter.json";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-mcp-starter-"));
  dirs.push(dir);
  return join(dir, ".mermaide", "settings", "mcp.json");
};

describe("registry/mcp-starter.json", () => {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
  addFormats(ajv);
  ajv.addSchema(read("../../../../schemas/v1/mcp.schema.json") as object);
  const validate = ajv.compile(read("../../../../registry/mcp-starter.schema.json") as object);

  it("matches its schema, and each entry is a valid settings/mcp.json server", () => {
    const pack = read(packFile);
    expect(validate(pack), JSON.stringify(validate.errors)).toBe(true);
    for (const entry of STARTER_PACK) expect(validateData("mcp", { mcpServers: { [entry.id]: entry.mcpServer } })).toEqual([]);
  });

  it("has GitHub, Playwright, and a database server as starters, and hosted docs only as an add-on", () => {
    expect(STARTER_PACK.filter((entry) => entry.category === "starter").map((entry) => entry.id)).toEqual(["github", "playwright", "dbhub"]);
    expect(STARTER_PACK.find((entry) => entry.id === "context7")?.category).toBe("add-on");
  });

  it("uses secrets only as the $env: names it lists, pins npx packages, and holds nothing the scanner flags", () => {
    for (const entry of STARTER_PACK) {
      const text = JSON.stringify(entry.mcpServer);
      const referenced = [...text.matchAll(SECRET_REFERENCE)].map((match) => match[1]);
      expect(new Set(referenced), entry.id).toEqual(new Set(entry.keys));
      const args = Array.isArray(entry.mcpServer.args) ? entry.mcpServer.args.map(String) : [];
      if (entry.mcpServer.command === "npx") expect(args.filter((arg) => !arg.startsWith("-")).at(0), entry.id).toMatch(/^(@[a-z0-9-]+\/)?[a-z0-9-]+@\d+\.\d+\.\d+$/);
    }
    const redacted = new Redactor().redact(readFileSync(fileURLToPath(new URL(packFile, import.meta.url)), "utf8"));
    expect(redacted.findings).toEqual([]);
  });
});

describe("installStarter", () => {
  const github = STARTER_PACK.find((entry) => entry.id === "github");
  if (!github) throw new Error("the pack has no github entry");

  it("creates a missing file, then adds to an existing one keeping its other servers and fields", () => {
    const file = tempFile();
    expect(installStarter({ entry: github, file })).toEqual({ ok: true, value: { path: file } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { github: github.mcpServer } });
    writeFileSync(file, JSON.stringify({ version: 1, mcpServers: { mine: { command: "node", args: ["x.js"], autoApprove: ["a"] } } }));
    const playwright = STARTER_PACK.find((entry) => entry.id === "playwright");
    if (!playwright) throw new Error("no playwright entry");
    expect(installStarter({ entry: playwright, file }).ok).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, mcpServers: { mine: { command: "node", args: ["x.js"], autoApprove: ["a"] }, playwright: playwright.mcpServer } });
  });

  it("refuses a name that's there, a broken file, and an entry that wouldn't validate, leaving the file as it was", () => {
    const file = tempFile();
    installStarter({ entry: github, file });
    const before = readFileSync(file, "utf8");
    expect(installStarter({ entry: github, file })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(installStarter({ entry: { ...github, id: "other", mcpServer: { command: "x", url: "https://example.com" } }, file })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(readFileSync(file, "utf8")).toBe(before);
    writeFileSync(file, "{ not json");
    expect(installStarter({ entry: github, file })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
  it("never adds to an mcp.json from a newer Mermaide (R52.1)", () => {
    const file = tempFile();
    const newer = `${JSON.stringify({ version: 2, mcpServers: { mine: { command: "node" } } }, null, 2)}\n`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, newer);
    expect(installStarter({ entry: github, file })).toMatchObject({ ok: false, error: { kind: "conflict", message: expect.stringContaining("newer than this build of Mermaide") } });
    expect(readFileSync(file, "utf8")).toBe(newer);
  });
});
