import { afterEach, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SurfaceStore } from "../../src/surfaces/store.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const root = realpathSync(mkdtempSync(join(tmpdir(), "surface-config-"))); roots.push(root); return { root, store: new SurfaceStore(root, "a".repeat(64)) }; }
const config = { kind: "telegram", users: ["12345"], tokenRef: "messaging:telegram", disclose: true };

it("stays off by default and saves only explicitly disclosed credential references privately", () => {
  const { store } = fixture(); expect(store.config()).toEqual([]);
  const saved = store.configure(config); expect(saved.kind).toBe("telegram"); expect(saved.id).toMatch(/^[a-f0-9]{32}$/);
  expect(store.config()).toEqual([saved]); expect(statSync(store.directory).mode & 0o777).toBe(0o700);
  expect(statSync(store.configFile).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(store.configFile, "utf8"))).toMatchObject({ providers: [{ tokenRef: "messaging:telegram" }] });
  expect(() => store.configure({ ...config, token: "inline-secret" })).toThrow();
  expect(() => store.configure({ ...config, disclose: false })).toThrow();
  expect(() => store.configure({ ...config, users: [] })).toThrow();
  expect(() => store.configure({ ...config, users: ["*"] })).toThrow();
  expect(() => store.configure({ ...config, kind: "slack", users: ["U12345"] })).toThrow();
});

it("rotates the configuration identity and revokes old owners on replacement or disable", () => {
  const { store } = fixture(); const first = store.configure(config), second = store.configure({ ...config, users: ["98765"] });
  expect(second.id).not.toBe(first.id); expect(store.current(first)).toBe(false); expect(store.current(second)).toBe(true);
  store.disable("telegram"); expect(store.config()).toEqual([]); expect(store.current(second)).toBe(false);
});

it("fails closed on unsafe files, linked directories and corrupt state", () => {
  const { store, root } = fixture(); store.configure(config); chmodSync(store.configFile, 0o644);
  expect(() => store.config()).toThrow(); chmodSync(store.configFile, 0o600);
  symlinkSync(store.directory, join(root, "linked")); expect(() => new SurfaceStore(join(root, "linked"), "b".repeat(64))).toThrow();
  const state = store.state(); state.events.push({ key: "a".repeat(64), at: Date.now() }); store.save(state);
  expect(store.state().events).toHaveLength(1); expect(readFileSync(store.stateFile, "utf8")).not.toContain("inline-secret");
});
