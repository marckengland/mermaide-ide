import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep, join } from "node:path";
import { createPrivateKey } from "node:crypto";
import { Egress, type EgressRequest } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { privateEntry } from "../daemon/service.ts";
import { admitPackageOutput,writePackageOutput } from "./output.ts";
import { collectPackage } from "./source.ts";
import { packPackage } from "./format.ts";
import { MAX_PACKAGE_BYTES } from "./tar.ts";
import { sha256 } from "./signatures.ts";
import { preparePublication, publishPackage } from "./publish.ts";
import { PublishReceipts } from "./receipts.ts";
import type { PackageArgs } from "./args.ts";
interface Options { cwd: string; dataDir: string; stdout?: (text: string) => void; stderr?: (text: string) => void; credential?: (reference: string) => Promise<string | undefined>; fetch?: (url: string, request: EgressRequest) => Promise<Response> }
function readFile(file: string, limit: number, secret = false): Buffer {
  if (secret) privateEntry(file, false); const before = lstatSync(file, { bigint: true }); if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(limit)) throw Error("Invalid package/key input.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const opened = fstatSync(fd, { bigint: true }); if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile() || opened.size > BigInt(limit) || secret && (opened.nlink !== 1n || typeof process.getuid === "function" && opened.uid !== BigInt(process.getuid()) || process.platform !== "win32" && (opened.mode & 0o077n) !== 0n)) throw Error("Private input changed or has unsafe permissions."); const bytes = Buffer.alloc(Number(opened.size)); let offset = 0; while (offset < bytes.length) { const size = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!size) throw Error("Input changed."); offset += size; } const after = fstatSync(fd, { bigint: true }), current = lstatSync(file, { bigint: true }); if (after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || after.size !== opened.size || current.dev !== opened.dev || current.ino !== opened.ino) throw Error("Input changed."); return bytes; } finally { closeSync(fd); }
}
export async function runPackageCommand(args: PackageArgs, options: Options): Promise<number> {
  const stdout = options.stdout ?? (text => process.stdout.write(text)), stderr = options.stderr ?? (text => process.stderr.write(text));
  try {
    if (args.kind === "pack") { const source = realpathSync(resolve(options.cwd, args.directory)), keyFile = resolve(options.cwd, args.keyFile), keyParent = realpathSync(dirname(keyFile)), keyPath = resolve(keyParent, keyFile.slice(keyFile.lastIndexOf(sep) + 1)), within = relative(source, keyPath); if (!within || !within.startsWith(".." + sep) && within !== ".." && !within.startsWith(sep)) throw Error("Signing key must be outside package contents."); const output = resolve(options.cwd, args.output); if (!output.endsWith(".mpkg") || existsSync(output)) throw Error("Package output must be a new .mpkg file.");
      const destination=admitPackageOutput(output);
      const key = createPrivateKey(readFile(keyPath, 16384, true)), files = await collectPackage(source), bytes = packPackage(files, key); await writePackageOutput(destination,bytes); const result = { status: "publisher-signed", path: output, archiveDigest: sha256(bytes), files: files.length }; stdout(args.json ? JSON.stringify(result) + "\n" : `Publisher-signed package: ${output}\nSHA-256: ${result.archiveDigest}\nMarketplace approval is still required.\n`); return 0;
    }
    const bytes = readFile(resolve(options.cwd, args.file), MAX_PACKAGE_BYTES), plan = preparePublication(bytes, args.registry);
    if (args.dryRun || !args.confirm) { stdout(JSON.stringify(plan.preview, null, args.json ? undefined : 2) + "\n"); return 0; }
    if (args.confirm !== plan.digest) throw Error("Package digest does not match confirmation.");
    const reference = args.tokenRef ?? "env:GH_TOKEN", keys = new Keychain();
    const token = options.credential ? await options.credential(reference) : await (async () => { const result = await keys.get(reference); if (!result.ok) throw Error("Registry credential is unavailable."); return result.value ?? (reference.startsWith("env:") ? process.env[reference.slice(4)] : undefined); })();
    if (!token) throw Error("Registry credential is unavailable."); const dataDir = args.dataDir ? resolve(options.cwd, args.dataDir) : options.dataDir, network = options.fetch ? undefined : new Egress({ auditLog: join(dataDir, "egress", "packages.jsonl") });
    try { const receipt = await publishPackage(plan, { token, fetch: options.fetch ?? ((url, request) => network!.fetch(url, request)), store: new PublishReceipts(dataDir) }); const result = { state: receipt.state, url: receipt.url, archiveDigest: receipt.digest, registry: receipt.registry }; stdout(args.json ? JSON.stringify(result) + "\n" : receipt.state === "submitted" ? `Submitted for registry review: ${receipt.url}\nScanning, marketplace countersigning and listing remain pending.\n` : "Publication is uncertain. Inspect the registry and retain receipts; no automatic retry was made.\n"); return receipt.state === "submitted" ? 0 : 1; } finally { await network?.close(); }
  } catch { stderr("Package command failed. Check the manifest, allowlist, license, key permissions, output, confirmation and publication receipts. No package code was executed.\n"); return 1; }
}
