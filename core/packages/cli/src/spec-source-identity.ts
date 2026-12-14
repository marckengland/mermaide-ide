import { gitEnvironment } from './git-workflow/executor.ts';
import { execFile } from "node:child_process";
import { constants, closeSync, fstatSync, lstatSync, openSync, readlinkSync, readSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { relativeInside } from "@mermaide/policy";
import { documentHash, emptySourceIdentity, withoutTaskStatuses, type SourceIdentity, type SourceIdentityPort } from "@mermaide/specs";

const execute = promisify(execFile);
export interface SpecSourceIdentityOptions {
  readonly workspace: string;
  readonly readAccess: (absolute: string) => { readonly allowed: boolean };
  readonly ignored?: (absolute: string) => boolean;
  readonly managedDirectories?: readonly string[];
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}

/** A bounded, ephemeral manifest of admitted workspace inputs; never a code index. */
export function createSpecSourceIdentity(options: SpecSourceIdentityOptions): SourceIdentityPort {
  const workspace = realpathSync(options.workspace);
  const maxFiles = options.maxFiles ?? 20_000;
  const maxBytes = options.maxBytes ?? 100_000_000;
  const managed = (file: string): boolean => {
    const rel = relativeInside(workspace, file);
    return rel === undefined || /(^|[/\\])(?:\.git|node_modules)(?:[/\\]|$)/.test(rel)
      || (options.managedDirectories ?? []).some((directory) => relativeInside(directory, file) !== undefined);
  };
  async function scan(signal?: AbortSignal): Promise<SourceIdentity> {
    if ((options.managedDirectories ?? []).some((directory) => relativeInside(directory, workspace) !== undefined)) return emptySourceIdentity();
    const gitEnv = { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
    let complete = true;
    let revision: string | null = null;
    let paths: string[] | undefined;
    const tracked = new Set<string>();
    try {
      const listed = await execute("git", ["-c", "core.fsmonitor=false", "ls-files", "--cached", "-z"], { cwd: workspace, env: gitEnv, maxBuffer: 8_000_000, signal, timeout: 10_000 });
      for (const file of listed.stdout.split(String.fromCharCode(0)).filter(Boolean)) tracked.add(file);
      const untracked = await execute("git", ["-c", "core.fsmonitor=false", "ls-files", "--others", "--exclude-standard", "-z"], { cwd: workspace, env: gitEnv, maxBuffer: 8_000_000, signal, timeout: 10_000 });
      paths = [...new Set([...tracked, ...untracked.stdout.split(String.fromCharCode(0)).filter(Boolean)])];
      try { revision = (await execute("git", ["-c", "core.fsmonitor=false", "rev-parse", "HEAD"], { cwd: workspace, env: gitEnv, signal, timeout: 10_000 })).stdout.trim(); } catch { /* A new repository has no HEAD. */ }
    } catch (error) {
      if (signal?.aborted || (error as NodeJS.ErrnoException).code !== undefined && (error as { code?: unknown }).code !== 128) return emptySourceIdentity();
    }
    if (!paths) {
      paths = [];
      let entries = 0;
      const walk = (directory: string): void => {
        const directoryHandle = opendirSync(directory);
        try {
        for (let entry = directoryHandle.readSync(); entry !== null; entry = directoryHandle.readSync()) {
          if (++entries > maxFiles) { complete = false; return; }
          const file = path.join(directory, entry.name);
          if (managed(file) || options.ignored?.(file) || !options.readAccess(file).allowed) continue;
          if (entry.isDirectory()) walk(file);
          else paths!.push(path.relative(workspace, file));
        }
        } finally { directoryHandle.closeSync(); }
      };
      try { walk(workspace); } catch { complete = false; }
    }
    const manifest: [string, string, number][] = [];
    const captured = new Set<string>();
    const linkTargets = new Set<string>();
    let bytes = 0;
    let count = 0;
    for (const relative of paths.sort()) {
      if (signal?.aborted || count >= maxFiles) { complete = false; break; }
      const absolute = path.resolve(workspace, relative);
      if (managed(absolute) || (!tracked.has(relative) && options.ignored?.(absolute)) || !options.readAccess(absolute).allowed) continue;
      count++;
      let fd: number | undefined;
      let present = false;
      try {
        const stat = lstatSync(absolute);
        present = true;
        const canonical = realpathSync(absolute);
        if (relativeInside(workspace, canonical) === undefined) { complete = false; continue; }
        if (!options.readAccess(canonical).allowed || (!tracked.has(relative) && options.ignored?.(canonical))) continue;
        const name = relative.split(path.sep).join("/");
        if (stat.isSymbolicLink()) {
          // Pin the link and its resolved destination. The normal scan reads admitted target files under their own paths.
          if (bytes + stat.size > maxBytes) { complete = false; break; }
          const target = lstatSync(canonical);
          const directory = target.isDirectory();
          if (directory && options.ignored?.(canonical)) { complete = false; continue; }
          const link = readlinkSync(absolute, { encoding: "buffer" });
          const after = lstatSync(absolute);
          if (after.ino !== stat.ino || after.dev !== stat.dev || after.ctimeMs !== stat.ctimeMs || link.length + bytes > maxBytes || realpathSync(absolute) !== canonical) { complete = false; continue; }
          bytes += link.length;
          const destination = path.relative(workspace, canonical).split(path.sep).join("/");
          manifest.push([name, documentHash(Buffer.concat([Buffer.from("symlink\0" + destination + "\0"), link])), target.mode & 0o777]);
          if (!directory) linkTargets.add(canonical);
          continue;
        }
        if (!stat.isFile()) { complete = false; continue; }
        if (bytes + stat.size > maxBytes) { complete = false; break; }
        fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = fstatSync(fd);
        if (opened.dev !== stat.dev || opened.ino !== stat.ino) { complete = false; continue; }
        if (opened.size !== stat.size || opened.size + bytes > maxBytes) { complete = false; continue; }
        const buffer = Buffer.alloc(opened.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const read = readSync(fd, buffer, length, buffer.length - length, null);
          if (read === 0) break;
          length += read;
        }
        if (length !== opened.size) complete = false;
        const content = buffer.subarray(0, length);
        const after = fstatSync(fd);
        if (opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs || opened.size !== after.size) complete = false;
        bytes += content.byteLength;
        const normalized = /(?:^|\/)tasks\.md$/.test(relative.replaceAll(path.sep, "/")) ? withoutTaskStatuses(content.toString("utf8")) : content;
        let identity: Buffer | string = normalized;
        const segments = relative.split(path.sep);
        if (segments.length === 4 && [".kiro", ".mermaide"].includes(segments[0] ?? "") && segments[1] === "specs" && segments[3] === "spec.json") {
          const state: unknown = JSON.parse(content.toString("utf8"));
          if (typeof state !== "object" || state === null || Array.isArray(state)) { complete = false; continue; }
          const configuration = Object.fromEntries(Object.entries(state).filter(([key]) => !["version", "runs", "phase"].includes(key)).sort(([a], [b]) => a.localeCompare(b)));
          // A receipt-only state file adds no new checked input.
          if (Object.keys(configuration).length === 0) continue;
          identity = JSON.stringify(configuration);
        }
        manifest.push([name, documentHash(identity), opened.mode & 0o777]);
        captured.add(canonical);
      } catch (error) {
        // Absence is already represented by the missing manifest entry. Git committing a
        // verified deletion must not change the identity of the unchanged working source.
        if (present || (error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
      }
      finally { if (fd !== undefined) closeSync(fd); }
    }
    return { revision, contentSha256: documentHash(JSON.stringify(manifest)), complete: complete && [...linkTargets].every(target => captured.has(target)) };
  }
  return { async capture(signal) {
    // A changing enumeration or read cannot certify a partial or mixed tree.
    const before = await scan(signal);
    const after = await scan(signal);
    return { ...before, complete: before.complete && after.complete && before.revision === after.revision && before.contentSha256 === after.contentSha256 };
  } };
}
