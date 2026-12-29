import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectPackage, verifyPackage } from "../../core/packages/cli/src/packages/format.ts";
import { publicPem, sha256 } from "../../core/packages/cli/src/packages/signatures.ts";
import { ensureWindowsPrivateDirectory, writeWindowsPrivateFile } from "../../core/packages/storage/src/windows-privacy.ts";

/** The shipped CLI packs unexecuted plugin bytes and prepares a proposal without credentials. */
export async function verifyPackages({ node, artifacts, environment, check, modelCalls }) {
  const windows = process.platform === "win32";
  const root = mkdtempSync(join(windows ? realpathSync.native(tmpdir()) : artifacts, "package-format-"));
  try {
    const directory = windows ? join(root, "private") : root;
    if (windows) ensureWindowsPrivateDirectory(directory);
    await verifyPublisher({ node, root: directory, environment, check, modelCalls });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function verifyPublisher({ node, root, environment, check, modelCalls }) {
  const before = modelCalls(), source = join(root, "source"), marker = join(root, "executed.txt"), keyFile = join(root, "publisher.pem"), archive = join(root, "fixture.mpkg"), entry = join(dirname(node), "mermaide.mjs"), key = generateKeyPairSync("ed25519");
  mkdirSync(source);
  const pem = key.privateKey.export({ type: "pkcs8", format: "pem" });
  if (process.platform === "win32") writeWindowsPrivateFile(keyFile, pem);
  else writeFileSync(keyFile, pem, { mode: 0o600, flag: "wx" });
  const manifest = { name: "packaged-fixture", publisher: "fixture", version: "1.0.0", type: "plugin", license: "Apache-2.0", engines: { mermaide: ">=0.0.0" }, capabilities: {}, main: "index.js", files: ["LICENSE", "index.js"] };
  writeFileSync(join(source, "mermaide-package.json"), JSON.stringify(manifest)); writeFileSync(join(source, "LICENSE"), "Apache-2.0 fixture\n"); writeFileSync(join(source, "index.js"), `require('node:fs').writeFileSync(${JSON.stringify(marker)},'should never execute');\n`); writeFileSync(join(source, ".env"), "PACKAGE_PRIVATE_CANARY\n");
  const run = args => new Promise(resolve => execFile(node, [entry, ...args], { env: environment, encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr })));
  if (process.platform === "win32") {
    // Both links remain inside the protected fixture. Removing the second
    // link must make the exact same command eligible for a fresh attempt.
    const alias = join(root, "linked.pem");
    linkSync(keyFile, alias);
    const refused = await run(["pack", source, "--out", archive, "--key-file", keyFile, "--json"]);
    check(!refused.ok && !existsSync(archive) && !refused.stdout.includes("PRIVATE KEY") && !refused.stderr.includes("PRIVATE KEY"), "packaged Windows CLI rejects a linked signing key without disclosure or output");
    unlinkSync(alias);
  }
  const packed = await run(["pack", source, "--out", archive, "--key-file", keyFile, "--json"]);
  check(packed.ok && existsSync(archive), "packaged CLI creates a publisher-signed mpkg without starting Core"); if (!packed.ok || !existsSync(archive)) throw Error("Packaged CLI package capture failed.");
  const bytes = readFileSync(archive), inspected = inspectPackage(bytes), digest = sha256(bytes);
  const signed = JSON.parse(packed.stdout);
  check(signed.status === "publisher-signed" && signed.archiveDigest === digest && inspected.publisherKey === publicPem(key.publicKey), "packaged CLI signs the exact archive with the selected publisher key");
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
}
