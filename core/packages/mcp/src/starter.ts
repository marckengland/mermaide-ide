// The starter MCP pack (R6.6; design: "Starter pack"): registry/mcp-starter.json, bundled into
// the Core, offered by the MCP view and added in one click to the workspace's or the user's
// `.mermaide/settings/mcp.json`. The entry is merged into the file's `mcpServers` (the file is
// created when missing), the whole file is validated against schemas/v1/mcp.schema.json before
// it's written, and it's written atomically (a temp file renamed into place). The file keeps
// only `$env:` references; the keys themselves go in the keychain or the environment.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prepareConfigWrite } from "@mermaide/config";
import type { ConfigScope, McpStarterView } from "@mermaide/protocol";
import { z } from "zod";
import { validateData } from "../../../../schemas/validate.mjs";
import packJson from "../../../../registry/mcp-starter.json" with { type: "json" };
import type { ManagerError } from "./manager.ts";

const StarterEntry = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  name: z.string().min(1),
  description: z.string().min(1),
  category: z.enum(["starter", "add-on"]),
  license: z.string().min(1),
  source: z.string().url(),
  keys: z.array(z.string()),
  mcpServer: z.record(z.string(), z.unknown()),
});
export type StarterEntry = z.infer<typeof StarterEntry>;
const StarterPack = z.object({ version: z.literal(1), entries: z.array(StarterEntry) });

/** The bundled pack (registry/mcp-starter.json; its JSON Schema check runs in the tests). */
export const STARTER_PACK: readonly StarterEntry[] = StarterPack.parse(packJson).entries;

export const starterView = (entry: StarterEntry, installed: readonly ConfigScope[]): McpStarterView => ({
  id: entry.id,
  name: entry.name,
  description: entry.description,
  category: entry.category,
  license: entry.license,
  source: entry.source,
  transport: "url" in entry.mcpServer ? "http" : "stdio",
  keys: [...entry.keys],
  installed: [...installed],
});

/** A server by that name is already there (409), or the file couldn't be written (500). */
export type StarterError = ManagerError | { readonly kind: "conflict" | "storage"; readonly message: string };
export type InstallResult = { readonly ok: true; readonly value: { readonly path: string } } | { readonly ok: false; readonly error: StarterError };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Add `entry` to the settings/mcp.json at `file` under its id. A file that isn't a JSON object,
 * already has a server by that name, or wouldn't validate with it added is left as it was.
 */
export function installStarter(input: { readonly entry: StarterEntry; readonly file: string }): InstallResult {
  const { entry, file } = input;
  // An mcp.json from a newer Mermaide is read-only (R52.1): the starter isn't added to it.
  const writable = prepareConfigWrite({ file, schema: "mcp" });
  if (!writable.ok) return { ok: false, error: { kind: "conflict", message: writable.message } };
  let document: Record<string, unknown> = { mcpServers: {} };
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      return { ok: false, error: { kind: "invalid_input", message: `${file} isn't valid JSON (${error instanceof Error ? error.message : String(error)}); fix it before adding a server.` } };
    }
    if (!isRecord(parsed)) return { ok: false, error: { kind: "invalid_input", message: `${file} isn't a JSON object; fix it before adding a server.` } };
    document = parsed;
  }
  const servers = document.mcpServers ?? {};
  if (!isRecord(servers)) return { ok: false, error: { kind: "invalid_input", message: `mcpServers in ${file} isn't an object; fix it before adding a server.` } };
  if (Object.hasOwn(servers, entry.id)) return { ok: false, error: { kind: "conflict", message: `${file} already has an MCP server named ${entry.id}.` } };
  const next = { ...document, mcpServers: { ...servers, [entry.id]: entry.mcpServer } };
  const errors = validateData("mcp", next);
  if (errors.length > 0) return { ok: false, error: { kind: "invalid_input", message: `Adding ${entry.id} would make ${file} invalid: ${errors.join("; ")}` } };
  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.mcp.json.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    return { ok: false, error: { kind: "storage", message: `${file} couldn't be written: ${error instanceof Error ? error.message : String(error)}` } };
  }
  return { ok: true, value: { path: file } };
}
