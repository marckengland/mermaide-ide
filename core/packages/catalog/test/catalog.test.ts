import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Egress } from "@mermaide/egress";
import { afterEach, describe, expect, it } from "vitest";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";
import {
  Catalog,
  CatalogLayer,
  CatalogService,
  canonicalJson,
  diffPrices,
  effectivePrice,
  inWindow,
  loadTrustedKeys,
  minutesIn,
  priceSnapshotId,
  PricingSnapshot,
  readCachedFeed,
  snapshotPricing,
  readLayer,
  refreshFeed,
  selectCliff,
  writeUserRoles,
  type CatalogModel,
} from "../src/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-catalog-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe("time-of-day schedules", () => {
  // DeepSeek-style: a window in Beijing time that runs past midnight.
  const window = { tz: "Asia/Shanghai", from: "08:30", to: "00:30", multiplier: 2 };

  it("reads the clock in the window's own time zone", () => {
    const at = new Date("2026-09-26T00:15:00Z"); // 08:15 in Shanghai, 20:15 the day before in New York
    expect(minutesIn("Asia/Shanghai", at)).toBe(8 * 60 + 15);
    expect(minutesIn("America/New_York", at)).toBe(20 * 60 + 15);
  });

  it("includes the start, excludes the end, and wraps past midnight", () => {
    expect(inWindow(window, new Date("2026-09-26T00:29:00Z"))).toBe(false); // 08:29 Shanghai
    expect(inWindow(window, new Date("2026-09-26T00:30:00Z"))).toBe(true); // 08:30
    expect(inWindow(window, new Date("2026-09-26T15:59:00Z"))).toBe(true); // 23:59
    expect(inWindow(window, new Date("2026-09-26T16:29:00Z"))).toBe(true); // 00:29 next day
    expect(inWindow(window, new Date("2026-09-26T16:30:00Z"))).toBe(false); // 00:30
  });

  it("follows daylight saving time in the window's zone", () => {
    const newYorkMorning = { tz: "America/New_York", from: "09:00", to: "17:00", multiplier: 1.5 };
    expect(inWindow(newYorkMorning, new Date("2026-07-01T13:30:00Z"))).toBe(true); // 09:30 EDT (UTC-4)
    expect(inWindow(newYorkMorning, new Date("2026-12-01T13:30:00Z"))).toBe(false); // 08:30 EST (UTC-5)
    expect(inWindow(newYorkMorning, new Date("2026-12-01T14:30:00Z"))).toBe(true); // 09:30 EST
  });

  it("multiplies every rate inside the window and nothing outside", () => {
    const model: CatalogModel = { price: { input: 0.5, output: 2, cacheRead: 0.05 }, schedule: [window] };
    expect(effectivePrice(model, { inputTokens: 10, at: new Date("2026-09-26T04:00:00Z") })).toMatchObject({ multiplier: 2, rates: { input: 1, output: 4, cacheRead: 0.1 } });
    expect(effectivePrice(model, { inputTokens: 10, at: new Date("2026-09-26T20:00:00Z") })).toMatchObject({ multiplier: 1, rates: { input: 0.5, output: 2, cacheRead: 0.05 } });
  });

  it("refuses an unknown time zone when the layer is parsed", () => {
    const parsed = CatalogLayer.safeParse({ version: 1, models: { "x/y": { schedule: [{ tz: "Mars/Olympus", from: "00:00", to: "01:00", multiplier: 2 }] } } });
    expect(parsed.success).toBe(false);
  });
});

describe("price cliffs", () => {
  const cliffs = [
    { aboveInputTokens: 32_000, scope: "request" as const, input: 5 },
    { aboveInputTokens: 128_000, scope: "request" as const, input: 6.25, output: 18.5 },
  ];

  it("picks the highest cliff the request is strictly above", () => {
    expect(selectCliff(cliffs, 32_000)).toBeUndefined();
    expect(selectCliff(cliffs, 32_001)?.aboveInputTokens).toBe(32_000);
    expect(selectCliff([...cliffs].reverse(), 200_000)?.aboveInputTokens).toBe(128_000);
    expect(selectCliff(undefined, 1e9)).toBeUndefined();
  });

  it("reprices the whole request, and cache reads follow the input rate unless the cliff sets them", () => {
    const model: CatalogModel = { price: { input: 2, output: 8, cacheRead: 0.2 }, cliffs: [{ aboveInputTokens: 200_000, scope: "request", input: 4, output: 16 }] };
    const at = new Date("2026-09-26T12:00:00Z");
    expect(effectivePrice(model, { inputTokens: 150_000, at })?.rates).toMatchObject({ input: 2, output: 8, cacheRead: 0.2 });
    expect(effectivePrice(model, { inputTokens: 250_000, at })?.rates).toMatchObject({ input: 4, output: 16, cacheRead: 0.4 });
    const multiplied: CatalogModel = { price: { input: 2, output: 8 }, cliffs: [{ aboveInputTokens: 100, scope: "request", inputMultiplier: 2, outputMultiplier: 1.5 }] };
    expect(effectivePrice(multiplied, { inputTokens: 101, at })?.rates).toMatchObject({ input: 4, output: 12 });
  });

  it("scales cache writes with the input rate and a separate reasoning rate with the output rate", () => {
    const model: CatalogModel = {
      price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, reasoning: 10 },
      cliffs: [{ aboveInputTokens: 200_000, scope: "request", input: 6, output: 22.5 }],
    };
    const rates = effectivePrice(model, { inputTokens: 200_001, at: new Date("2026-09-26T12:00:00Z") })?.rates;
    expect(rates).toEqual({ input: 6, output: 22.5, cacheRead: 0.6, cacheWrite5m: 7.5, cacheWrite1h: 12, reasoning: 15 });
  });

  it("applies the cliff first and then the schedule", () => {
    const model: CatalogModel = { price: { input: 2, output: 8 }, cliffs: [{ aboveInputTokens: 100, scope: "request", input: 4, output: 16 }], schedule: [{ tz: "UTC", from: "00:00", to: "06:00", multiplier: 0.5 }] };
    expect(effectivePrice(model, { inputTokens: 101, at: new Date("2026-09-26T01:00:00Z") })?.rates).toMatchObject({ input: 2, output: 8 });
  });

  it("has no price for a model without one", () => {
    expect(effectivePrice({}, { inputTokens: 1, at: new Date() })).toBeUndefined();
  });
});

describe("catalog layers", () => {
  const bundled: CatalogLayer = { version: 1, providers: { acme: { name: "Acme", sdk: "openai-compatible" } }, models: { "acme/a": { displayName: "A", price: { input: 1, output: 2 }, capabilities: { tools: true } }, "acme/b": { price: { input: 3, output: 4 } } } };

  it("stacks bundled, then feed, then user, merging price and capabilities field by field", () => {
    const catalog = new Catalog({
      bundled,
      feed: { version: 1, models: { "acme/a": { price: { input: 1.5, output: 2 } } } },
      user: { version: 1, models: { "acme/a": { price: { input: 1, output: 2, cacheRead: 0.1 }, capabilities: { vision: true } }, "mine/local": { price: { input: 0, output: 0 }, local: true } } },
    });
    expect(catalog.layers).toEqual(["bundled", "feed", "user"]);
    expect(catalog.model("acme/a")).toMatchObject({ displayName: "A", layer: "user", provider: "acme", price: { input: 1, output: 2, cacheRead: 0.1 }, capabilities: { tools: true, vision: true } });
    expect(catalog.model("acme/b")?.layer).toBe("bundled");
    expect(catalog.models().map((model) => model.id)).toEqual(["acme/a", "acme/b", "mine/local"]);
    expect(catalog.provider("acme")?.sdk).toBe("openai-compatible");
  });

  it("reads JSON and YAML layers, treats a missing file as absent, and names the problem in an invalid one", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "models.yaml"), "version: 1\nmodels:\n  acme/a:\n    price: { input: 1, output: 2 }\n");
    expect(readLayer(join(dir, "models.yaml"))?.models?.["acme/a"]?.price).toEqual({ input: 1, output: 2 });
    expect(readLayer(join(dir, "missing.yaml"))).toBeUndefined();
    writeFileSync(join(dir, "bad.yaml"), "version: 1\nmodels:\n  acme/a:\n    price: { input: -1, output: 2 }\n");
    expect(() => readLayer(join(dir, "bad.yaml"))).toThrow(/models\.acme\/a\.price\.input/);
  });

  it("reports price changes between layers", () => {
    expect(diffPrices(bundled, { version: 1, models: { "acme/a": { price: { input: 1, output: 2 } }, "acme/b": { price: { input: 3.5, output: 4 } }, "acme/c": { price: { input: 1, output: 1 } } } })).toEqual([
      { model: "acme/b", before: { input: 3, output: 4 }, after: { input: 3.5, output: 4 } },
      { model: "acme/c", before: undefined, after: { input: 1, output: 1 } },
    ]);
  });
});

describe("price snapshots", () => {
  it("give the same id for the same price set in any key order, a new id when anything changes, and are stored once", () => {
    const a = priceSnapshotId("acme/a", { price: { input: 1, output: 2 }, displayName: "ignored" });
    expect(a).toMatch(/^ps_[0-9a-f]{32}$/);
    expect(priceSnapshotId("acme/a", { price: { output: 2, input: 1 } })).toBe(a);
    expect(priceSnapshotId("acme/a", { price: { input: 1, output: 2.1 } })).not.toBe(a);
    expect(priceSnapshotId("acme/b", { price: { input: 1, output: 2 } })).not.toBe(a);
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');

    const catalog = new Catalog({ bundled: { version: 1, models: { "acme/a": { price: { input: 1, output: 2 }, displayName: "A" } } } });
    const priced = catalog.price("acme/a", { inputTokens: 10, at: new Date() });
    expect(priced?.snapshotId).toBe(a);
    // The stored pricing holds only what prices a call, and parses back.
    expect(priced?.snapshotPricing).toBe('{"cliffs":[],"price":{"input":1,"output":2},"schedule":[]}');
    expect(PricingSnapshot.parse(JSON.parse(priced?.snapshotPricing ?? "null"))).toEqual({ price: { input: 1, output: 2 }, cliffs: [], schedule: [] });
    expect(snapshotPricing({})).toBe('{"cliffs":[],"price":null,"schedule":[]}');
  });
});

describe("signed feed", () => {
  async function feedServer(files: Record<string, string | Uint8Array>) {
    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      hits.push(`${req.url} ${req.headers.cookie ?? ""}${req.headers.authorization ?? ""}`);
      const body = files[req.url ?? ""];
      if (body === undefined) res.writeHead(404).end();
      else res.writeHead(200).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    return { base: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, hits };
  }

  const keys = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    return { privateKey, trusted: loadTrustedKeys([publicKey.export({ type: "spki", format: "pem" }).toString()]) };
  };

  function egress(options: { localOnly?: boolean } = {}) {
    const net = new Egress({ auditLog: join(tempDir(), "egress.jsonl"), ...options });
    cleanups.push(() => net.close());
    return net;
  }

  it("downloads and verifies the feed, caches it, applies it, reports price changes, and waits a day before checking again", async () => {
    const { privateKey, trusted } = keys();
    const feed = Buffer.from(JSON.stringify({ version: 1, models: { "acme/a": { price: { input: 0.8, output: 2 } } } }));
    const server = await feedServer({ "/catalog.json": feed, "/catalog.json.sig": sign(null, feed, privateKey).toString("base64") });
    const cacheDir = join(tempDir(), "feed");
    const bundledPath = join(tempDir(), "catalog.json");
    writeFileSync(bundledPath, JSON.stringify({ version: 1, models: { "acme/a": { price: { input: 1, output: 2 } } } }));
    let now = Date.parse("2026-09-26T00:00:00Z");
    const changes: unknown[] = [];
    const service = new CatalogService({ bundledPath, userPath: join(tempDir(), "none.yaml"), feed: { url: `${server.base}/catalog.json`, trustedKeys: trusted, cacheDir }, egress: egress(), clock: () => now, onPriceChanges: (list) => changes.push(...list) });
    const result = await service.refresh();
    expect(result).toMatchObject({ status: "updated", changes: [{ model: "acme/a", before: { input: 1, output: 2 }, after: { input: 0.8, output: 2 } }] });
    expect(changes).toHaveLength(1);
    expect(service.catalog.model("acme/a")).toMatchObject({ layer: "feed", price: { input: 0.8 } });
    // The request carries no cookies, no credentials, and no query string.
    expect(server.hits).toEqual(["/catalog.json ", "/catalog.json.sig "]);
    expect(readCachedFeed({ cacheDir, trustedKeys: trusted })?.models?.["acme/a"]?.price?.input).toBe(0.8);

    now += 60 * 60 * 1000;
    expect(await service.refresh()).toMatchObject({ status: "skipped", reason: "not_due" });
    now += 24 * 60 * 60 * 1000;
    expect(await service.refresh()).toMatchObject({ status: "updated", changes: [] });
    expect(server.hits).toHaveLength(4);
  });

  it("rejects a feed signed by an unknown key or tampered with, and keeps the previous catalog", async () => {
    const { trusted } = keys();
    const stranger = keys();
    const feed = Buffer.from(JSON.stringify({ version: 1, models: { "acme/a": { price: { input: 0, output: 0 } } } }));
    const server = await feedServer({
      "/strange.json": feed,
      "/strange.json.sig": sign(null, feed, stranger.privateKey).toString("base64"),
      "/tampered.json": Buffer.from(feed.toString().replace('"input":0', '"input":9')),
      "/tampered.json.sig": sign(null, feed, stranger.privateKey).toString("base64"),
    });
    const net = egress();
    for (const name of ["strange", "tampered"]) {
      const cacheDir = join(tempDir(), name);
      expect(await refreshFeed({ egress: net, url: `${server.base}/${name}.json`, trustedKeys: trusted, cacheDir, force: true })).toEqual({ status: "failed", reason: "the feed's signature doesn't match a trusted key" });
      expect(readCachedFeed({ cacheDir, trustedKeys: trusted })).toBeUndefined();
    }
  });

  it("a cached feed that no longer verifies is ignored", async () => {
    const { privateKey, trusted } = keys();
    const cacheDir = tempDir();
    const feed = Buffer.from(JSON.stringify({ version: 1, models: {} }));
    writeFileSync(join(cacheDir, "feed.json"), feed);
    writeFileSync(join(cacheDir, "feed.json.sig"), sign(null, feed, privateKey).toString("base64"));
    expect(readCachedFeed({ cacheDir, trustedKeys: trusted })).toEqual({ version: 1, models: {} });
    writeFileSync(join(cacheDir, "feed.json"), `${readFileSync(join(cacheDir, "feed.json"), "utf8")} `);
    expect(readCachedFeed({ cacheDir, trustedKeys: trusted })).toBeUndefined();
  });

  it("is skipped in local-only mode, without a trusted key, or without a URL, and makes no request", async () => {
    const { trusted } = keys();
    const server = await feedServer({});
    const cacheDir = tempDir();
    expect(await refreshFeed({ egress: egress({ localOnly: true }), url: `${server.base}/catalog.json`, trustedKeys: trusted, cacheDir })).toEqual({ status: "skipped", reason: "local_only" });
    expect(await refreshFeed({ egress: egress(), url: `${server.base}/catalog.json`, trustedKeys: [], cacheDir })).toEqual({ status: "skipped", reason: "no_trusted_key" });
    expect(await refreshFeed({ egress: egress(), url: "", trustedKeys: trusted, cacheDir })).toEqual({ status: "skipped", reason: "disabled" });
    expect(server.hits).toEqual([]);
  });

  it("only accepts Ed25519 keys", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() => loadTrustedKeys([publicKey.export({ type: "spki", format: "pem" }).toString()])).toThrow(/Ed25519/);
  });
});

describe("the shipped catalog", () => {
  it("builds, and every entry parses with the Core's own schema", async () => {
    const path = join(import.meta.dirname, "..", "..", "..", "..", "catalog", "dist", "catalog.json");
    const layer = readLayer(path);
    expect(layer).toBeDefined();
    const catalog = new Catalog({ ...(layer ? { bundled: layer } : {}) });
    expect(catalog.models().length).toBeGreaterThan(50);
    for (const model of catalog.models()) expect(catalog.provider(model.provider), model.id).toBeDefined();
  });
});

describe("models.yaml versions (R52.1)", () => {
  it("reads a newer models.yaml read-only, with a notice, and refuses to write roles into it", () => {
    const file = join(tempDir(), "models.yaml");
    const newer = "version: 2\nroles:\n  cheap: [ollama/qwen3:4b]\n";
    writeFileSync(file, newer);
    const notices: string[] = [];
    expect(readLayer(file, { onNotice: (message) => notices.push(message) })).toMatchObject({ version: 1, roles: { cheap: ["ollama/qwen3:4b"] } });
    expect(notices).toEqual([expect.stringMatching(/is version 2, newer than this build of Mermaide understands \(1\), so it's read-only/)]);
    expect(() => writeUserRoles(file, { cheap: ["ollama/qwen3:8b"] })).toThrow(/newer than this build of Mermaide/);
    expect(readFileSync(file, "utf8")).toBe(newer);
  });

  it("reads a legacy models.yaml (no version) and backs it up to .bak-v0 before writing roles into it", () => {
    const file = join(tempDir(), "models.yaml");
    const legacy = "# mine\nroles:\n  cheap: [ollama/qwen3:4b]\n";
    writeFileSync(file, legacy);
    expect(readLayer(file)).toMatchObject({ version: 1 });
    writeUserRoles(file, { cheap: ["ollama/qwen3:8b"] });
    expect(readFileSync(file, "utf8")).toMatch(/^# mine\nversion: 1\n/);
    expect(readLayer(file)).toMatchObject({ version: 1, roles: { cheap: ["ollama/qwen3:8b"] } });
    expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe(legacy);
    if (process.platform === "win32") {
      expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
      expect(() => verifyWindowsPrivatePath(`${file}.bak-v0`, false)).not.toThrow();
      const original = readFileSync(file);
      grantWindowsReadToEveryone(file);
      try {
        expect(() => writeUserRoles(file, { cheap: ["ollama/qwen3:4b"] })).toThrow(/private|ACL/);
        expect(readFileSync(file)).toEqual(original);
      } finally { revokeWindowsReadFromEveryone(file); }
    }
    // A current file isn't backed up again.
    writeUserRoles(file, { cheap: ["ollama/qwen3:4b"] });
    expect(existsSync(`${file}.bak-v1`)).toBe(false);
  });
});
