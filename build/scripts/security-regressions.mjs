// Characterize the advisory boundaries in the actual installed or packaged dependency tree.
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";

const directories = process.argv.slice(2).map(directory => resolve(directory));
if (!directories.length) throw new Error("Pass the installed or packaged node_modules directories to verify.");
let server, origin, certificate, requests = 0;
before(async () => {
  const fixture = name => new URL("../../core/packages/egress/test/fixtures/" + name, import.meta.url);
  certificate = readFileSync(fixture("ca.pem"), "utf8");
  server = createServer({ key: readFileSync(fixture("server.key")), cert: readFileSync(fixture("server.pem")) }, (_request, response) => { requests++; response.writeHead(200).end("fixture"); });
  server.on("tlsClientError", () => {});
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  origin = `https://localhost:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

for (const [index, directory] of directories.entries()) {
  const require = createRequire(join(directory, "__mermaide_security_probe__.cjs"));
  if (!directory.endsWith(".asar")) test(`dependency tree ${index + 1}: updated packages retain the APIs used by Code-OSS`, () => {
    const { SandboxRuntimeConfigSchema: schema } = require("./@vscode/sandbox-runtime/dist/sandbox/sandbox-config.js");
    const config = { network: { allowedDomains: [], deniedDomains: [] }, filesystem: { allowWrite: [], denyRead: [], denyWrite: [] }, ignoreViolations: { git: ["test"] } };
    assert.deepEqual(schema.parse(config), config);
    assert.ok(schema.safeParse({ network: [], filesystem: {} }).error.issues.length);
    assert.equal(typeof require("./tar").extract, "function");
    assert.equal(typeof require("./tar").x, "function");
    assert.match(require("./katex").renderToString("a+b"), /katex/);
    if (index === 0) {
      assert.equal(require("./uuid").v4().length, 36);
      const Zip = require("./adm-zip"), zip = new Zip();
      zip.addFile("file", Buffer.from("content"));
      assert.equal(new Zip(zip.toBuffer()).readAsText("file"), "content");
    }
  });
  if (directory.endsWith(".asar")) test("packaged notices retain the original licenses of the actual patched dependencies", () => {
    const notices = readFileSync(join(dirname(directory), "ThirdPartyNotices.txt"), "utf8");
    for (const name of ["shell-quote", "ip-address", "undici"]) {
      const metadata = require("./" + name + "/package.json"), terms = readFileSync(join(directory, name, "LICENSE"), "utf8");
      assert.ok(notices.includes("--- " + metadata.name + "@" + metadata.version + " / LICENSE ---"), name + " identity");
      assert.ok(terms.trim() && notices.includes(terms), name + " original license");
    }
  });
  if (directory.endsWith(".asar")) test("the bundled npm extension contains the patched sources and their notices", () => {
    const app = dirname(directory);
    const notices = readFileSync(join(app, "ThirdPartyNotices.txt"), "utf8");
    const map = JSON.parse(readFileSync(join(app, "extensions", "npm", "dist", "npmMain.js.map"), "utf8"));
    // These hashes come from the integrity-checked npm tarballs pinned for the extension.
    const packages = [
      { id: "brace-expansion@2.1.7", source: "brace-expansion/index.js", sha256: "e29eb4a5a3a589c7fd88f1dc9e80220961acd3a6f2e40b485949c1f0174f3847" },
      { id: "js-yaml@3.15.2", source: "js-yaml/lib/js-yaml/loader.js", sha256: "8e4ed747ed7d61600bc638db7a815c6833752c7d51cd63d0ed3d7ba874e4f166" },
    ];
    for (const { id, source, sha256 } of packages) {
      const index = map.sources.findIndex(file => file.replaceAll("\\", "/") === "../node_modules/" + source);
      const content = map.sourcesContent[index];
      assert.equal(typeof content, "string", id + " source is missing from the bundled npm extension");
      assert.equal(createHash("sha256").update(content).digest("hex"), sha256, id + " bundled source hash");
      assert.ok(notices.includes("--- " + id + " / LICENSE ---"), id + " original license notice");
    }
  });
  test(`dependency tree ${index + 1}: quoting rejects line terminators after a shell comment`, () => {
    const { quote, parse } = require("./shell-quote");
    const ordinary = ["printf", "a b", "$HOME", "o'brien"];
    assert.deepEqual(parse(quote(ordinary)), ordinary);
    for (const separator of ["\n", "\r", "\u2028", "\u2029"]) {
      assert.throws(() => quote(["printf", "safe", { comment: "fixture" }, "value" + separator + "printf unexpected"]), TypeError);
    }
  });
  test(`dependency tree ${index + 1}: the complete IPv6 link-local prefix stays inside the trust boundary`, () => {
    const { Address6 } = require("./ip-address");
    for (const [address, expected] of [["fe80::1", true], ["fe81::1", true], ["fe90::1", true], ["febf::1", true], ["fec0::1", false], ["2001:4860::1", false]]) {
      assert.equal(new Address6(address).isLinkLocal(), expected, address);
    }
  });
  test(`dependency tree ${index + 1}: HTTPS Agent retains the caller's certificate rejection`, async () => {
    const { Agent } = require("./undici");
    const control = new Agent({ tls: { ca: certificate } });
    try { const response = await control.request({ origin, path: "/", method: "GET" }); assert.equal(response.statusCode, 200); await response.body.dump(); }
    finally { await control.destroy(); }
    let checked = 0;
    const before = requests, agent = new Agent({ tls: { ca: certificate, checkServerIdentity: () => { checked++; return new Error("Mermaide fixture rejects TLS pin"); } } });
    try {
      await assert.rejects(async () => { const response = await agent.request({ origin, path: "/", method: "GET" }); await response.body.dump(); }, /Mermaide fixture rejects TLS pin/);
      assert.equal(checked, 1);
      assert.equal(requests, before, "a rejected certificate must prevent the HTTP request");
    } finally { await agent.destroy(); }
  });
}
