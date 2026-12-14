// The shapes of `.mermaide/project.json` (schemas/v1/project.schema.json) and of a detection
// (design: "Project commands (`.mermaide/project.json`)", R3.5).

/** The project.json fields that hold one shell command or template. */
export const PROJECT_STRING_FIELDS = ["build", "test", "testFilter", "typecheck", "lint", "format"] as const;
export type ProjectStringField = (typeof PROJECT_STRING_FIELDS)[number];

/** Property-based testing libraries (R3.6; design: "Property-based tests"). */
export const PROPERTY_FRAMEWORKS = ["fast-check", "hypothesis", "proptest", "jqwik"] as const;
export type PropertyFramework = (typeof PROPERTY_FRAMEWORKS)[number];

export interface DevCommand {
  readonly command: string;
  readonly port?: number;
  readonly ready?: string;
}

/** `.mermaide/project.json`, version 1. */
export interface ProjectFile {
  readonly version?: 1;
  readonly build?: string;
  readonly test?: string;
  readonly testFilter?: string;
  readonly typecheck?: string;
  readonly lint?: string;
  readonly format?: string;
  readonly dev?: DevCommand;
  readonly ports?: Readonly<Record<string, number>>;
  readonly propertyTests?: PropertyFramework;
}

/** Every field a person can set in project.json, in the order the file is written. */
export const PROJECT_FIELDS = ["build", "test", "testFilter", "typecheck", "lint", "format", "dev", "ports", "propertyTests"] as const satisfies readonly Exclude<keyof ProjectFile, "version">[];
export type ProjectField = (typeof PROJECT_FIELDS)[number];

export type Ecosystem = "node" | "rust" | "python" | "go" | "gradle" | "make";

/** Where a detected value came from: a workspace-relative file (with `/`) and the key or target in it. */
export interface Evidence {
  readonly file: string;
  readonly key: string;
  /** 1-based, for line-oriented files (Makefile targets, go.mod, Gradle scripts). */
  readonly line?: number;
}
export type EvidenceList = readonly [Evidence, ...Evidence[]];

interface CandidateBase {
  readonly ecosystem: Ecosystem;
  readonly evidence: EvidenceList;
}
/**
 * A value a detector found for one field. `testRelated` (the tests for `{files}`) isn't a
 * project.json field; the starter quality gates use it.
 */
export type Candidate =
  | (CandidateBase & { readonly field: ProjectStringField; readonly value: string })
  | (CandidateBase & { readonly field: "dev"; readonly value: DevCommand })
  | (CandidateBase & { readonly field: "propertyTests"; readonly value: PropertyFramework })
  | (CandidateBase & { readonly field: "testRelated"; readonly value: string });

export type WorkspaceKind = "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "uv" | "go" | "gradle";
/** A monorepo root: the tool that runs its members, and the members (workspace-relative folders). */
export interface WorkspaceRoot {
  readonly kind: WorkspaceKind;
  readonly members: readonly string[];
  readonly evidence: Evidence;
}

/** A manifest that couldn't be read: the detector skips it. */
export interface DetectionProblem {
  readonly file: string;
  readonly message: string;
}

export interface ProjectDetection {
  /** The manifests found, in detector order. */
  readonly manifests: readonly { readonly ecosystem: Ecosystem; readonly file: string }[];
  readonly workspaces: readonly WorkspaceRoot[];
  /** Every value found, in precedence order (Node, Rust, Python, Go, Gradle, then Make). */
  readonly candidates: readonly Candidate[];
  /** project.json as detected: the first candidate for each field. */
  readonly proposal: ProjectFile;
  readonly problems: readonly DetectionProblem[];
}
