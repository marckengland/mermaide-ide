// Shell command analysis (R10.7, design: "Chained commands"). tree-sitter-bash splits a command
// line into the simple commands the shell would run: those joined by `&&`, `||`, `;`, `|`, `&`,
// or newlines, and those inside subshells, braces, `if`/`for`/`while` bodies, functions, command
// and process substitutions, the scripts of `bash -c`, `eval`, and shells (or `source /dev/stdin`)
// fed by a heredoc or here-string, and the values of aliases. Each is unwrapped (unwrap.ts) to the command that actually runs. Substitutions,
// `eval`, `bash -c`, shells reading stdin, a command word the shell computes, and a command that
// doesn't parse are reported as asks: a rule can't vouch for what they'll run.
//
// The grammar is WASM (web-tree-sitter plus tree-sitter-bash.wasm), so the Core bundle ships the
// same two files for every target. `initShellParser()` loads them once; analysis is synchronous.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node } from "web-tree-sitter";
import { commandSegments, crudeWords } from "./deny-match.ts";
import { MAX_WRAPPER_DEPTH, unwrap, type Unwrapped } from "./unwrap.ts";

export const TREE_SITTER_WASM = "web-tree-sitter.wasm";
export const BASH_WASM = "tree-sitter-bash.wasm";

let parser: Parser | undefined;
let loading: Promise<void> | undefined;

/**
 * Where the two WASM files are: `MERMAIDE_TREE_SITTER_DIR`, then next to this module (the Core
 * bundle ships them beside mermaide.mjs), then the installed packages (development and tests).
 */
export function locateWasm(file: typeof TREE_SITTER_WASM | typeof BASH_WASM, env: NodeJS.ProcessEnv = process.env): string {
  const candidates: string[] = [];
  if (env.MERMAIDE_TREE_SITTER_DIR) candidates.push(path.join(env.MERMAIDE_TREE_SITTER_DIR, file));
  candidates.push(fileURLToPath(new URL(`./${file}`, import.meta.url)));
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  const require = createRequire(import.meta.url);
  try {
    return require.resolve(file === TREE_SITTER_WASM ? "web-tree-sitter/web-tree-sitter.wasm" : "tree-sitter-bash/tree-sitter-bash.wasm");
  } catch {
    throw new Error(`The shell grammar file ${file} is missing (looked in ${candidates.join(", ")} and node_modules). Reinstall Mermaide.`);
  }
}

/** Load the bash grammar. Safe to call more than once. */
export function initShellParser(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  loading ??= (async () => {
    await Parser.init({ wasmBinary: readFileSync(locateWasm(TREE_SITTER_WASM, env)) });
    const bash = await Language.load(readFileSync(locateWasm(BASH_WASM, env)));
    const created = new Parser();
    created.setLanguage(bash);
    parser = created;
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export const shellParserReady = (): boolean => parser !== undefined;

export type AskReason = "substitution" | "eval" | "shell_c" | "shell_stdin" | "parse_error" | "dynamic_command" | "too_deep" | "arithmetic";

/** One simple command the shell would run. */
export interface ShellCommand {
  /** Its words with quotes and escapes removed. Leading `NAME=value` assignments are left out. */
  readonly argv: readonly string[];
  /** Whether each word depends on an expansion the shell does at run time (`$HOME`, `$(…)`). */
  readonly dynamic: readonly boolean[];
  /** The command once wrappers (`sudo`, `timeout`, `env`, …) are peeled off, command word folded to its basename. */
  readonly effective: readonly string[];
  readonly unwrapped: Unwrapped["kind"];
  /** The wrappers peeled off, in order (`timeout`, `sudo`, `bash` for `bash -c`). */
  readonly wrappers: readonly string[];
  /** Where it came from: the command line itself, a substitution, a script (`bash -c`, `eval`, a fed shell), or the fallback split of a command that didn't parse. */
  readonly origin: "command" | "substitution" | "script" | "fallback";
  readonly text: string;
}

export interface Redirect {
  readonly op: string;
  /** The file, with quotes removed. */
  readonly target: string;
  readonly dynamic: boolean;
  /** `<` reads the file; everything else writes it. */
  readonly reads: boolean;
}

export interface ShellAsk {
  readonly reason: AskReason;
  readonly detail: string;
}

export interface ShellAnalysis {
  readonly commands: readonly ShellCommand[];
  readonly redirects: readonly Redirect[];
  readonly asks: readonly ShellAsk[];
  /** Whether the command line parsed cleanly. */
  readonly parsed: boolean;
}

interface Collector {
  commands: ShellCommand[];
  redirects: Redirect[];
  asks: ShellAsk[];
  parsed: boolean;
  /** Heredoc and here-string bodies, and whether some shell reads a script from stdin. */
  bodies: string[];
  fedBodies: Set<string>;
  stdinShell: boolean;
  /** Shell variables the line has assigned so far (`i=0`, `local i=0`, `for i in …`), shared with probes. */
  assigned: Set<string>;
}

const newCollector = (assigned: Set<string> = new Set()): Collector => ({ commands: [], redirects: [], asks: [], parsed: true, bodies: [], fedBodies: new Set(), stdinShell: false, assigned });

/** The variable a `NAME=value`, `NAME+=value` or `NAME[i]=value` assigns. */
const assignedName = (node: Node): string | undefined => /^[A-Za-z_]\w*/.exec(node.text)?.[0];

interface Word {
  readonly text: string;
  readonly dynamic: boolean;
}

const WORDISH = new Set(["word", "number", "raw_string", "string", "concatenation", "ansi_c_string", "translated_string", "simple_expansion", "expansion", "command_substitution", "process_substitution", "arithmetic_expansion", "brace_expression"]);
const REDIRECTS = new Set(["file_redirect", "heredoc_redirect", "herestring_redirect"]);
const SUBSTITUTIONS = new Set(["command_substitution", "process_substitution"]);
/** Bash's reserved words (`time` aside: it's also a wrapper unwrap.ts peels off). */
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "case", "esac", "for", "select", "while", "until", "do", "done", "in", "function", "{", "}", "!", "[[", "]]", "coproc"]);

const clip = (text: string): string => (text.length > 200 ? `${text.slice(0, 199)}…` : text);
const children = (node: Node): Node[] => node.children.filter((child): child is Node => child !== null);
const namedChildren = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);

/** A word's value as the shell passes it on: quotes and escapes removed. */
function wordValue(node: Node): Word {
  switch (node.type) {
    case "word":
      return { text: node.text.replace(/\\(.)/gs, "$1"), dynamic: false };
    case "number":
      return { text: node.text, dynamic: false };
    case "raw_string":
      return { text: node.text.slice(1, -1), dynamic: false };
    case "string": {
      let text = "";
      let dynamic = false;
      for (const child of children(node)) {
        if (child.type === '"') continue;
        if (child.type === "string_content") text += child.text.replace(/\\([$`"\\\n])/g, "$1");
        else {
          text += child.text;
          dynamic = true;
        }
      }
      return { text, dynamic };
    }
    case "concatenation": {
      const parts = namedChildren(node).map(wordValue);
      return { text: parts.map((part) => part.text).join(""), dynamic: parts.some((part) => part.dynamic) };
    }
    case "simple_expansion":
    case "expansion":
    case "command_substitution":
    case "process_substitution":
    case "arithmetic_expansion":
    case "ansi_c_string":
    case "translated_string":
      return { text: node.text, dynamic: true };
    default:
      return { text: node.text, dynamic: /[$`]/.test(node.text) };
  }
}

/** Analyze a command line. Call `initShellParser()` first. */
export function analyzeShell(command: string): ShellAnalysis {
  const collector = newCollector();
  analyzeInto(command, collector, { depth: 0, origin: "command" });
  // `cat <<EOF | sh`: a shell reading stdin may be running any heredoc in the line.
  if (collector.stdinShell) {
    for (const body of collector.bodies) {
      if (collector.fedBodies.has(body)) continue;
      collector.fedBodies.add(body);
      analyzeInto(body, collector, { depth: 1, origin: "script" });
    }
  }
  const { commands, redirects, asks, parsed } = collector;
  return { commands, redirects, asks, parsed };
}

interface Context {
  readonly depth: number;
  readonly origin: ShellCommand["origin"];
  /** Scripts fed to the command on stdin by a heredoc or here-string. */
  readonly stdin?: readonly string[];
  /** Words after a redirect's target (`printf>out probe`): they're the command's arguments. */
  readonly extra?: readonly Word[];
}

function analyzeInto(source: string, out: Collector, context: Context): void {
  if (!parser) throw new Error("The shell parser isn't loaded: call initShellParser() first");
  if (context.depth > MAX_WRAPPER_DEPTH) {
    out.asks.push({ reason: "too_deep", detail: clip(source) });
    fallback(source, out);
    return;
  }
  const tree = parser.parse(source);
  if (!tree) {
    out.parsed = false;
    out.asks.push({ reason: "parse_error", detail: clip(source) });
    fallback(source, out);
    return;
  }
  const start = out.commands.length;
  try {
    if (tree.rootNode.hasError) {
      out.parsed = false;
      out.asks.push({ reason: "parse_error", detail: clip(source) });
      // What did parse is still checked, and so is a crude split, so deny rules hold either way.
      fallback(source, out);
    }
    visit(tree.rootNode, out, context);
    visitReevaluation(tree.rootNode, out, context, start);
  } finally {
    tree.delete();
  }
}

/** The crude split (deny-match.ts) of a command that doesn't parse, for deny rules and hard floors only. */
function fallback(source: string, out: Collector): void {
  for (const segment of commandSegments(source)) {
    const argv = crudeWords(segment);
    if (argv.length === 0) continue;
    const unwrapped = unwrap(argv);
    out.commands.push({ argv, dynamic: argv.map(() => true), effective: unwrapped.kind === "command" || unwrapped.kind === "stdin_shell" ? unwrapped.argv : argv, unwrapped: unwrapped.kind, wrappers: unwrapped.wrappers, origin: "fallback", text: segment });
  }
}

function visit(node: Node, out: Collector, context: Context): void {
  switch (node.type) {
    case "comment":
    case "heredoc_body":
    case "heredoc_start":
    case "heredoc_end":
      return;
    case "command":
      visitCommand(node, out, context);
      return;
    case "redirected_statement": {
      const stdin: string[] = [];
      const extra: Word[] = [];
      for (const child of namedChildren(node)) {
        if (REDIRECTS.has(child.type)) extra.push(...visitRedirect(child, out, context, stdin));
      }
      const body = namedChildren(node).filter((child) => !REDIRECTS.has(child.type));
      for (const child of body) visit(child, out, { ...context, stdin, extra });
      // No command to give the words to (`>out probe` alone): they're a command of their own.
      if (body.length === 0 && extra.length > 0) addCommand({ argv: extra.map((word) => word.text), dynamic: extra.map((word) => word.dynamic), text: node.text }, out, context);
      return;
    }
    case "file_redirect":
    case "heredoc_redirect":
    case "herestring_redirect": {
      const extra = visitRedirect(node, out, context, []);
      if (extra.length > 0) addCommand({ argv: extra.map((word) => word.text), dynamic: extra.map((word) => word.dynamic), text: node.text }, out, context);
      return;
    }
    case "command_substitution":
    case "process_substitution":
      out.asks.push({ reason: "substitution", detail: clip(node.text) });
      for (const child of namedChildren(node)) visit(child, out, { depth: context.depth, origin: "substitution" });
      return;
    case "declaration_command":
    case "unset_command": {
      // `export A=$(…)`: the keyword and its words make a command; substitutions in them run.
      const argv = [children(node)[0]?.text ?? node.type];
      const dynamic = [false];
      for (const child of namedChildren(node)) {
        if (child.type === "variable_assignment") {
          const name = assignedName(child);
          if (name) out.assigned.add(name);
        }
        scanSubstitutions(child, out, context);
        const value = wordValue(child);
        argv.push(value.text);
        dynamic.push(value.dynamic);
      }
      addCommand({ argv, dynamic, text: node.text }, out, context);
      return;
    }
    case "variable_assignment": {
      scanSubstitutions(node, out, context);
      const name = assignedName(node);
      if (name) out.assigned.add(name);
      return;
    }
    case "arithmetic_expansion":
      visitArithmetic(node, out, context);
      return;
    case "compound_statement":
      for (const child of namedChildren(node)) visit(child, out, { depth: context.depth, origin: context.origin });
      if (children(node)[0]?.type === "((") visitDoubleParen(node, out, context);
      return;
    default:
      if (node.type === "ERROR" || node.isMissing) out.parsed = false;
      if (node.type === "for_statement") {
        const variable = node.childForFieldName("variable")?.text;
        if (variable) out.assigned.add(variable);
      }
      if (WORDISH.has(node.type)) {
        scanSubstitutions(node, out, context);
        return;
      }
      for (const child of namedChildren(node)) visit(child, out, { depth: context.depth, origin: context.origin });
  }
}

/**
 * `$(( … ))`: arithmetic, unless a shell reads it as a command substitution of a subshell
 * (`$((cmd))`). Its substitutions run either way; its text is also split as a command line, but
 * only for deny rules and hard floors (origin "fallback"), so plain arithmetic never asks.
 */
function visitArithmetic(node: Node, out: Collector, context: Context): void {
  for (const child of namedChildren(node)) scanSubstitutions(child, out, context);
  // `$[ … ]` is the old spelling: strip it too, or its text re-parses as itself down to the depth limit.
  const inner = node.text.startsWith("$[") ? node.text.slice(2).replace(/\]$/, "") : node.text.replace(/^\$\(\(/, "").replace(/\)\)$/, "");
  visitQuotedArithmetic(inner, out, context);
  if (!/[A-Za-z_]/.test(inner) || context.depth >= MAX_WRAPPER_DEPTH) return;
  const probe = newCollector(out.assigned);
  analyzeInto(inner, probe, { depth: context.depth + 1, origin: "fallback" });
  for (const command of probe.commands) out.commands.push({ ...command, origin: "fallback" });
}

/**
 * Quoted text in arithmetic (`$(( 'a[$(cmd)]' ))`, `$[ a[\$(cmd)] ]`, `(( 'a[$(cmd)]' ))`). The
 * shell expands arithmetic as if it were double-quoted, so single quotes are plain characters and
 * the `$(…)` inside them runs; an escaped `\$(` is left for bash to evaluate as a subscript, which
 * runs it too. tree-sitter reads either as literal text, so the text, with the backslashes before
 * `$` and backticks dropped, is analyzed as an unquoted heredoc body: its substitutions are found
 * the same way. It asks whatever is found there.
 */
function visitQuotedArithmetic(inner: string, out: Collector, context: Context): void {
  if (!/['\\]/.test(inner) || !SUBSTITUTION_TEXT.test(inner)) return;
  out.asks.push({ reason: "substitution", detail: clip(inner) });
  probeExpanded(inner, out, context);
}

/** Text with a substitution or expansion in it, were a shell to expand it. */
const SUBSTITUTION_TEXT = /\$[({]|`/;

/**
 * Analyze text a shell expands later (arithmetic, a subscript) for the commands its substitutions
 * run: with the backslashes before `$` and backticks dropped, as an unquoted heredoc body.
 */
function probeExpanded(text: string, out: Collector, context: Context): void {
  if (context.depth >= MAX_WRAPPER_DEPTH) return;
  const body = text.replace(/\\(?=[$`])/g, "");
  let delimiter = "MERMAIDE_ARITHMETIC";
  while (body.includes(delimiter)) delimiter += "_";
  const probe = newCollector(out.assigned);
  analyzeInto(`:<<${delimiter}\n${body}\n${delimiter}\n`, probe, { depth: context.depth + 1, origin: "command" });
  // The `:` is ours; what the substitutions run (origin "substitution" or "script") is the line's.
  out.commands.push(...probe.commands.filter((command) => command.origin !== "command"));
  out.asks.push(...probe.asks);
}

/** `[[ … ]]` operators that evaluate their operands as arithmetic (or, `-v`, a subscript). */
const ARITH_TEST_OPERATORS = new Set(["-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-v"]);
/** `${a[i]}`, `${#a[i]}`, `${!a[i]}`, `${y:i}`, `${y:0:i}`: a subscript or offset bash evaluates. */
const ARITH_EXPANSION = /\$\{[#!]?\w+(?:\[|:(?![-=?+]))/;
const DECLARES = new Set(["declare", "typeset", "local", "readonly", "export"]);
const NAME_SETTERS = new Set(["read", "unset", "mapfile", "readarray"]);
/** A name with a subscript or one computed at run time: bash evaluates the subscript. */
const SUBSCRIPTED_NAME = /[[$`]/;

/** The text a literal node passes on, when it holds a substitution a shell could expand later. */
function suspiciousLiteral(node: Node): string | undefined {
  let text: string;
  switch (node.type) {
    case "raw_string":
      text = node.text.slice(1, -1);
      break;
    case "ansi_c_string":
      text = node.text.slice(2, -1);
      break;
    case "string_content":
    case "word":
      text = node.text;
      break;
    default:
      return undefined;
  }
  return SUBSTITUTION_TEXT.test(text) ? text : undefined;
}

/** Whether any leaf under a node has one of these texts. */
const hasLeaf = (node: Node, texts: ReadonlySet<string>): boolean => (node.childCount === 0 ? texts.has(node.text) : children(node).some((child) => hasLeaf(child, texts)));

/** A construct in the tree that evaluates text as arithmetic (so subscripts, so substitutions). */
function arithmeticSink(node: Node): boolean {
  switch (node.type) {
    case "arithmetic_expansion":
    case "c_style_for_statement":
      return true;
    case "compound_statement":
      return children(node)[0]?.type === "((";
    case "test_command": {
      const opener = children(node)[0]?.type;
      if (opener === "[[") return hasLeaf(node, ARITH_TEST_OPERATORS);
      return opener === "[" && hasLeaf(node, new Set(["-v"]));
    }
    case "expansion":
      return ARITH_EXPANSION.test(node.text);
    default:
      return false;
  }
}

/** A command that evaluates a value or a name's subscript as arithmetic. */
function reevaluatingCommand(argv: readonly string[]): boolean {
  const [head = "", ...args] = argv;
  if (head === "let") return true;
  if (head === "test" || head === "[") return args.includes("-v");
  if (DECLARES.has(head)) return args.some((arg) => /^[-+][A-Za-z]*i/.test(arg) || /^[A-Za-z_]\w*\[/.test(arg));
  if (head === "printf") {
    const flag = args.findIndex((arg) => arg.startsWith("-v"));
    const name = flag < 0 ? undefined : args[flag] === "-v" ? args[flag + 1] : args[flag]?.slice(2);
    return name !== undefined && SUBSCRIPTED_NAME.test(name);
  }
  if (NAME_SETTERS.has(head)) return args.some((arg) => !arg.startsWith("-") && SUBSCRIPTED_NAME.test(arg));
  return false;
}

/**
 * bash evaluates a variable's value, or a quoted operand, as arithmetic wherever arithmetic is
 * done: `x='a[$(cmd)]'; (( x ))` runs cmd while evaluating the subscript, and so do `$(( x ))`,
 * `$[x]`, `${a[x]}`, `[[ x -eq 0 ]]`, `let`, `declare -i`, and names given to `read`, `printf -v`,
 * `unset` and `[[ -v ]]`. tree-sitter reads the value as literal text. When a line has both such a
 * literal and a construct that evaluates, it asks, and each literal is analyzed as the shell would
 * expand it, so deny rules see what its substitutions run. Heredoc bodies and comments are left out.
 */
function visitReevaluation(root: Node, out: Collector, context: Context, start: number): void {
  const literals: string[] = [];
  const sinks: string[] = [];
  const walk = (node: Node): void => {
    if (node.type === "heredoc_body" || node.type === "comment") return;
    const literal = suspiciousLiteral(node);
    if (literal !== undefined) literals.push(literal);
    if (arithmeticSink(node)) sinks.push(node.text);
    for (const child of children(node)) walk(child);
  };
  walk(root);
  if (literals.length === 0) return;
  for (const command of out.commands.slice(start)) if (reevaluatingCommand(command.effective)) sinks.push(command.text);
  const [sink] = sinks;
  if (sink === undefined) return;
  out.asks.push({ reason: "arithmetic", detail: clip(`${sink} evaluates ${literals[0] ?? ""} as arithmetic`) });
  for (const literal of literals) probeExpanded(literal, out, context);
}

/** A word arithmetic could use as an operand: a name, a number, or `$name` / `${name}`. */
const OPERAND = /^(?:[A-Za-z_]\w*|\d\w*|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})$/;
/** Operators glued into a command word that no command name has (`i++`, `a+b`, `a==b`, `a[i]*2`). `-`, `/`, `.` and `:` are left out: `ssh-keygen`, `./x`, `/bin/x`. */
const GLUED_OPERATOR = /^(?:[A-Za-z_]\w*(?:\+\+|--)|(?:\+\+|--)[A-Za-z_]\w*|\d\w*|.*[+*%=!&|^~,?<>()].*)$/;
/** An arithmetic token after the first: an operand or bare operators, but not a flag (`-o`). */
const ARITH_TOKEN = /^(?!-+[A-Za-z])[\w$+*%<>=!&|^~,?:()[\]{}/-]+$/;
const BARE_OPERATOR = /^[+\-*/%<>=!&|^~,?:]+$/;
/** Text with nothing but names, numbers, `$name`, operators, brackets and blanks: no quotes, `;`, `\`, backticks, `$(` or `.`. */
const ARITH_TEXT = /^(?:[\w\s+\-*/%<>=!&|^~,?:()[\]]|\$(?!\()|\{|\})*$/;

/**
 * `(( … ))` as a command. bash and zsh evaluate it as arithmetic, but dash (and so /bin/sh on
 * Debian) reads it as two nested subshells, `( (inner) )`, and runs the inner text as commands:
 * `((danger_cmd))` runs danger_cmd. tree-sitter parses it cleanly as arithmetic either way, so the
 * inner text is also analyzed as the command line dash would run.
 *
 * Deny rules and hard floors apply to every command dash would run. Default-ask applies too,
 * except to what only reads as arithmetic, so ordinary loops keep their verdict. dash runs
 * `((i++))` as a command named `i++`, `(( x == 3 ))` as `x` with the arguments `==` and `3`, and
 * `(( x > 3 ))` as `x` with its output sent to a file named `3`. Those commands (origin
 * "fallback": deny rules and floors only) are:
 * - a command word with an operator glued in that no command name has (`i++`, `--i`, `a+b`, `a==b`);
 * - an operand (`x`, `$x`) followed only by operands and bare operators, at least one of them an
 *   operator (`x == 3`, `i = i + 1`), with no flags (`curl -o x` still asks);
 * - an operand alone, when it's the only command, has a redirect (`x > 3`, `i<3`), and is plainly
 *   a variable: the line assigned it earlier (`i=0; (( i > 3 ))`, `local i=0`, `for i in …`).
 * A lone name with a redirect is exactly a command plus a redirect under dash, so without that
 * assignment (`(( curl > 3 ))` runs curl) it's analyzed like any other command, and so is a bare
 * word (`((curl))`, `((flag))`, `((a && b))`): each could be a real command. The redirects (`> 3`) are kept either way: dash would write a file named `3`,
 * so it's checked by the write policy like any `> 3`. If the inner text doesn't parse, dash
 * wouldn't run it; its crude split still goes to deny rules and floors.
 */
function visitDoubleParen(node: Node, out: Collector, context: Context): void {
  if (!node.text.startsWith("((") || !node.text.endsWith("))")) return;
  const inner = node.text.slice(2, -2);
  if (inner.trim() === "") return;
  visitQuotedArithmetic(inner, out, context);
  const probe = newCollector(out.assigned);
  analyzeInto(inner, probe, { depth: context.depth + 1, origin: "command" });
  if (!probe.parsed) {
    for (const command of probe.commands) out.commands.push({ ...command, origin: "fallback" });
    return;
  }
  const lexical = ARITH_TEXT.test(inner);
  const arithmetic = (command: ShellCommand): boolean => {
    if (!lexical || command.origin !== "command") return false;
    const [head = "", ...rest] = command.text.trim().split(/\s+/);
    if (GLUED_OPERATOR.test(head) && !/[/.]/.test(head)) return true;
    if (!OPERAND.test(head)) return false;
    if (rest.length > 0) return rest.every((token) => ARITH_TOKEN.test(token)) && rest.some((token) => BARE_OPERATOR.test(token));
    return probe.commands.length === 1 && probe.redirects.length > 0 && out.assigned.has(head.replace(/^\$\{?|\}$/g, ""));
  };
  const verdicts = probe.commands.map(arithmetic);
  probe.commands.forEach((command, index) => out.commands.push(verdicts[index] ? { ...command, origin: "fallback" } : command));
  out.redirects.push(...probe.redirects);
  out.bodies.push(...probe.bodies);
  for (const body of probe.fedBodies) out.fedBodies.add(body);
  out.stdinShell ||= probe.stdinShell;
  // A dynamic operand (`$x > 0`) asks as a computed command word; arithmetic keeps today's verdict.
  if (!verdicts.every(Boolean)) out.asks.push(...probe.asks);
}

/** Visit every command substitution inside a word (they run before the command does). */
function scanSubstitutions(node: Node, out: Collector, context: Context): void {
  if (SUBSTITUTIONS.has(node.type)) {
    visit(node, out, context);
    return;
  }
  if (node.type === "arithmetic_expansion") {
    visitArithmetic(node, out, context);
    return;
  }
  for (const child of namedChildren(node)) scanSubstitutions(child, out, context);
}

/** Record a redirect. Returns the words after a file redirect's target, which are the command's arguments. */
function visitRedirect(node: Node, out: Collector, context: Context, stdin: string[]): Word[] {
  switch (node.type) {
    case "file_redirect": {
      const op = children(node).find((child) => !child.isNamed)?.text ?? ">";
      const destination = namedChildren(node).filter((child) => child.type !== "file_descriptor");
      for (const target of destination) scanSubstitutions(target, out, context);
      // tree-sitter-bash misreads the here-string `3<<< text` as `3<<` (an ERROR) and `<`. What's
      // fed on any descriptor counts as fed (`source /dev/fd/3 3<<< cmd`), like the other bodies.
      const [first, text, ...after] = destination;
      if (first?.type === "ERROR" && first.text === "<<" && children(node).some((child) => !child.isNamed && child.text === "<")) {
        if (text) {
          stdin.push(wordValue(text).text);
          out.bodies.push(wordValue(text).text);
        }
        return after.map(wordValue);
      }
      // `3>&-` closes a descriptor and takes no target: every word after it is an argument.
      if (op === ">&-" || op === "<&-") return destination.map(wordValue);
      const target = destination[0];
      const extra = destination.slice(1).map(wordValue);
      if (!target) return extra;
      const value = wordValue(target);
      // `2>&1`, `>&-`: duplicating or closing a descriptor isn't a file.
      if ((op === ">&" || op === "<&" || op === "&>" || op === ">&-") && /^(\d+|-)$/.test(value.text)) return extra;
      out.redirects.push({ op, target: value.text, dynamic: value.dynamic, reads: op === "<" || op === "<&" });
      return extra;
    }
    case "heredoc_redirect": {
      const start = namedChildren(node).find((child) => child.type === "heredoc_start")?.text ?? "";
      const body = namedChildren(node).find((child) => child.type === "heredoc_body");
      // With an unquoted delimiter, substitutions in the body run.
      if (body && !/['"\\]/.test(start)) scanSubstitutions(body, out, context);
      if (body) {
        stdin.push(body.text);
        out.bodies.push(body.text);
      }
      // Words after the start (`printf<<END probe`) are the command's arguments; anything else
      // there (`cat <<EOF | sh`) is more command line.
      const extra: Word[] = [];
      for (const child of namedChildren(node)) {
        if (["heredoc_start", "heredoc_body", "heredoc_end"].includes(child.type)) continue;
        if (WORDISH.has(child.type)) {
          scanSubstitutions(child, out, context);
          extra.push(wordValue(child));
        } else visit(child, out, context);
      }
      return extra;
    }
    case "herestring_redirect": {
      for (const child of namedChildren(node)) {
        scanSubstitutions(child, out, context);
        stdin.push(wordValue(child).text);
        out.bodies.push(wordValue(child).text);
      }
      return [];
    }
    default:
      return [];
  }
}

function visitCommand(node: Node, out: Collector, context: Context): void {
  const argv: string[] = [];
  const dynamic: boolean[] = [];
  const stdin = [...(context.stdin ?? [])];
  for (const child of namedChildren(node)) {
    if (child.type === "variable_assignment") {
      scanSubstitutions(child, out, context);
      continue;
    }
    if (REDIRECTS.has(child.type)) {
      for (const word of visitRedirect(child, out, context, stdin)) {
        argv.push(word.text);
        dynamic.push(word.dynamic);
      }
      continue;
    }
    if (child.type === "subshell" || child.type === "comment") {
      visit(child, out, context);
      continue;
    }
    const word = child.type === "command_name" ? (namedChildren(child)[0] ?? child) : child;
    scanSubstitutions(word, out, context);
    const value = wordValue(word);
    argv.push(value.text);
    dynamic.push(value.dynamic);
  }
  for (const word of context.extra ?? []) {
    argv.push(word.text);
    dynamic.push(word.dynamic);
  }
  if (argv.length === 0) return;
  // A reserved word as a command name means the grammar misread a compound command (it doesn't
  // parse `! if …; fi`, for one). Bash would run what follows the keyword, so check that too.
  let keywords = 0;
  while (keywords < argv.length && !dynamic[keywords] && RESERVED.has(argv[keywords] ?? "")) keywords++;
  if (keywords > 0) {
    out.parsed = false;
    out.asks.push({ reason: "parse_error", detail: clip(node.text) });
    if (keywords < argv.length) addCommand({ argv: argv.slice(keywords), dynamic: dynamic.slice(keywords), text: node.text }, out, { depth: context.depth, origin: context.origin, stdin });
  }
  addCommand({ argv, dynamic, text: node.text }, out, { depth: context.depth, origin: context.origin, stdin });
  if (dynamic[0]) {
    out.asks.push({ reason: "dynamic_command", detail: clip(node.text) });
    // `$(echo) sh -c …`: the computed word may expand to nothing, so what follows may be the command.
    const rest = dynamic.findIndex((isDynamic) => !isDynamic);
    if (rest > 0) addCommand({ argv: argv.slice(rest), dynamic: dynamic.slice(rest), text: node.text }, out, { depth: context.depth, origin: context.origin, stdin });
  }
}

function addCommand(input: { readonly argv: readonly string[]; readonly dynamic: readonly boolean[]; readonly text: string }, out: Collector, context: Context): void {
  const unwrapped = unwrap(input.argv);
  const effective = unwrapped.kind === "command" || unwrapped.kind === "stdin_shell" ? unwrapped.argv : input.argv;
  out.commands.push({ argv: input.argv, dynamic: input.dynamic, effective, unwrapped: unwrapped.kind, wrappers: unwrapped.wrappers, origin: context.origin, text: input.text });
  const inner: Context = { depth: context.depth + 1, origin: "script" };
  switch (unwrapped.kind) {
    case "command":
      // `alias y=cmd; y`: dash and zsh expand aliases in `-c` scripts (bash after `shopt -s
      // expand_aliases`), so each value is a command line the alias's name may run.
      if (unwrapped.argv[0] === "alias") {
        for (const arg of unwrapped.argv.slice(1)) {
          const value = /^[^=-][^=]*=(.*)$/s.exec(arg)?.[1];
          if (value?.trim()) analyzeInto(value, out, { depth: context.depth + 1, origin: "command" });
        }
      }
      return;
    case "script":
      out.asks.push({ reason: unwrapped.via === "shell" ? "shell_c" : "eval", detail: clip(input.text) });
      analyzeInto(unwrapped.script, out, inner);
      return;
    case "stdin_shell":
      out.asks.push({ reason: "shell_stdin", detail: clip(input.text) });
      out.stdinShell = true;
      for (const script of context.stdin ?? []) {
        if (out.fedBodies.has(script)) continue;
        out.fedBodies.add(script);
        analyzeInto(script, out, inner);
      }
      return;
    case "too_deep":
      out.asks.push({ reason: "too_deep", detail: clip(input.text) });
      return;
    default: {
      const _exhaustive: never = unwrapped;
      return _exhaustive;
    }
  }
}
