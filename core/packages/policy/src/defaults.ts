// The built-in layer: defaults per kind (design: "Rules") and the secret files that aren't read
// unless a rule allows them (R10.3). It's compiled like any permissions.yaml, but it's the
// lowest layer, so a workspace or user rule can override it. Hard floors aren't here; they
// can't be configured (floors.ts).
import type { PermissionsFile } from "./schema.ts";

export const BUILTIN_PERMISSIONS: PermissionsFile = {
  version: 1,
  defaults: { read: "allow", write: "ask", shell: "ask", network: "ask", mcp: "ask", external_directory: "ask" },
  rules: [
    { kind: "read", pattern: "**/.env*", decision: "deny", reason: "environment files usually hold secrets", match: [".env", "app/.env.local"], notMatch: ["src/env.ts"] },
    { kind: "read", pattern: "**/*.pem", decision: "deny", reason: "certificates and private keys" },
    { kind: "read", pattern: "**/*.key", decision: "deny", reason: "private keys" },
    { kind: "read", pattern: "**/*.p12", decision: "deny", reason: "key stores" },
    { kind: "read", pattern: "**/*.pfx", decision: "deny", reason: "key stores" },
    { kind: "read", pattern: "**/.netrc", decision: "deny", reason: "stored credentials" },
    { kind: "read", pattern: "**/.pgpass", decision: "deny", reason: "stored credentials" },
    { kind: "read", pattern: "**/.npmrc", decision: "deny", reason: "may hold registry tokens" },
    // Templates for environment files hold no secrets.
    { kind: "read", pattern: "**/.env.example", decision: "allow" },
    { kind: "read", pattern: "**/.env.sample", decision: "allow" },
    { kind: "read", pattern: "**/.env.template", decision: "allow" },
  ],
};
