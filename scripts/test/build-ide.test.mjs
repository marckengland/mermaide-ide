// Tests for the Code-OSS build helpers in build/scripts (task 1.2).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { substitute } from "../../build/scripts/apply-patches.mjs";
import { isForbidden } from "../../build/scripts/network-recorder.mjs";
import { mergeProduct, replaceBrandingText, toExtensionRecommendations } from "../../build/scripts/prepare.mjs";
import { scrub } from "../../build/scripts/scrub-telemetry.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("mergeProduct deep-merges objects, replaces arrays and scalars, and deletes on null", () => {
  const base = { nameShort: "Code - OSS", gallery: { serviceUrl: "a", itemUrl: "b" }, tips: ["x"], voiceWsUrl: "wss://example" };
  const merged = mergeProduct(base, { $comment: "ignored", nameShort: "Mermaide", gallery: { serviceUrl: "c" }, tips: [], voiceWsUrl: null });
  assert.deepEqual(merged, { nameShort: "Mermaide", gallery: { serviceUrl: "c", itemUrl: "b" }, tips: [] });
  assert.equal(base.nameShort, "Code - OSS", "the input isn't mutated");
});

test("branding removes an exact metadata block from LF and CRLF checkouts", () => {
  const appData = "resources/linux/code.appdata.xml";
  const screenshots = "\t<screenshots>\n\t\t<screenshot />\n\t</screenshots>\n";
  const input = `<component>\n${screenshots}</component>\n`;
  const expected = "<component>\n</component>\n";
  for (const newline of ["\n", "\r\n"]) {
    assert.equal(replaceBrandingText(input.replaceAll("\n", newline), appData, [[screenshots, ""]]), expected.replaceAll("\n", newline));
  }
  assert.throws(() => replaceBrandingText(expected, appData, [[screenshots, ""]]), /code\.appdata\.xml: expected to find/);
});

test("recommendations become product.json onFileOpen conditions, and bad entries are refused", () => {
  assert.deepEqual(
    toExtensionRecommendations({ version: 1, extensions: [{ id: "redhat.vscode-yaml", languages: ["yaml"] }, { id: "esbenp.prettier-vscode", pathGlob: "**/.prettierrc" }] }),
    { "redhat.vscode-yaml": { onFileOpen: [{ languages: ["yaml"] }] }, "esbenp.prettier-vscode": { onFileOpen: [{ pathGlob: "**/.prettierrc" }] } },
  );
  assert.throws(() => toExtensionRecommendations({ version: 1, extensions: [{ id: "no-dot", languages: ["x"] }] }), /bad id/);
  assert.throws(() => toExtensionRecommendations({ version: 1, extensions: [{ id: "a.b" }] }), /needs languages or pathGlob/);
  assert.throws(() => toExtensionRecommendations({ version: 2, extensions: [] }), /version 1/);
});

test("the shipped registry converts cleanly", () => {
  const registry = JSON.parse(readFileSync(join(root, "registry", "recommended-extensions.json"), "utf8"));
  assert.ok(Object.keys(toExtensionRecommendations(registry)).length > 0);
});

test("placeholders are substituted, and an unknown one is an error", () => {
  assert.equal(substitute("Welcome to !!APP_NAME!! (!!BINARY_NAME!!)"), "Welcome to Mermaide (mermaide)");
  assert.equal(substitute("// !!!!!!!! not a placeholder"), "// !!!!!!!! not a placeholder");
  assert.throws(() => substitute("!!NOPE!!"), /Unknown placeholder !!NOPE!!/);
});

test("every patch uses only known placeholders and starts its diff after an attribution header", () => {
  const dir = join(root, "build", "patches");
  const patches = readdirSync(dir).filter((name) => name.endsWith(".patch"));
  assert.ok(patches.length >= 8);
  for (const name of patches) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.doesNotThrow(() => substitute(text), name);
    const header = text.slice(0, text.indexOf("diff --git"));
    assert.match(header, /^Mermaide patch /, `${name} has a header`);
    assert.match(header, /Ported from VSCodium\/vscodium@[0-9a-f]{40}|Written for Mermaide/, `${name} says where it came from`);
    assert.match(name, /^\d\d-(brand|telemetry|gallery|cloud|update|layout|builtin)-/, `${name} is in a design patch group`);
  }
});

test("the telemetry scrub rewrites *.data.microsoft.com hosts and nothing else", () => {
  assert.equal(scrub('url: "https://mobile.events.data.microsoft.com/OneCollector/1.0"'), 'url: "https://0.0.0.0/OneCollector/1.0"');
  assert.equal(scrub("//vortex.data.microsoft.com and //example.com"), "//0.0.0.0 and //example.com");
  assert.equal(scrub("https://open-vsx.org/vscode/gallery"), "https://open-vsx.org/vscode/gallery");
});

test("the network check forbids Microsoft hosts and allows Open VSX", () => {
  for (const host of ["mobile.events.data.microsoft.com", "marketplace.visualstudio.com", "main.vscode-cdn.net", "default.exp-tas.com", "api.githubcopilot.com", "aka.ms"]) {
    assert.equal(isForbidden(host), true, host);
  }
  for (const host of ["open-vsx.org", "raw.githubusercontent.com", "notmicrosoft.com.example.org"]) assert.equal(isForbidden(host), false, host);
});

test("the upstream rule picks the newest release that's 14+ days old on a line with a patch release", async () => {
  const { pickRelease, parseVersion } = await import("../../build/scripts/update-upstream.mjs");
  const releases = [
    { tag: "1.136.0", date: "2026-09-02T00:00:00Z" },
    { tag: "1.136.1", date: "2026-09-03T00:00:00Z" },
    { tag: "1.136.2", date: "2026-09-04T00:00:00Z" },
    { tag: "1.137.0", date: "2026-09-08T00:00:00Z" },
    { tag: "1.138.0", date: "2026-09-15T00:00:00Z" },
    { tag: "1.139.0", date: "2026-09-22T00:00:00Z" },
    { tag: "1.139.1", date: "2026-09-25T00:00:00Z" },
  ];
  // 1.137 and 1.138 have no patch release; 1.139.1 is too new.
  assert.deepEqual(pickRelease(releases, { today: new Date("2026-09-26T00:00:00Z"), currentTag: "1.136.2" })?.tag, "1.136.2");
  // Three weeks later 1.139.1 qualifies.
  assert.equal(pickRelease(releases, { today: new Date("2026-10-10T00:00:00Z"), currentTag: "1.136.2" })?.tag, "1.139.1");
  // A fresh patch on the pinned line is taken right away (security fixes within 7 days).
  const withFix = [...releases, { tag: "1.136.3", date: "2026-09-25T00:00:00Z" }];
  const fix = pickRelease(withFix, { today: new Date("2026-09-26T00:00:00Z"), currentTag: "1.136.2" });
  assert.equal(fix?.tag, "1.136.3");
  assert.match(fix?.reason ?? "", /pinned 1\.136 line/);
  // Nothing qualifies.
  assert.equal(pickRelease([{ tag: "1.140.0", date: "2026-09-01T00:00:00Z" }], { today: new Date("2026-10-01T00:00:00Z"), currentTag: "1.139.0" }), undefined);
  assert.equal(parseVersion("1.136.2-insider"), undefined);
});

test("homeEnv gives a child process the verify run's home folder, not the developer's", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { homedir, tmpdir } = await import("node:os");
  const { homeEnv } = await import("../../build/scripts/lib.mjs");
  // verify-build.mjs starts the app, its CLI, and the Core with this, so the Core's connectors
  // never read the developer's ~/.kiro (and start their MCP servers) during a verify run.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-home-")));
  try {
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], { env: { ...process.env, ...homeEnv(home) }, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(realpathSync(child.stdout), home);
    assert.notEqual(child.stdout, homedir());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
