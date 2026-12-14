import { expect, it } from "vitest";
import * as config from "../src/index.ts";

it("checks every OSV page and refuses truncated, repeated, cancelled or malformed results", async () => {
  const package_ = { ecosystem: "npm" as const, name: "reviewed", version: "1.2.3" };
  const calls: unknown[] = [];
  const result = await config.checkRegistryPackage(package_, async (query) => { calls.push(query); return calls.length === 1 ? { next_page_token: "page-2" } : { vulns: [{ id: "MAL-2026-42" }] }; });
  expect(result.allowed).toBe(false);
  expect(result.maliciousIds).toEqual(["MAL-2026-42"]);
  expect(calls).toEqual([{ package: { name: "reviewed", ecosystem: "npm" }, version: "1.2.3" }, { package: { name: "reviewed", ecosystem: "npm" }, version: "1.2.3", page_token: "page-2" }]);
  expect((await config.checkRegistryPackage(package_, async () => ({ next_page_token: "repeated" }))).allowed).toBe(false);
  expect((await config.checkRegistryPackage(package_, async () => ({ next_page_token: 42 }))).allowed).toBe(false);
  const controller = new AbortController(); controller.abort();
  expect((await config.checkRegistryPackage(package_, async () => ({}), controller.signal)).allowed).toBe(false);
});

it("admits only exact registry launch identities and leaves direct local commands to source admission", async () => {
  expect(config).toHaveProperty("checkRegistryLaunch");
  const checked: unknown[] = [];
  const query: config.OsvPort = async (value) => { checked.push(value); return {}; };
  for (const launch of [
    { command: "npx", args: ["-y", "@scope/server@1.2.3", "--stdio"] },
    { command: "/usr/bin/npm", args: ["exec", "--package=server@2.0.0", "--", "server"] },
    { command: "pipx", args: ["run", "server==1.2.3"] },
    { command: "uvx", args: ["--from", "server==1.2.3", "server"] },
  ]) expect((await config.checkRegistryLaunch(launch, query)).allowed).toBe(true);
  expect(checked).toHaveLength(4);
  expect(checked).toContainEqual({ package: { ecosystem: "PyPI", name: "server" }, version: "1.2.3" });
  for (const launch of [
    { command: "npx", args: ["server"] }, { command: "npx", args: ["server@latest"] },
    { command: "npm", args: ["exec", "--package=server@1.2.3", "--package=other", "--", "server"] },
    { command: "pipx", args: ["run", "git+https://example.test/server"] },
    { command: "uvx", args: ["--index-url", "https://example.test", "server==1.2.3"] },
  ]) expect((await config.checkRegistryLaunch(launch, query)).allowed).toBe(false);
  const before = checked.length;
  expect((await config.checkRegistryLaunch({ command: "node", args: ["./server.mjs"] }, query)).allowed).toBe(true);
  expect(checked).toHaveLength(before);
});

it("refuses unresolved command identities and shell or environment wrappers before any OSV request", async () => {
  let queries = 0;
  for (const launch of [
    { command: "$env:RUNNER", args: ["package@1.2.3"] },
    { command: "env", args: ["npx", "package@1.2.3"] },
    { command: "/bin/sh", args: ["-c", "npx package@1.2.3"] },
    { command: "bash", args: ["-lc", "pipx run package==1.2.3"] },
    { command: "cmd.exe", args: ["/c", "npm exec --package package@1.2.3"] },
    { command: "powershell.exe", args: ["-Command", "uvx package==1.2.3"] },
  ]) expect((await config.checkRegistryLaunch(launch, async () => { queries++; return {}; })).allowed).toBe(false);
  expect(queries).toBe(0);
});

