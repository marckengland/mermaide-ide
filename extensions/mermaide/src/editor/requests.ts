// Editor integration (R35.1–R35.3; design: "Editor integration (R35)"): what the editor sends to
// the chat. Cmd/Ctrl+L adds the selection to the composer as a `#File` range reference, and
// Cmd/Ctrl+Shift+L does the same in a new session. The context submenu's quick actions and the
// "Ask Mermaide to fix" quick fix send a prompt from the prompt library's templates, with the code
// attached as a reference, so it goes through the same exclusion check (R38) as any `#File`.
// Nothing here imports `vscode`: src/editor/ui.ts turns editors and diagnostics into these inputs,
// so this runs in tests against a real Core.
import { randomUUID } from "node:crypto";
import { PromptTemplateList, type ChatReferenceChip, type PromptTemplate, type ReferenceRange } from "@mermaide/protocol";
import type { ChatComposer } from "../chat/composer.ts";
import type { CallResult, ChatStore, CoreCall } from "../chat/store.ts";
import type { ChatSync } from "../chat/sync.ts";

/** The context submenu's quick actions (R35.3), each with its command and prompt library template. */
export const QUICK_ACTIONS = [
  { action: "explain", command: "mermaide.editor.explain", template: "editor/explain" },
  { action: "fix", command: "mermaide.editor.fix", template: "editor/fix" },
  { action: "comment", command: "mermaide.editor.comment", template: "editor/comment" },
  { action: "optimize", command: "mermaide.editor.optimize", template: "editor/optimize" },
  { action: "tests", command: "mermaide.editor.tests", template: "editor/tests" },
] as const;
export type QuickAction = (typeof QUICK_ACTIONS)[number]["action"];

/** The template "Ask Mermaide to fix" fills in (R35.2). */
export const FIX_DIAGNOSTIC_TEMPLATE = "editor/fix-diagnostic";
/** Lines of code sent on each side of a diagnostic. */
export const CONTEXT_LINES = 10;
const MAX_LABEL = 200;

/** Lines `context` above and below `range`, within a file of `lineCount` lines. */
export function surrounding(range: ReferenceRange, lineCount: number, context = CONTEXT_LINES): ReferenceRange {
  const last = Math.max(1, lineCount);
  return { startLine: Math.max(1, range.startLine - context), endLine: Math.min(last, Math.max(range.endLine, range.startLine) + context) };
}

/** A range's lines of `text`, 1-based and inclusive. */
export function sliceLines(text: string, range: ReferenceRange): string {
  return text.split(/(?<=\n)/).slice(range.startLine - 1, range.endLine).join("");
}

const lines = (range: ReferenceRange): string => (range.startLine === range.endLine ? `${range.startLine}` : `${range.startLine}-${range.endLine}`);

/** The `#File` chip for a workspace file, or for some of its lines. */
export function fileChip(source: string, range?: ReferenceRange): ChatReferenceChip {
  const suffix = range ? `:${lines(range)}` : "";
  // A long path loses its start in the label; the source keeps all of it.
  const room = MAX_LABEL - "#File ".length - suffix.length;
  const shown = source.length > room ? `…${source.slice(source.length - room + 1)}` : source;
  return { kind: "file", label: `#File ${shown}${suffix}`, source, ...(range ? { range } : {}) };
}

/** Where the code is, for a template's `{{location}}`: the file, and its lines when it's a range. */
export function describeLocation(chip: Pick<ChatReferenceChip, "source" | "range">): string {
  if (!chip.range) return chip.source;
  return chip.range.startLine === chip.range.endLine ? `${chip.source}, line ${chip.range.startLine}` : `${chip.source}, lines ${chip.range.startLine}-${chip.range.endLine}`;
}

/** Fill `{{name}}` placeholders; one without a value is left as it is. */
export function fillTemplate(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{\{([a-z]+)\}\}/g, (match, name: string) => (Object.hasOwn(values, name) ? (values[name] ?? match) : match));
}

/** A diagnostic as the editor has it, 1-based. */
export interface EditorDiagnostic {
  readonly severity: "error" | "warning" | "info" | "hint";
  readonly message: string;
  /** The tool that reported it, for example `ts` or `eslint`. */
  readonly source?: string;
  readonly code?: string | number;
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
}

/** A diagnostic for a template's `{{diagnostic}}`: severity, range, message, and where it came from. */
export function describeDiagnostic(diagnostic: EditorDiagnostic): string {
  const { start, end } = diagnostic;
  const range = start.line === end.line ? `line ${start.line}, columns ${start.character}-${end.character}` : `line ${start.line}, column ${start.character} to line ${end.line}, column ${end.character}`;
  const origin = diagnostic.source ? ` [${diagnostic.source}${diagnostic.code === undefined ? "" : ` ${diagnostic.code}`}]` : "";
  return `${diagnostic.severity} at ${range}: ${diagnostic.message.trim()}${origin}`;
}

/** The prompt library's templates, fetched from the Core once and kept. */
export class PromptTemplates {
  readonly #call: CoreCall;
  #loaded: Promise<ReadonlyMap<string, PromptTemplate>> | undefined;

  constructor(call: CoreCall) {
    this.#call = call;
  }

  /** Every template, in the library's order. */
  async list(): Promise<PromptTemplate[]> {
    return [...(await this.#load()).values()];
  }

  async get(id: string): Promise<PromptTemplate> {
    const template = (await this.#load()).get(id);
    if (!template) throw new Error(`The prompt library has no template ${id}.`);
    return template;
  }

  #load(): Promise<ReadonlyMap<string, PromptTemplate>> {
    this.#loaded ??= this.#fetch().catch((error: unknown) => {
      // Try again next time: the Core may have been restarting.
      this.#loaded = undefined;
      throw error;
    });
    return this.#loaded;
  }

  async #fetch(): Promise<ReadonlyMap<string, PromptTemplate>> {
    const result = await this.#call("listPromptTemplates", {});
    if (!result.ok) throw new Error(result.error.message);
    const parsed = PromptTemplateList.safeParse(result.value);
    if (!parsed.success) throw new Error(parsed.error.message);
    return new Map(parsed.data.templates.map((template) => [template.id, template]));
  }
}

/** What the editor's commands do to the chat. The chips are already issued by the reference resolver. */
export class EditorActions {
  readonly #store: ChatStore;
  readonly #composer: ChatComposer;
  readonly #sync: ChatSync;
  readonly #templates: PromptTemplates;

  constructor(options: { readonly store: ChatStore; readonly composer: ChatComposer; readonly sync: ChatSync; readonly templates: PromptTemplates }) {
    this.#store = options.store;
    this.#composer = options.composer;
    this.#sync = options.sync;
    this.#templates = options.templates;
  }

  /** Cmd/Ctrl+L (R35.1): add the reference to the current chat's composer. */
  addToChat(chip: ChatReferenceChip): void {
    this.#sync.compose([chip]);
  }

  /** Cmd/Ctrl+Shift+L (R35.1): start a new session, with the reference in its composer. */
  newSessionWith(chip: ChatReferenceChip): void {
    this.#store.startNew();
    this.#sync.compose([chip]);
  }

  /** A quick action from the context submenu (R35.3), sent to the current session or a new one. */
  async quickAction(action: QuickAction, chip: ChatReferenceChip): Promise<CallResult> {
    const entry = QUICK_ACTIONS.find((candidate) => candidate.action === action);
    if (!entry) return { ok: false, error: { status: 400, code: "bad_request", message: `No quick action ${action}.` } };
    return this.#send(entry.template, { location: describeLocation(chip) }, chip);
  }

  /** "Ask Mermaide to fix" (R35.2): the diagnostic, its range, and the code around it (`chip`). */
  async fixDiagnostic(options: { readonly diagnostic: EditorDiagnostic; readonly source: string; readonly chip: ChatReferenceChip }): Promise<CallResult> {
    return this.#send(FIX_DIAGNOSTIC_TEMPLATE, { location: options.source, diagnostic: describeDiagnostic(options.diagnostic) }, options.chip);
  }

  async #send(templateId: string, values: Readonly<Record<string, string>>, chip: ChatReferenceChip): Promise<CallResult> {
    let template: PromptTemplate;
    try {
      template = await this.#templates.get(templateId);
    } catch (error) {
      return { ok: false, error: { status: 0, code: "template_failed", message: error instanceof Error ? error.message : String(error) } };
    }
    const result = await this.#composer.handle({ type: "chat.send", id: `editor-${randomUUID().slice(0, 8)}`, sessionId: this.#store.state.activeSessionId, text: fillTemplate(template.text, values), references: [chip], images: [], mode: "queue" });
    return result ?? { ok: false, error: { status: 0, code: "internal", message: "The composer gave no result." } };
  }
}
