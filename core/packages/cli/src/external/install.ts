import { acquireExclusiveLock } from "@mermaide/storage";
import { createReadStream, mkdirSync, realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { EgressRequest } from "@mermaide/egress";
import { z } from "zod";
import { atomicJson, type ExternalEntry } from "./registry.ts";
import { archivePath, unpackArchive } from "./archive.ts";
import { TAR_FILE_BYTES, unpackTarFile } from "./archive-file.ts";
export interface InstallRun { command: string; args: string[]; cwd: string; env: Record<string, string>; hosts: string[] }
interface Options { directory: string; network: { readonly fetch: (url: string, request: EgressRequest) => Promise<Response> }; run(request: InstallRun): Promise<void> }
const Receipt = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), fingerprint: z.string().regex(/^[a-f0-9]{64}$/), command: z.string(), args: z.array(z.string()), hosts: z.array(z.string()), tree: z.string().regex(/^[a-f0-9]{64}$/), checksumVerified: z.boolean(), pythonRuntime: z.boolean().default(false) }).strict();
export type ExternalInstall = z.infer<typeof Receipt>;
const within = (root: string, file: string) => { const rel = relative(root, file); return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel); };
export async function installTree(root: string, pythonRuntime = false): Promise<string> {
  const digest = createHash("sha256"), runtimes = new Map<string, string>(); let files = 0, bytes = 0;
  const visit = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      if (directory === root && name === "receipt.json") continue;
      const file = join(directory, name), info = await lstat(file), rel = relative(root, file);
      if (++files > 50_000) throw new Error("Agent install exceeds inspection bounds.");
      digest.update(rel + "\0" + (info.mode & 0o777).toString(8) + "\0");
      if (info.isSymbolicLink()) {
        const target = await realpath(file);
        if (within(root, target)) digest.update("link:" + relative(root, target));
        else {
          const slot = rel.replaceAll("\\", "/");
          if (!pythonRuntime || !/^tools\/[^/]+\/bin\/python(?:\d+(?:\.\d+)*)?$/.test(slot) || !/^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(basename(target))) throw new Error("Agent install contains an escaping link.");
          const runtime = await stat(target); if (!runtime.isFile() || !(runtime.mode & 0o111) || runtime.size > 134_217_728) throw new Error("Python runtime is not a bounded executable.");
          let hash = runtimes.get(target); if (!hash) { hash = createHash("sha256").update(await readFile(target)).digest("hex"); runtimes.set(target, hash); }
          digest.update("python-runtime:" + target + ":" + hash);
        }
      }
      else if (info.isDirectory()) await visit(file);
      else if (info.isFile()) { bytes += info.size; if (bytes > 536_870_912) throw new Error("Agent install exceeds inspection bounds."); for await (const chunk of createReadStream(file)) digest.update(chunk); }
      else throw new Error("Agent install contains a special file.");
    }
  };
  await visit(root); return digest.digest("hex");
}
export class ExternalInstaller {
  readonly #options: Options;
  readonly #pending = new Set<string>();
  constructor(options: Options) { mkdirSync(options.directory, { recursive: true, mode: 0o700 }); this.#options = { ...options, directory: realpathSync.native(options.directory) }; }
  async get(id: string): Promise<ExternalInstall | undefined> {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error("Invalid agent ID.");
    const root = join(this.#options.directory, id);
    let receipt: ExternalInstall;
    try { receipt = Receipt.parse(JSON.parse(await readFile(join(root, "receipt.json"), "utf8"))); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw new Error("Agent install receipt is invalid."); }
    if (receipt.id !== id || !within(root, receipt.command) || !within(root, await realpath(receipt.command)) || receipt.tree !== await installTree(root, receipt.pythonRuntime)) throw new Error("Installed agent files changed; inspect and reinstall before starting it.");
    return receipt;
  }
  async install(entry: ExternalEntry, platform = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`): Promise<ExternalInstall> {
    if ("command" in entry) throw new Error("Custom commands do not need installation.");
    if (this.#pending.has(entry.id)) throw new Error("This agent is already being installed.");
    const lock = acquireExclusiveLock(join(this.#options.directory, ".install-locks", `${entry.id}.db`));
    if (!lock) throw new Error("This agent is already being installed by another Core.");
    this.#pending.add(entry.id);
    const root = join(this.#options.directory, entry.id), stage = join(this.#options.directory, `.stage-${randomUUID()}`);
    let materialized = false, activated = false;
    try {
      const old = await this.get(entry.id); if (old) { if (old.fingerprint === entry.fingerprint) return old; throw new Error("An installed identity cannot be replaced silently. Remove its installation before selecting a different source."); }
      await mkdir(stage, { recursive: true, mode: 0o700 });
      let command: string, args: string[], checksumVerified = false, pythonRuntime = false;
      const distribution = entry.distribution;
      if (distribution.binary?.[platform]) {
        const binary = distribution.binary[platform]!;
        const response = await this.#options.network.fetch(binary.archive, { purpose: "registry", signal: AbortSignal.timeout(120_000) });
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("Agent download failed."); }
        const streamed = /\.(?:tar|tgz|tar\.gz)(?:\?|$)/i.test(binary.archive), download = join(stage, `.download-${randomUUID()}`), digest = createHash("sha256");
        const reader = response.body.getReader(), chunks: Uint8Array[] = [], output = streamed ? await open(download, "wx", 0o600) : undefined; let size = 0;
        try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > (streamed ? TAR_FILE_BYTES : 134_217_728)) throw new Error("Agent download exceeds bounds."); digest.update(item.value); if (output) await output.writeFile(item.value); else chunks.push(item.value); } } finally { try { await output?.close(); } finally { await reader.cancel(); } }
        const bytes = streamed ? undefined : Buffer.concat(chunks);
        if (binary.sha256) { if (digest.digest("hex") !== binary.sha256.toLowerCase()) throw new Error("Agent archive checksum mismatch."); checksumVerified = true; }
        if (binary.env && Object.keys(binary.env).length) throw new Error("Distribution environment overrides require an explicit custom command.");
        command = join(stage, archivePath(binary.cmd)); args = binary.args ?? [];
        if (streamed) { try { await unpackTarFile(download, binary.archive, stage); } finally { await rm(download, { force: true }); } }
        else if (/\.(?:zip|tbz2|tar\.bz2)(?:\?|$)/i.test(binary.archive)) await unpackArchive(bytes!, binary.archive, stage);
        else { await mkdir(resolve(command, ".."), { recursive: true }); await writeFile(command, bytes!, { flag: "wx", mode: 0o700 }); }
        if (!(await lstat(command)).isFile()) throw new Error("The declared executable is not a regular file."); await chmod(command, 0o700);
      } else if (distribution.npx) {
        const spec = distribution.npx;
        if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(spec.package)) throw new Error("An exact pinned npm version is required.");
        if (spec.env && Object.keys(spec.env).length) throw new Error("Distribution environment overrides require a custom command.");
        await this.#options.run({ command: "npm", args: ["install", "--prefix", stage, "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org", spec.package], cwd: stage, env: { npm_config_cache: join(stage, ".cache") }, hosts: ["registry.npmjs.org"] });
        const name = spec.package.slice(0, spec.package.lastIndexOf("@")), packageRoot = join(stage, "node_modules", name);
        const pkg = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
        const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
        if (bins.length !== 1 || typeof bins[0] !== "string") throw new Error("Package has no unambiguous executable; use a custom command.");
        command = resolve(packageRoot, bins[0]); if (!within(stage, command)) throw new Error("Unsafe package executable."); await chmod(command, 0o700); args = spec.args ?? [];
      } else if (distribution.uvx) {
        pythonRuntime = true;
        const spec = distribution.uvx;
        if (!/^[a-z0-9][a-z0-9._-]*==\d+\.\d+\.\d+(?:[a-z0-9.]*)$/i.test(spec.package)) throw new Error("An exact pinned Python version is required.");
        if (spec.env && Object.keys(spec.env).length) throw new Error("Distribution environment overrides require a custom command.");
        // uv writes absolute interpreter paths: materialize an inactive private tree, then activate only its receipt.
        await mkdir(root, { mode: 0o700 }); materialized = true;
        await this.#options.run({ command: "uv", args: ["tool", "install", "--no-config", "--no-build", "--index-url", "https://pypi.org/simple", spec.package], cwd: root, env: { UV_TOOL_DIR: join(root, "tools"), UV_TOOL_BIN_DIR: join(root, "bin"), UV_CACHE_DIR: join(root, ".cache"), UV_PYTHON_DOWNLOADS: "never" }, hosts: ["pypi.org", "files.pythonhosted.org"] });
        const bins = await readdir(join(root, "bin")); if (bins.length !== 1) throw new Error("Package has no unambiguous executable; use a custom command.");
        command = await realpath(join(root, "bin", bins[0]!)); args = spec.args ?? [];
      } else throw new Error("No declared distribution supports this platform.");
      const payload = materialized ? root : stage;
      if (!within(payload, await realpath(command))) throw new Error("Unsafe package executable.");
      await rm(join(payload, ".cache"), { recursive: true, force: true });
      const receipt: ExternalInstall = { id: entry.id, fingerprint: entry.fingerprint, command: join(root, relative(payload, command)), args, hosts: entry.hosts, tree: await installTree(payload, pythonRuntime), checksumVerified, pythonRuntime };
      await atomicJson(join(payload, "receipt.json"), receipt); if (!materialized) await rename(stage, root); activated = true; return receipt;
    } finally { this.#pending.delete(entry.id); try { await rm(stage, { recursive: true, force: true }); if (materialized && !activated) await rm(root, { recursive: true, force: true }); } finally { lock.release(); } }
  }
}
