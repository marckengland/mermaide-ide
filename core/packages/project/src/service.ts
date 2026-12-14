// `.mermaide/project.json` behind the Core's project routes (task 5.4, R3.5): what's there, a
// fresh detection to propose, and saving what the user confirmed or edited.
//
// Trust (R26): the workspace's project.json is data from whoever wrote the repo, and its commands
// are what the verifier (5.5) will run. So a file is `confirmed` only while its SHA-256 is the one
// the user confirmed through `save`, and that record lives outside the workspace (the Core passes
// `<dataDir>/project/<workspace hash>.json`), where a cloned repo can't put one. A file nobody
// confirmed, or one edited since, gives no `commands`; the IDE shows it for review instead.
//
// Saving never overwrites a file the user hasn't seen: `baseSha256` must be the file on disk now
// (null for none). The text is written as given (after a schema check), so the user's formatting
// stays, and only when it differs. A `.mermaide` folder or file that's a symlink out of the
// workspace is refused.
//
// Security: nothing here runs a command. The confirmed commands still go through the permission
// policy (shell rules, the sandbox, asks) when the verifier runs them; confirming a file here
// doesn't allow them.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { newerVersionMessage, prepareConfigWrite, schemaIssues, versionStatus, writeAtomic } from "@mermaide/config";
import { isInside } from "@mermaide/policy";
import { ProjectFileData, type ProjectState, type SaveProjectRequest, type SaveProjectResult } from "@mermaide/protocol";
import { detectProject } from "./detect.ts";

export const PROJECT_FILE = ".mermaide/project.json";
const MAX_BYTES = 64 * 1024;

/** A request the service refuses: a bad text (400), or a file that isn't the reviewed one (409). */
export class ProjectError extends Error {
  readonly kind: "invalid_input" | "conflict";
  constructor(kind: "invalid_input" | "conflict", message: string) {
    super(message);
    this.name = "ProjectError";
    this.kind = kind;
  }
}

export interface ProjectServiceOptions {
  readonly workspace: string;
  /** Where confirmations are kept, outside the workspace. Without it, only this run remembers them. */
  readonly trustFile?: string;
  readonly now?: () => Date;
}

type Confirmation = { readonly sha256: string; readonly at: string };
type Current = { readonly text: string; readonly sha256: string };
/** What the verifier gets: a confirmed file's commands, or why there are none. */
export type ConfirmedCommands = { readonly kind: "confirmed"; readonly commands: ProjectFileData } | { readonly kind: "none"; readonly status: ProjectState["status"]; readonly reason: string };

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const SHA = /^[0-9a-f]{64}$/;

/** A project.json text's data and problems (parse, schema, a newer version). */
function check(file: string, text: string): { readonly data: ProjectFileData | null; readonly problems: string[]; readonly newer: boolean } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { data: null, problems: [`${file} isn't valid JSON: ${error instanceof Error ? error.message : String(error)}`], newer: false };
  }
  // A newer Mermaide's file is read as far as this build's schema understands it (R52.1).
  const version = versionStatus("project", raw);
  const newer = version.status === "newer";
  const data = newer && isRecord(raw) ? { ...raw, version: 1 } : raw;
  const issues = schemaIssues("project", data).map((issue) => `${file}${issue.path ? ` ${issue.path}` : ""}: ${issue.message}`);
  const parsed = issues.length === 0 ? ProjectFileData.safeParse(data) : undefined;
  const problems = [...issues, ...(parsed && !parsed.success ? [`${file}: ${parsed.error.message}`] : []), ...(newer ? [`${file} ${newerVersionMessage("project", version.version)}`] : [])];
  return { data: parsed?.success ? parsed.data : null, problems, newer };
}

export class ProjectService {
  readonly #options: ProjectServiceOptions;
  #memory: Confirmation | null = null;

  constructor(options: ProjectServiceOptions) {
    this.#options = options;
  }

  /** The file's absolute path. */
  get file(): string {
    return path.join(this.#options.workspace, ...PROJECT_FILE.split("/"));
  }

  /** project.json now, its standing, the commands the verifier may run, and a fresh detection. */
  state(): ProjectState {
    const file = this.file;
    const current = this.#current();
    const confirmed = this.#confirmation();
    const detection = detectProject(this.#options.workspace);
    const detected: ProjectState["detected"] = {
      proposal: { ...detection.proposal, ...(detection.proposal.ports ? { ports: { ...detection.proposal.ports } } : {}) },
      text: `${JSON.stringify(detection.proposal, null, 2)}\n`,
      candidates: detection.candidates.map((candidate) => ({ ...candidate, evidence: candidate.evidence.map((evidence) => ({ ...evidence })) })),
      manifests: detection.manifests.map((manifest) => ({ ...manifest })),
      workspaces: detection.workspaces.map((root) => ({ ...root, members: [...root.members], evidence: { ...root.evidence } })),
      problems: detection.problems.map((problem) => ({ ...problem })),
    };
    if (current.kind === "missing") return { path: file, status: "missing", current: null, problems: [], confirmed, commands: null, detected };
    if (current.kind === "unreadable") return { path: file, status: "invalid", current: null, problems: [current.reason], confirmed, commands: null, detected };
    const checked = check(PROJECT_FILE, current.text);
    const status = checked.data === null ? "invalid" : confirmed?.sha256 === current.sha256 ? "confirmed" : confirmed ? "changed" : "unconfirmed";
    return { path: file, status, current: { text: current.text, sha256: current.sha256 }, problems: checked.problems, confirmed, commands: status === "confirmed" ? checked.data : null, detected };
  }

  /** For the verifier (5.5): the commands of a confirmed project.json, else why there are none. */
  commands(): ConfirmedCommands {
    const state = this.state();
    if (state.status === "confirmed" && state.commands) return { kind: "confirmed", commands: state.commands };
    const reason = {
      missing: `There's no ${PROJECT_FILE} yet. Review the detected commands and confirm them.`,
      unconfirmed: `${PROJECT_FILE} hasn't been confirmed. Review its commands before they run.`,
      changed: `${PROJECT_FILE} changed since it was confirmed. Review it again before its commands run.`,
      invalid: `${PROJECT_FILE} can't be used: ${state.problems.join("; ")}`,
      confirmed: `${PROJECT_FILE} has no commands.`,
    }[state.status];
    return { kind: "none", status: state.status, reason };
  }

  /** Confirm `text` as project.json: checked, written if it differs, and its hash recorded. */
  save(request: SaveProjectRequest): SaveProjectResult {
    const file = this.file;
    if (Buffer.byteLength(request.text) > MAX_BYTES) throw new ProjectError("invalid_input", `${PROJECT_FILE} is limited to 64 KiB.`);
    const checked = check(PROJECT_FILE, request.text);
    if (checked.data === null || checked.problems.length > 0) throw new ProjectError("invalid_input", checked.problems.join("; "));
    if (checked.data.version !== 1) throw new ProjectError("invalid_input", `${PROJECT_FILE} needs "version": 1.`);
    // `checked` already refused a newer version's text (`newer` adds a problem).
    if (!isInside(this.#options.workspace, file)) throw new ProjectError("conflict", `${PROJECT_FILE} leads out of the workspace (a symlink), so it isn't written.`);
    const current = this.#current();
    if (current.kind === "unreadable") throw new ProjectError("conflict", current.reason);
    const onDisk = current.kind === "present" ? current.sha256 : null;
    if (onDisk !== request.baseSha256) {
      throw new ProjectError("conflict", onDisk === null ? `${PROJECT_FILE} was removed since you reviewed it. Review it again.` : `${PROJECT_FILE} changed since you reviewed it, so it wasn't overwritten. Review it again.`);
    }
    const text = request.text.endsWith("\n") ? request.text : `${request.text}\n`;
    let written = false;
    if (current.kind !== "present" || current.text !== text) {
      const writable = prepareConfigWrite({ file, schema: "project" });
      if (!writable.ok) throw new ProjectError("conflict", writable.message);
      writeAtomic(file, text);
      written = true;
    }
    this.#confirm({ sha256: sha256(text), at: (this.#options.now?.() ?? new Date()).toISOString() });
    return { written, state: this.state() };
  }

  #current(): { readonly kind: "missing" } | { readonly kind: "unreadable"; readonly reason: string } | ({ readonly kind: "present" } & Current) {
    const file = this.file;
    try {
      if (!existsSync(file) && !lstatExists(file)) return { kind: "missing" };
      if (lstatSync(file).isSymbolicLink() || !isInside(this.#options.workspace, file)) return { kind: "unreadable", reason: `${PROJECT_FILE} is a symlink or leads out of the workspace, so it isn't read.` };
      const stat = statSync(file);
      if (!stat.isFile()) return { kind: "unreadable", reason: `${PROJECT_FILE} isn't a file.` };
      if (stat.size > MAX_BYTES) return { kind: "unreadable", reason: `${PROJECT_FILE} is over 64 KiB, so it isn't read.` };
      const text = readFileSync(file, "utf8");
      return { kind: "present", text, sha256: sha256(text) };
    } catch (error) {
      return { kind: "unreadable", reason: `${PROJECT_FILE} couldn't be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  #confirmation(): Confirmation | null {
    const trustFile = this.#options.trustFile;
    if (!trustFile) return this.#memory;
    try {
      const data: unknown = JSON.parse(readFileSync(trustFile, "utf8"));
      if (isRecord(data) && typeof data.sha256 === "string" && SHA.test(data.sha256) && typeof data.at === "string" && !Number.isNaN(Date.parse(data.at))) return { sha256: data.sha256, at: new Date(data.at).toISOString() };
    } catch {
      // No confirmation yet, or an unreadable one: nothing is confirmed.
    }
    return null;
  }

  #confirm(confirmation: Confirmation): void {
    this.#memory = confirmation;
    const trustFile = this.#options.trustFile;
    if (trustFile) writeAtomic(trustFile, `${JSON.stringify({ version: 1, ...confirmation })}\n`);
  }
}

/** Whether something (a dangling symlink included) is at `file`. */
function lstatExists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}
