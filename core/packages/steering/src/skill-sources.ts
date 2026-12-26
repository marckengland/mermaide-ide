import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { SkillSource, SkillSourceRequest } from "@mermaide/protocol";
import { reviewedFileMode } from "@mermaide/config";

export interface PreparedSkillSource { readonly source: SkillSource; readonly files: Record<string, string>; readonly identity: string }
export interface SkillSourceOptions {
  readonly readAccess: (file: string) => { readonly allowed: boolean };
  /** The host supplies its policy-enforced registry egress, without provider credentials. */
  readonly network?: (url: string) => Promise<unknown>;
  readonly registry?: (id: string) => { readonly files: Record<string, string>; readonly repository: string; readonly ref: string; readonly revision: string; readonly sha256: string };
}
export interface PreparedPearlSource { readonly source: SkillSource; readonly files: Record<string, Buffer>; readonly modes: Record<string, number>; readonly identity: string }
export interface PearlSourceOptions extends Omit<SkillSourceOptions, "registry"> {
  readonly registry?: (id: string) => { readonly files: Readonly<Record<string, string | Buffer>>; readonly modes?: Readonly<Record<string, number>>; readonly repository: string; readonly ref: string; readonly revision: string; readonly sha256: string };
}
export async function loadPearlSource(request: SkillSourceRequest, options: PearlSourceOptions): Promise<PreparedPearlSource> {
  return loadSourceTree(request, options, true);
}
export async function loadSkillSource(request: SkillSourceRequest, options: SkillSourceOptions): Promise<PreparedSkillSource> {
  const result = await loadSourceTree(request, options, false);
  return { source: result.source, identity: result.identity, files: Object.fromEntries(Object.entries(result.files).map(([file, content]) => [file, utf8(content)])) };
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validPath = (value: string) => value.length > 0 && value.length <= 4096 && !value.includes("\\") && !value.includes(":") && !value.includes("\0") && !value.startsWith("/") && value.split("/").every((part) => part !== ".." && part !== "." && part !== "");
const forbidden = (value: string) => value.split("/").some((part) => /^\.env(?:\.|$)|^(?:auth|credentials|secrets)(?:\.|$)|^id_(?:rsa|ed25519)$|\.(?:pem|key|p12)$/i.test(part));
const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";
const utf8 = (content: Buffer): string => { const value = content.toString("utf8"); if (!Buffer.from(value).equals(content)) throw new Error("Skill sources must contain UTF-8 text files."); return value; };

/** A preview freezes a bounded owned tree. It never writes the destination or runs source commands. */
async function loadSourceTree(request: SkillSourceRequest, options: PearlSourceOptions, pearl: boolean): Promise<PreparedPearlSource> {
  const files: Record<string, Buffer> = {}, modes: Record<string, number> = {};
  let bytes = 0;
  const manifests = pearl ? ["PEARL.md", "plugin.json", ".claude-plugin/plugin.json"] : ["SKILL.md"];
  const hasManifest = (paths: readonly string[]) => manifests.some((file) => paths.includes(file));
  const add = (file: string, input: string | Buffer, mode = 0o600) => {
    const content = Buffer.from(input);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error("Source modes must be ordinary file permissions.");
    if (!pearl) utf8(content);
    if (!validPath(file) || forbidden(file)) throw new Error("Skill sources cannot contain credential stores or escaping paths.");
    const size = Buffer.byteLength(content); bytes += size;
    if (size > 1_048_576 || bytes > 10_485_760 || Object.keys(files).length >= 500 || (!pearl && content.includes(0))) throw new Error("The skill source exceeds bounded text-file limits.");
    Object.defineProperty(files, file, { value: content, enumerable: true, writable: true, configurable: true });
    Object.defineProperty(modes, file, { value: mode & 0o111 ? 0o700 : 0o600, enumerable: true, writable: true, configurable: true });
  };
  let revision: string | null = null, location = request.location, ref: string | null = request.ref ?? null;
  if (request.kind === "registry") {
    if (!options.registry) throw new Error("The skill registry is unavailable.");
    const found = options.registry(request.location);
    if (request.ref && request.ref !== found.ref) throw new Error("The requested registry version is unavailable.");
    for (const [file, content] of Object.entries(found.files).sort(([a], [b]) => a.localeCompare(b))) add(file, content, found.modes && Object.hasOwn(found.modes, file) ? found.modes[file] : undefined);
    revision = found.revision; ref = found.ref;
  } else if (request.kind === "folder") {
    if (request.ref) throw new Error("A local folder cannot have a repository ref.");
    const sourceRoot = path.resolve(request.location);
    if (request.subpath && !validPath(request.subpath)) throw new Error("Invalid skill subpath.");
    const selected = path.resolve(sourceRoot, request.subpath ?? "");
    if (!lstatSync(selected).isDirectory() || lstatSync(selected).isSymbolicLink()) throw new Error("Skill roots must be regular directories without links.");
    if (!options.readAccess(selected).allowed) throw new Error("The skill source is excluded by the read policy.");
    const root = realpathSync(selected);
    if (request.subpath && root !== path.resolve(realpathSync(sourceRoot), request.subpath)) throw new Error("Skill subpaths cannot escape through directory links.");
    if (!options.readAccess(root).allowed) throw new Error("The skill source is excluded by the read policy.");
    if (!hasManifest(manifests.filter((file) => { try { return lstatSync(path.join(root, file)).isFile(); } catch { return false; } }))) throw new Error(`The selected folder must contain ${manifests.join(" or ")}.`);
    const walk = (directory: string, prefix = "", depth = 0) => {
      if (depth > 20) throw new Error("The skill source exceeds directory limits.");
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name === ".git") continue;
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name, absolute = path.join(directory, entry.name);
        if (!validPath(relative) || forbidden(relative)) throw new Error("Skill sources cannot contain credential stores or escaping paths.");
        if (!options.readAccess(absolute).allowed) throw new Error("A skill source file is excluded by its read policy.");
        if (entry.isSymbolicLink()) throw new Error("Skill sources cannot contain links.");
        if (entry.isDirectory()) { walk(absolute, relative, depth + 1); continue; }
        const stat = lstatSync(absolute);
        if (!stat.isFile() || stat.size > 1_048_576) throw new Error("Skill sources must contain bounded regular files.");
        let fd: number | undefined;
        try {
          fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const before = fstatSync(fd), buffer = Buffer.alloc(stat.size + 1); let length = 0;
          const mode = pearl ? reviewedFileMode(fd, before.mode) : before.mode & 0o777;
          while (length < buffer.length) { const read = readSync(fd, buffer, length, buffer.length - length, null); if (read === 0) break; length += read; }
          const content = buffer.subarray(0, length), after = fstatSync(fd);
          if (before.ino !== stat.ino || before.dev !== stat.dev || before.size !== stat.size || before.mode !== stat.mode || before.mode !== after.mode || before.ctimeMs !== stat.ctimeMs || before.mtimeMs !== stat.mtimeMs || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs || content.length !== stat.size || realpathSync(absolute) !== absolute || !options.readAccess(absolute).allowed) throw new Error("The skill source changed during inspection.");
          if (pearl && mode !== reviewedFileMode(fd, after.mode)) throw new Error("The Pearl source permissions changed during inspection.");
          add(relative, content, mode);
        } finally { if (fd !== undefined) closeSync(fd); }
      }
    };
    walk(root); location = root;
  } else {
    const url = new URL(request.location);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port) throw new Error("Use a public HTTPS repository URL without credentials.");
    if (!options.network) throw new Error("Repository access requires the host registry network policy.");
    const segments = url.pathname.replace(/\.git\/?$/, "").split("/").filter(Boolean);
    if (url.hostname !== "github.com" || segments.length !== 2 || !segments.every((part) => /^[\w.-]+$/.test(part))) throw new Error("Only public github.com repository sources are supported; use a reviewed local folder for other hosts.");
    const subpath = request.subpath ?? "";
    if (subpath && !validPath(subpath)) throw new Error("Invalid skill subpath.");
    const api = `https://api.github.com/repos/${segments.join("/")}`;
    const commit = record(await options.network(`${api}/commits/${encodeURIComponent(ref ?? "HEAD")}`));
    revision = text(commit.sha);
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("The repository ref did not resolve to an immutable commit.");
    const treeSha = text(record(record(commit.commit).tree).sha);
    if (!/^[a-f0-9]{40}$/.test(treeSha)) throw new Error("The repository commit has no immutable tree identity.");
    const tree = record(await options.network(`${api}/git/trees/${treeSha}?recursive=1`));
    if (tree.truncated !== false || !Array.isArray(tree.tree) || tree.tree.length > 100_000) throw new Error("The repository tree is incomplete or exceeds inspection bounds.");
    const prefix = subpath ? `${subpath}/` : "";
    const selected = tree.tree.map(record).filter((entry) => text(entry.path).startsWith(prefix) && entry.type !== "tree");
    if (selected.length > 500 || !hasManifest(selected.map((entry) => text(entry.path).slice(prefix.length)))) throw new Error(`Select a bounded repository subpath containing ${manifests.join(" or ")}.`);
    for (const entry of selected.sort((a, b) => text(a.path).localeCompare(text(b.path)))) {
      const file = text(entry.path).slice(prefix.length), sha = text(entry.sha);
      if (entry.type !== "blob" || !["100644", "100755"].includes(text(entry.mode)) || !/^[a-f0-9]{40}$/.test(sha) || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 1_048_576 || !validPath(file) || forbidden(file)) throw new Error("Repository skill content contains an unsupported file or credential path.");
      const blob = record(await options.network(`${api}/git/blobs/${sha}`));
      if (blob.encoding !== "base64" || text(blob.content).length > 1_500_000) throw new Error("Repository blob content is unavailable or exceeds limits.");
      const content = Buffer.from(text(blob.content).replace(/\s/g, ""), "base64");
      // Git's blob identity authenticates bytes returned by the content endpoint.
      const actual = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
      if (actual !== sha || content.length !== entry.size) throw new Error("Repository blob identity does not match its pinned tree.");
      add(file, content, entry.mode === "100755" ? 0o700 : 0o600);
    }
    location = `https://github.com/${segments.join("/")}`; ref ??= "HEAD";
  }
  if (!hasManifest(Object.keys(files))) throw new Error(`The source does not contain ${manifests.join(" or ")}.`);
  const sha256 = digest(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([file, content]) => pearl ? [file, content.toString("base64"), modes[file]] : [file, utf8(content)]));
  const source: SkillSource = { kind: request.kind, location, ref, revision, sha256, ...(request.kind === "repository" && request.subpath ? { subpath: request.subpath } : {}) };
  return { source, modes, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), identity: digest({ source, subpath: request.subpath ?? null }) };
}
