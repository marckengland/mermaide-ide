// Secret references (R10.9; design: "Secrets"). The model, a hook command, an MCP server's
// config, or a provider's settings name a secret as `$env:NAME` instead of writing its value.
// The Core looks the value up (the keychain's `env:NAME`, then its own environment) only when it
// is about to start the process that needs it, and hands it to that process alone:
//
// - a shell command line keeps its words; each `$env:NAME` becomes the target shell's reference
//   to the variable NAME, which the shell expands from the child's environment, so the value
//   isn't in the command line either (`ps`). The caller names the shell (`ShellKind`): a POSIX
//   shell (sh, bash, zsh) gets `${NAME}`; PowerShell gets `$env:NAME` as written, which is its
//   own syntax. NAME is always `[A-Za-z_][A-Za-z0-9_]*`, so what's written into the line is a
//   plain variable reference in either shell, whatever the quoting around it, and the value is
//   expanded at run time without being parsed as code (no eval). cmd.exe isn't supported: no
//   caller runs command lines under it;
// - arguments of a process started without a shell, and environment entries (an MCP server's
//   `env`), get the value in place.
//
// Nothing here writes a value anywhere: callers store and log the spec with its references,
// never the prepared result. Each substituted value is given to the redactor (`KnownSecrets`),
// so a process that prints it back has it replaced with `[redacted:$env:NAME]` before the
// output reaches history or a model. Inside single quotes neither shell expands the variable;
// that's the shell's rule, and the reference then stays literal. Unquoted, a POSIX shell splits
// and globs the value, and Windows PowerShell 5.1 passes a value with `"` to a native program
// unescaped: both change the child's arguments, not the command, and the fix is the user's
// quoting (`"$env:NAME"`), as for any variable.
import type { KnownSecrets } from "./redact.ts";

/** `$env:NAME`, where NAME is an environment variable name. */
export const SECRET_REFERENCE = /\$env:([A-Za-z_][A-Za-z0-9_]{0,127})/g;

/** The names referenced in a text, first appearance first. */
export function secretReferenceNames(text: string): string[] {
  return [...new Set([...text.matchAll(SECRET_REFERENCE)].flatMap((match) => (match[1] === undefined ? [] : [match[1]])))];
}

export type SecretLookupResult = { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly message: string };

/** One place to look a name up. `undefined` means "not here", and the next place is asked. */
export type SecretLookup = (name: string) => Promise<SecretLookupResult>;

/** The Core's own environment. An empty value counts as unset. */
export const environmentLookup =
  (env: Readonly<Record<string, string | undefined>> = process.env): SecretLookup =>
  (name) => {
    const value = env[name];
    return Promise.resolve({ ok: true, value: value === undefined || value === "" ? undefined : value });
  };

/** The keychain entry a reference reads: `env:NAME`. */
export const keychainSecretName = (name: string): string => `env:${name}`;

/** The OS keychain (`@mermaide/keychain`'s `Keychain`, or anything with its `get`). A locked keychain fails the lookup. */
export const keychainLookup =
  (keychain: { get(name: string): Promise<{ readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly error: { readonly message: string } }> }): SecretLookup =>
  async (name) => {
    const found = await keychain.get(keychainSecretName(name));
    return found.ok ? { ok: true, value: found.value } : { ok: false, message: `the keychain can't be read (${found.error.message})` };
  };

/** The syntax of the shell a command line runs under: how a variable is referenced in it. */
export type ShellKind = "posix" | "powershell";

/**
 * The kind of a shell, from its path or name (`/bin/zsh`, `powershell.exe`, `C:\…\pwsh.exe`):
 * PowerShell (Windows PowerShell or pwsh) or, for any other shell, POSIX.
 */
export function shellKindOf(shell: string): ShellKind {
  const base = (shell.split(/[\\/]/).pop() ?? shell).toLowerCase().replace(/\.exe$/, "");
  return base === "powershell" || base === "pwsh" ? "powershell" : "posix";
}

/** Each shell's reference to the variable `name` (a valid name: `[A-Za-z_][A-Za-z0-9_]*`). */
const VARIABLE: Readonly<Record<ShellKind, (name: string) => string>> = {
  posix: (name) => `\${${name}}`,
  powershell: (name) => `$env:${name}`,
};

/** Environment entries set for the process (an MCP server's or hook's `env`). */
type SpecEnv = Readonly<Record<string, string>>;

/** A shell command line, and the kind of shell it runs under. */
export interface ShellCommandSpec {
  readonly command: string;
  readonly shell: ShellKind;
  readonly args?: undefined;
  readonly env?: SpecEnv;
}

/** A process started without a shell, or only environment entries (an MCP server's headers). */
export interface ProcessSpec {
  readonly command?: undefined;
  /** Arguments of a process started without a shell. */
  readonly args?: readonly string[];
  readonly env?: SpecEnv;
}

/** What a process is started with, as stored: references, not values. */
export type SpawnSpec = ShellCommandSpec | ProcessSpec;

/** What to pass to `spawn`: holds secret values, so it's used at once and never stored, logged, or sent. */
export interface PreparedSpawn {
  readonly command?: string;
  readonly args?: readonly string[];
  /** The base environment, the spec's entries, and a variable for each reference in the command line. */
  readonly env: Readonly<Record<string, string>>;
  /** The references that were resolved. */
  readonly names: readonly string[];
}

export type SecretError = { readonly kind: "missing"; readonly name: string; readonly message: string } | { readonly kind: "unavailable"; readonly name: string; readonly message: string };

export type PrepareResult = { readonly ok: true; readonly value: PreparedSpawn } | { readonly ok: false; readonly error: SecretError };

export class SecretReferences {
  readonly #lookups: readonly SecretLookup[];
  readonly #known: KnownSecrets | undefined;

  /**
   * @param options.lookups Where to look, in order (the keychain, then the environment).
   * @param options.known Told every substituted value, so output that echoes one is redacted.
   */
  constructor(options: { readonly lookups: readonly SecretLookup[]; readonly known?: KnownSecrets }) {
    this.#lookups = options.lookups;
    this.#known = options.known;
  }

  /**
   * Resolve a spec's references for a process about to start. Call it right before `spawn`,
   * every time: values aren't cached between processes. Fails, naming the reference, when one
   * isn't found anywhere or a store can't be read; nothing starts then.
   */
  async prepare(spec: SpawnSpec, baseEnv: Readonly<Record<string, string | undefined>> = process.env): Promise<PrepareResult> {
    const names = [...new Set([...(spec.command === undefined ? [] : secretReferenceNames(spec.command)), ...(spec.args ?? []).flatMap(secretReferenceNames), ...Object.values(spec.env ?? {}).flatMap(secretReferenceNames)])];
    const values = new Map<string, string>();
    for (const name of names) {
      const found = await this.#resolve(name);
      if (!found.ok) return found;
      values.set(name, found.value);
    }
    for (const [name, value] of values) this.#known?.remember(name, value);
    const substitute = (text: string): string => text.replace(SECRET_REFERENCE, (whole, name: string) => values.get(name) ?? whole);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(baseEnv)) if (value !== undefined) env[key] = value;
    for (const [key, value] of Object.entries(spec.env ?? {})) env[key] = substitute(value);
    let command: string | undefined;
    if (spec.command !== undefined) {
      const referenced = secretReferenceNames(spec.command);
      for (const name of referenced) env[name] = values.get(name) ?? "";
      const variable = VARIABLE[spec.shell];
      command = spec.command.replace(SECRET_REFERENCE, (_whole, name: string) => variable(name));
    }
    return {
      ok: true,
      value: { ...(command === undefined ? {} : { command }), ...(spec.args === undefined ? {} : { args: spec.args.map(substitute) }), env, names },
    };
  }

  async #resolve(name: string): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: SecretError }> {
    for (const lookup of this.#lookups) {
      const found = await lookup(name);
      if (!found.ok) return { ok: false, error: { kind: "unavailable", name, message: `$env:${name} can't be resolved: ${found.message}.` } };
      if (found.value !== undefined) return { ok: true, value: found.value };
    }
    return { ok: false, error: { kind: "missing", name, message: `$env:${name} isn't set: there's no keychain entry ${keychainSecretName(name)} and no ${name} in the Core's environment.` } };
  }
}
