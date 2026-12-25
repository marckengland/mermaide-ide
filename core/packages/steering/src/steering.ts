// The steering engine (R4, design: "Steering and AGENTS.md"). It reads the config compiler's
// effective items on every call, so `.mermaide` and connector steering (`.mermaide` wins by id,
// the compiler decides that) and AGENTS.md edits apply without restarting the Core: the config
// service recompiles when a watched folder changes, and file bodies are read again when their
// size or modification time changes.
//
// Inclusion, from the validated front-matter (a file without any is `always`):
// - always: every turn, sorted by path, in the cached prefix.
// - fileMatch: when a file in the turn's file set matches `fileMatchPattern` (a glob or a list;
//   a pattern without a `/` also matches the file name anywhere, like `*.test.ts`).
// - manual: when the prompt references it as `#name` (the file name without `.md`, or its
//   front-matter `name`). Any steering that isn't `always` can be pulled in this way.
// - auto: only its name and description, in an index; the model loads it with `steering_load`.
// The AGENTS.md chain (4.2's `agentsMdChain`) comes after the steering index: `~/AGENTS.md`, the
// root file, then the closest file above each folder in the file set, nearer last.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { agentsMdChain, MAX_CONFIG_FILE_BYTES, splitFrontMatter, type ConfigItem, type ConfigScope } from "@mermaide/config";
import type { ContributedSection, PromptContributor, PromptInput } from "@mermaide/engine";
import { canonicalPath, pathBelow } from "@mermaide/policy";
import { Inliner, type InlineOptions } from "./inline.ts";

export type Inclusion = "always" | "fileMatch" | "manual" | "auto";

export interface SteeringFile {
  readonly id: string;
  /** The file name without `.md`: what `#name` and `steering_load` use. */
  readonly name: string;
  /** The front-matter `name`, when it has one (auto steering must). */
  readonly title?: string;
  readonly description?: string;
  readonly inclusion: Inclusion;
  readonly patterns: readonly string[];
  readonly file: string;
  readonly scope: ConfigScope;
  readonly connector: string;
}

export interface SteeringOptions extends InlineOptions {
  /** Effective items. The host may select relevant items before proving admission. */
  readonly items: (select?: (item: ConfigItem) => boolean) => readonly ConfigItem[];
  /** Effective candidates before live admission, used only with an exact approval proof. */
  readonly alwaysCandidates?: () => readonly ConfigItem[];
  /** Exact approved source bytes. A configured check with no hash denies the source. */
  readonly approvedHash?: (item: ConfigItem) => string | undefined;
  /** For showing user files as `~/…`. */
  readonly home?: string;
}

export const STEERING_LOAD = "steering_load";
const INCLUSIONS: readonly Inclusion[] = ["always", "fileMatch", "manual", "auto"];
/** `#name` in a prompt: a word that starts with a letter or digit; a trailing `.` ends the name. */
const MENTION = /(?:^|[\s(,;])#([A-Za-z0-9][\w-]*(?:\.[\w-]+)*)/g;
const MAX_DESCRIPTION = 500;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);

/** A steering item's inclusion settings, from its validated front-matter. */
export function steeringFile(item: ConfigItem, redact?: SteeringOptions["redact"]): SteeringFile | undefined {
  if (item.kind !== "steering") return undefined;
  const data: Record<string, unknown> = typeof item.data === "object" && item.data !== null ? { ...item.data } : {};
  const inclusion = INCLUSIONS.find((mode) => mode === data.inclusion) ?? "always";
  const pattern = data.fileMatchPattern;
  const patterns = typeof pattern === "string" ? [pattern] : Array.isArray(pattern) ? pattern.filter((entry): entry is string => typeof entry === "string") : [];
  const title = text(data.name);
  const description = text(typeof data.description === "string" && redact ? redact(data.description, item.source.path) : data.description);
  return {
    id: item.id,
    name: item.id.slice("steering:".length),
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description: description.replace(/\s+/g, " ").slice(0, MAX_DESCRIPTION) }),
    inclusion,
    patterns,
    file: item.source.path,
    scope: item.scope,
    connector: item.source.connector,
  };
}

/** Whether a workspace-relative path (forward slashes) matches a glob. A pattern without `/` also matches the file name. */
export function matchesPattern(relative: string, pattern: string): boolean {
  const glob = pattern.trim().replace(/^\.\//, "");
  if (glob === "") return false;
  if (path.posix.matchesGlob(relative, glob)) return true;
  return !glob.includes("/") && path.posix.matchesGlob(path.posix.basename(relative), glob);
}

/** The `#name` mentions in a prompt, lowercased. */
export function mentions(prompt: string): Set<string> {
  const names = new Set<string>();
  for (const match of prompt.matchAll(MENTION)) if (match[1]) names.add(match[1].toLowerCase());
  return names;
}

const attribute = (value: string): string => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** File bodies by path, read again when their size or modification time changes. */
class TextCache {
  readonly #entries = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly text: string }>();

  read(file: string, approvedHash?: string): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
    try {
      if (approvedHash !== undefined) {
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CONFIG_FILE_BYTES) return { ok: false, message: "The approved source is not a bounded regular file." };
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const before = fstatSync(fd);
          if (before.dev !== info.dev || before.ino !== info.ino || before.size > MAX_CONFIG_FILE_BYTES) return { ok: false, message: "The approved source changed before it was read." };
          const buffer = Buffer.alloc(before.size + 1);
          let length = 0;
          while (length < buffer.length) { const read = readSync(fd, buffer, length, buffer.length - length, length); if (read === 0) break; length += read; }
          const after = fstatSync(fd);
          if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return { ok: false, message: "The approved source changed while it was read." };
          const bytes = buffer.subarray(0, length);
          if (createHash("sha256").update(bytes).digest("hex") !== approvedHash) return { ok: false, message: "The source content no longer matches its approval." };
          return { ok: true, text: bytes.toString("utf8").replace(/\r\n/g, "\n") };
        } finally { closeSync(fd); }
      }
      const stat = statSync(file);
      if (!stat.isFile()) return { ok: false, message: `${file} isn't a file` };
      if (stat.size > MAX_CONFIG_FILE_BYTES) return { ok: false, message: `${file} is over ${MAX_CONFIG_FILE_BYTES / 1024 / 1024} MiB` };
      const cached = this.#entries.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return { ok: true, text: cached.text };
      // CRLF steering and AGENTS.md files give the same prompt as LF ones.
      const content = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      this.#entries.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text: content });
      return { ok: true, text: content };
    } catch (error) {
      this.#entries.delete(file);
      return { ok: false, message: `${file} can't be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
}

/** Canonical, like the policy's workspace root, so steering's files are inside it whatever the spelling. */
const resolved = (dir: string): string => canonicalPath(dir);

export class SteeringEngine implements PromptContributor {
  readonly #options: SteeringOptions;
  readonly #workspace: string;
  readonly #cache = new TextCache();
  readonly #sources = new WeakMap<SteeringFile, ConfigItem>();

  constructor(options: SteeringOptions) {
    this.#workspace = resolved(options.workspace);
    this.#options = { ...options, workspace: this.#workspace };
  }

  /** The effective steering files, sorted by path. */
  list(inclusion?: Inclusion): SteeringFile[] {
    return this.#list(inclusion);
  }

  #list(inclusion?: Inclusion, omitAlways = false): SteeringFile[] {
    const matches = (mode: Inclusion | undefined) => (!omitAlways || mode !== "always") && (inclusion === undefined || mode === inclusion);
    const select = (item: ConfigItem) =>
      item.kind === "steering" && ((!omitAlways && inclusion === undefined) || matches(steeringFile(item)?.inclusion));
    return this.#options
      .items(select)
      .flatMap((item) => {
        const steering = steeringFile(item, this.#options.redact);
        if (!steering || !matches(steering.inclusion)) return [];
        this.#sources.set(steering, item);
        return [steering];
      })
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  }

  /** A file as the prompt names it: workspace-relative, `~/…`, or absolute. */
  display(file: string): string {
    const relative = pathBelow(this.#workspace, file);
    if (relative) return relative;
    const home = this.#options.home;
    if (home) {
      const fromHome = pathBelow(home, file);
      if (fromHome) return `~/${fromHome}`;
    }
    return file;
  }

  /** A workspace-relative path (forward slashes) for a file-set entry, or undefined outside the workspace. */
  #relative(file: string): string | undefined {
    return pathBelow(this.#workspace, path.resolve(this.#workspace, file)) || undefined;
  }

  /** Bind a config source to the exact raw bytes admitted for this use. */
  #read(item: ConfigItem | undefined, expected?: string): ReturnType<TextCache["read"]> {
    if (!item) return { ok: false, message: "The source item is unavailable." };
    if (!this.#options.approvedHash) return this.#cache.read(item.source.path);
    try {
      expected ??= this.#options.approvedHash(item);
      if (expected === undefined) return { ok: false, message: "The source has no current approval." };
      const file = item.source.path;
      const denied = { ok: false, message: "The approved source is no longer admitted for reading." } as const;
      if (!this.#options.readAccess(file).allowed) return denied;
      const canonical = canonicalPath(file);
      if (canonical !== file && !this.#options.readAccess(canonical).allowed) return denied;
      return this.#cache.read(file, expected);
    } catch { return { ok: false, message: "The source approval is unavailable." }; }
  }

  /** One steering file's section text, with its references resolved. */
  #render(steering: SteeringFile, inclusion: string, inliner: Inliner, problems: string[], read = this.#read(this.#sources.get(steering))): string | undefined {
    if (!read.ok) {
      problems.push(`steering ${steering.name}: ${read.message}`);
      return undefined;
    }
    const body = inliner.resolve(splitFrontMatter(read.text).body, steering.file).trim();
    return `<steering name="${attribute(steering.name)}" inclusion="${inclusion}" source="${attribute(this.display(steering.file))}">\n${body}\n</steering>`;
  }

  #section(steering: SteeringFile, slot: ContributedSection["slot"], inclusion: string, inliner: Inliner, problems: string[], read?: ReturnType<TextCache["read"]>): ContributedSection | undefined {
    const rendered = this.#render(steering, inclusion, inliner, problems, read);
    if (rendered === undefined) return undefined;
    return { id: `${steering.id}`, slot, label: `Steering (${inclusion}): ${steering.name}`, text: rendered, stable: slot !== "steering-turn", source: this.display(steering.file) };
  }

  #readAlways(candidates: readonly ConfigItem[], inliner: Inliner, problems: string[]): ContributedSection[] {
    const approvedHash = this.#options.approvedHash;
    if (!approvedHash) return [];
    const always = candidates.flatMap(item => {
      const steering = steeringFile(item);
      return steering?.inclusion === "always" ? [{ item, steering }] : [];
    }).sort((a, b) => (a.steering.file < b.steering.file ? -1 : a.steering.file > b.steering.file ? 1 : 0));
    return always.flatMap(({ item, steering }) => {
      // Check live approval at the read, then bind the admitted path and bytes to that digest.
      let expected: string | undefined;
      try { expected = approvedHash(item); } catch { return []; }
      if (expected === undefined) return [];
      const read = this.#read(item, expected);
      const section = this.#section(steering, "steering-always", "always", inliner, problems, read);
      return section ? [section] : [];
    });
  }

  /** Approved, readable auto sources only; resolving them never activates a capability. */
  automaticCandidates(): { readonly id: string; readonly name: string; readonly description: string; readonly section: ContributedSection }[] {
    if (!this.#options.approvedHash) return [];
    return this.list("auto").slice(0, 8).flatMap(file => {
      const section = this.#section(file, "steering-turn", "auto", new Inliner(this.#options), []);
      if (!section) return [];
      const description = this.#options.redact ? this.#options.redact(file.description ?? "", file.file) : file.description ?? "";
      return [{ id: file.id, name: file.title ?? file.name, description, section }];
    });
  }

  sections(input: PromptInput): { readonly sections: readonly ContributedSection[]; readonly problems: readonly string[] } {
    const candidates = this.#options.approvedHash ? this.#options.alwaysCandidates?.() : undefined;
    const all = this.#list(undefined, candidates !== undefined);
    const problems: string[] = [];
    const inliner = new Inliner(this.#options);
    const sections: ContributedSection[] = [];
    const push = (section: ContributedSection | undefined) => {
      if (section) sections.push(section);
    };

    if (candidates === undefined) {
      for (const steering of all.filter((candidate) => candidate.inclusion === "always")) push(this.#section(steering, "steering-always", "always", inliner, problems));
    } else {
      for (const section of this.#readAlways(candidates, inliner, problems)) push(section);
    }

    const auto = all.filter((candidate) => candidate.inclusion === "auto");
    if (auto.length > 0 && input.tools.has(STEERING_LOAD)) {
      const lines = auto
        .map((steering) => `- ${steering.title ?? steering.name}${steering.description ? `: ${steering.description}` : ""}`)
        .sort()
        .join("\n");
      sections.push({
        id: "steering-index",
        slot: "steering-index",
        label: "Steering index (auto)",
        text: `<steering_index>\nThese steering files apply to some tasks only. When one applies to the task, load it with the ${STEERING_LOAD} tool before you go on:\n${lines}\n</steering_index>`,
        stable: true,
      });
    }

    const chain = agentsMdChain({ items: this.#options.items(item => item.kind === "instructions" && item.source.connector === "agents-md"), workspace: this.#workspace, files: [...input.files, ...input.folders.map((folder) => path.join(folder, "_"))] });
    for (const item of chain) {
      const read = this.#read(item);
      if (!read.ok) {
        problems.push(`AGENTS.md: ${read.message}`);
        continue;
      }
      const dir = typeof item.data === "object" && item.data !== null && "dir" in item.data && typeof item.data.dir === "string" ? item.data.dir : "";
      // `~/AGENTS.md` and the root file are in every turn; a nested one depends on the file set.
      const nested = item.scope === "workspace" && dir !== "";
      const source = this.display(item.source.path);
      sections.push({ id: item.id, slot: "agents-md", label: `AGENTS.md: ${source}`, text: `<agents_md path="${attribute(source)}">\n${read.text.trim()}\n</agents_md>`, stable: !nested, source });
    }

    const files = input.files.flatMap((file) => this.#relative(file) ?? []);
    const matched = all.filter((steering) => steering.inclusion === "fileMatch" && steering.patterns.some((pattern) => files.some((file) => matchesPattern(file, pattern))));
    for (const steering of matched) push(this.#section(steering, "steering-turn", "fileMatch", inliner, problems));
    const named = mentions(input.prompt);
    const manual = all.filter((steering) => steering.inclusion !== "always" && !matched.includes(steering) && (named.has(steering.name.toLowerCase()) || (steering.title !== undefined && named.has(steering.title.toLowerCase()))));
    for (const steering of manual) push(this.#section(steering, "steering-turn", "manual", inliner, problems));

    return { sections, problems: [...problems, ...inliner.problems] };
  }

  /** The `steering_load` tool's lookup: a steering file by name (file name or front-matter `name`, any case), references resolved. */
  load(name: string): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
    const wanted = name.trim().toLowerCase().replace(/^#/, "");
    const all = this.list();
    const steering = all.find((candidate) => candidate.name.toLowerCase() === wanted) ?? all.find((candidate) => candidate.title?.toLowerCase() === wanted);
    if (!steering) {
      const names = all.filter((candidate) => candidate.inclusion !== "always").map((candidate) => candidate.title ?? candidate.name);
      return { ok: false, message: `No steering file named ${name}.${names.length > 0 ? ` These can be loaded: ${names.join(", ")}.` : " There's no steering to load."}` };
    }
    const problems: string[] = [];
    const rendered = this.#render(steering, steering.inclusion, new Inliner(this.#options), problems);
    return rendered === undefined ? { ok: false, message: problems.join("; ") } : { ok: true, text: rendered };
  }
}
