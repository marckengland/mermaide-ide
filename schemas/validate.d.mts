// Types for validate.mjs, for TypeScript callers (the Core's tests, and the config compiler, task 4.1).
export type SchemaName = "steering" | "hooks" | "agent" | "skill" | "command" | "pearl" | "package" | "mcp" | "permissions" | "models" | "connectors" | "spec" | "project" | "lock" | "research" | "memory";
/** Schemas for files in the Mermaide repository itself (prompts/manifest.yaml), not in `.mermaide/`. */
export type RepoSchemaName = "prompt-manifest";
/** One Ajv error: where in the data (a JSON pointer) and what's wrong. */
export interface SchemaError {
  readonly instancePath: string;
  readonly message?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}
/** An Ajv validate function: true when the data matches the schema, with `errors` set otherwise. */
export interface SchemaValidator {
  (data: unknown): boolean;
  errors?: readonly SchemaError[] | null;
}
export interface FileKind {
  readonly schema: SchemaName;
  readonly source: "json" | "yaml" | "front-matter";
  readonly frontMatterRequired: boolean;
}
export interface ValidationResult {
  readonly path: string;
  readonly schema: SchemaName | undefined;
  readonly valid: boolean;
  readonly errors: string[];
}
export function schemaValidator(name: SchemaName | RepoSchemaName): SchemaValidator;
/** Which schema applies to a forward-slash path relative to a .mermaide/ folder. */
export function fileKind(relativePath: string): FileKind | undefined;
export function splitFrontMatter(text: string): { frontMatter: string | undefined; body: string };
export function parseConfig(text: string, kind: FileKind): unknown;
export function validateData(name: SchemaName | RepoSchemaName, data: unknown): string[];
export function validateFile(text: string, relativePath: string): ValidationResult;
