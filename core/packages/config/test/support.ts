// Test support: real temp folders for a workspace, a home, and a user config folder, and a fixture
// connector that reports fixed items (the real Kiro and AGENTS.md connectors are task 4.2).
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigItem, ConfigScope, Connector, ConnectorId, ConnectorLoad } from "../src/index.ts";

export interface Dirs {
  readonly root: string;
  readonly workspace: string;
  readonly home: string;
  readonly userDir: string;
}

export function tempDirs(): Dirs {
  // Canonical, as ConfigService resolves its roots: the native realpath expands Windows 8.3 short
  // names (C:\Users\RUNNER~1), which the JS one keeps.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-config-")));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const userDir = path.join(home, ".mermaide");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userDir, { recursive: true });
  return { root, workspace, home, userDir };
}

/** Write files under a folder: `{ "steering/tech.md": "…" }`. Objects are written as JSON. */
export function writeTree(dir: string, files: Readonly<Record<string, string | object>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

/** A connector whose items per root are given by the test. It's detected where it has a load. */
export class FixtureConnector implements Connector {
  readonly id: ConnectorId;
  readonly modes = ["off", "read"] as const;
  readonly #loads: ReadonlyMap<string, (scope: ConfigScope) => ConnectorLoad>;
  loadsCalled = 0;
  constructor(id: ConnectorId, loads: ReadonlyMap<string, (scope: ConfigScope) => ConnectorLoad>) {
    this.id = id;
    this.#loads = loads;
  }
  async detect(root: string): Promise<boolean> {
    return this.#loads.has(root);
  }
  async load(root: string, scope: ConfigScope): Promise<ConnectorLoad> {
    this.loadsCalled++;
    const load = this.#loads.get(root);
    return load ? load(scope) : { items: [], unmapped: [] };
  }
}

/** An item as a connector would report it (the compiler stamps the scope and connector). */
export const reported = (input: { readonly kind: ConfigItem["kind"]; readonly name: string; readonly file: string; readonly data: unknown; readonly connector: ConnectorId }): ConfigItem => ({
  kind: input.kind,
  id: `${input.kind}:${input.name}`,
  scope: "workspace",
  source: { connector: input.connector, path: input.file },
  data: input.data,
});
