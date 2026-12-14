import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectPackage, verifyPackage } from "../../core/packages/cli/src/packages/format.ts";
import { sha256 } from "../../core/packages/cli/src/packages/signatures.ts";

/** The shipped CLI packs unexecuted plugin bytes and prepares a proposal without credentials. */
export async function verifyPackages({ node, artifacts, environment, check, modelCalls }) {
  const before = modelCalls(), root = mkdtempSync(join(artifacts, "package-format-")), source = join(root, "source"), marker = join(root, "executed.txt"), keyFile = join(root, "publisher.pem"), archive = join(root, "fixture.mpkg"), entry = join(dirname(node), "mermaide.mjs"), key = generateKeyPairSync("ed25519");
  mkdirSync(source); writeFileSync(keyFile, key.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const manifest = { name: "packaged-fixture", publisher: "fixture", version: "1.0.0", type: "plugin", license: "Apache-2.0", engines: { mermaide: ">=0.0.0" }, capabilities: {}, main: "index.js", files: ["LICENSE", "index.js"] };
  writeFileSync(join(source, "mermaide-package.json"), JSON.stringify(manifest)); writeFileSync(join(source, "LICENSE"), "Apache-2.0 fixture\n"); writeFileSync(join(source, "index.js"), `require('node:fs').writeFileSync(${JSON.stringify(marker)},'should never execute');\n`); writeFileSync(join(source, ".env"), "PACKAGE_PRIVATE_CANARY\n");
  const run = args => new Promise(resolve => execFile(node, [entry, ...args], { env: environment, encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr })));
  try {
    const packed = await run(["pack", source, "--out", archive, "--key-file", keyFile, "--json"]);
    check(packed.ok && existsSync(archive), "packaged CLI creates a publisher-signed mpkg without starting Core"); if (!packed.ok || !existsSync(archive)) throw Error("Packaged CLI package capture failed.");
    const bytes = readFileSync(archive), inspected = inspectPackage(bytes), digest = sha256(bytes);
    check(bytes.subarray(0, 4).toString("hex") === "28b52ffd" && inspected.trust === "publisher-integrity-only" && inspected.manifest.type === "plugin", "packaged artifact uses Zstandard and verified publisher integrity without claiming marketplace approval");
    check(!existsSync(marker) && inspected.files.length === 3 && !Buffer.concat(inspected.files.map(file => file.bytes)).toString().includes("PACKAGE_PRIVATE_CANARY"), "packaged capture executes no plugin code and excludes private unselected files");
    let denied = false; try { verifyPackage(bytes, { publisher: { namespace: "fixture", key: key.publicKey }, marketplace: { registry: "fixture/registry", key: generateKeyPairSync("ed25519").publicKey } }); } catch { denied = true; }
    check(denied, "packaged publisher-only artifact fails the marketplace trust gate");
    const preview = await run(["publish", archive, "--registry", "fixture/registry", "--dry-run", "--json"]), plan = preview.ok ? JSON.parse(preview.stdout) : null;
    check(preview.ok && plan.status === "proposal-only" && plan.archiveDigest === digest && plan.paths.every(path => path.startsWith("submissions/fixture/packaged-fixture/1.0.0/")), "packaged publish prepares the exact registry proposal without token lookup or remote writes");
    const repeated = await run(["pack", source, "--out", archive, "--key-file", keyFile, "--json"]);
    check(!repeated.ok && sha256(readFileSync(archive)) === digest, "packaged packing preserves an existing archive exactly");
    const stale = await run(["publish", archive, "--registry", "fixture/registry", "--confirm", "0".repeat(64), "--token-ref", "env:UNUSED_PACKAGE_TOKEN", "--json"]);
    check(!stale.ok && !stale.stdout.includes("PRIVATE KEY") && modelCalls() === before, "packaged wrong confirmation refuses before credentials and makes zero provider requests");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
