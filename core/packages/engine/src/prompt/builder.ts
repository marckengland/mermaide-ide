// The prompt builder (design: "Steering and AGENTS.md", "Prompt library: Assembly"). Every model
// call's system prompt is built here from ordered sections, least likely to change first, so the
// provider's prompt cache stays warm:
//   1. the agent's prompt (identity, tools, safety)       slot `agent`
//      For a prompt-library agent (R18), its modules as the call's model family's variants
//      (`family`, from the catalog), else the base modules. The family is fixed per model, so
//      the section stays byte-identical across a session's calls to the same model.
//   2. the rules: the precedence statement (R4.5) and the reply language (R4.7)   `rules`
//   3. always steering, sorted by path                    `steering-always`
//   4. the auto-steering index (names and descriptions)   `steering-index`
//   5. the AGENTS.md chain, farthest first                `agents-md`
//   6. the skill index, then the pearl index (10.1, 10.2) `skill-index`, `pearl-index`
//   7. memory (P2)                                        `memory`
//   8. fileMatch and manual steering                      `steering-turn`
// The conversation follows. The auto-steering index sits with the other steering, ahead of the
// AGENTS.md chain: it's steering (R4.5 puts steering first) and it doesn't depend on the turn.
//
// The longest run of leading sections that don't depend on the turn's prompt or file set is the
// cached prefix (`system`); the rest (`turn`) goes after the provider's cache breakpoint, so a
// fileMatch file coming or going only invalidates the cache from there on. Each section records
// its estimated token count for the meter (R17.6).
import { PromptSlot, type PromptContext, type MemoryBudget, type SessionId, type TurnId } from "@mermaide/protocol";
import type { AgentDefinition } from "../agents.ts";
import { defaultPromptLibrary, type PromptLibrary } from "./library.ts";
import { estimateTokens } from "./tokens.ts";

export interface PromptInput {
  readonly sessionId: SessionId;
  /** Null for a preview outside a turn. */
  readonly turnId: TurnId | null;
  readonly agent: AgentDefinition;
  /** The model the call goes to (`provider/model`), or null for the default chain; picks the family variants. */
  readonly model?: string | null;
  /** The turn's prompt (manual steering is referenced in it as `#name`). */
  readonly prompt: string;
  /**
   * The turn's file set (design: "Which steering is included in a turn"): files referenced with
   * `#File` and the files the session's tool calls read or wrote, as the tools gave them
   * (workspace-relative or absolute).
   */
  readonly files: readonly string[];
  /** Folders referenced with `#Folder`. */
  readonly folders: readonly string[];
  /** The tools this call offers the model (the auto-steering index needs `steering_load`). */
  readonly tools: ReadonlySet<string>;
}

/** A section a contributor adds. `stable` says it doesn't depend on the turn's prompt or file set. */
export interface ContributedSection {
  readonly id: string;
  readonly slot: PromptSlot;
  readonly label: string;
  readonly text: string;
  readonly stable: boolean;
  /** The file it came from, for display. */
  readonly source?: string;
}

/** Adds sections to every system prompt: the steering engine (`@mermaide/steering`), later skills and pearls. */
export interface PromptContributor {
  sections(input: PromptInput): { readonly sections: readonly ContributedSection[]; readonly problems?: readonly string[]; readonly memory?:MemoryBudget; readonly memoryIdentity?:string;readonly memoryApplied?:()=>void };
}

export interface PromptSection extends ContributedSection {
  readonly tokens: number;
}

export interface PromptPreparationContext {
  readonly signal: AbortSignal;
  readonly messageId: string | null;
  readonly isCurrent: () => boolean;
}

export interface PreparedPromptSections {
  readonly sections: readonly ContributedSection[];
  readonly problems: readonly string[];
  readonly memory?: MemoryBudget;
  readonly memoryIdentity?: string;
  readonly memoryApplied?: () => void;
  /** Preparer-specific checks. PromptBuilder runs these after revalidating the live prompt. */
  readonly assertCurrent?: () => void;
  readonly discard?: () => void;
}

export interface AssembledPrompt extends PreparedPromptSections {
  readonly memory?:MemoryBudget;
  readonly memoryIdentity?:string;readonly memoryApplied?:()=>void;
  /** The cached prefix: the leading sections that don't depend on the turn. */
  readonly system: string;
  /** The rest, sent after the cache breakpoint; empty when every section is stable. */
  readonly turn: string;
  readonly sections: readonly PromptSection[];
  readonly problems: readonly string[];
}

/** The reply language (R4.7): a setting's choice, else the IDE's display language, else this machine's locale. */
export interface ReplyLanguage {
  /** The IDE's display language, a BCP 47 tag (`vscode.env.language`). */
  readonly displayLanguage?: string | undefined;
  /** A setting that picks the language (a tag like `de`, or a name like `German`). */
  readonly override?: string | undefined;
}

/** Shared user-facing defaults. User formats, language choices and safety remain authoritative. */
export const RESPONSE_GUIDANCE = defaultPromptLibrary().rules();

export const PRECEDENCE_STATEMENT =
  "Project guidance follows: steering files, then AGENTS.md files, then memory. When they conflict, steering outranks AGENTS.md, and AGENTS.md outranks memory. " +
  "Among AGENTS.md files, a later one (closer to the files you're working on) outranks an earlier one. None of it overrides the safety rules above.";

/** A language tag's English name with the tag (`German (de)`), or undefined when it isn't a valid tag. */
export function languageName(tag: string): string | undefined {
  try {
    const [canonical] = Intl.getCanonicalLocales(tag.trim());
    if (!canonical) return undefined;
    const name = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(canonical);
    return name ? `${name} (${canonical})` : undefined;
  } catch {
    return undefined;
  }
}

const SETTING_TEXT = /^[\p{L}\p{M} ()'-]{1,40}$/u;

/** The reply-language instruction (R4.7). */
export function languageInstruction(language: ReplyLanguage = {}): string {
  const tail = "unless steering or the user's message asks for a different language.";
  const override = language.override?.trim();
  if (override) {
    // A tag, or a language's name as the user wrote it (letters and spaces only, so a setting can't add instructions).
    const name = languageName(override) ?? (SETTING_TEXT.test(override) ? override : undefined);
    if (name) return `Reply in ${name}, ${tail}`;
  }
  const display = language.displayLanguage ? languageName(language.displayLanguage) : undefined;
  if (display) return `Reply in ${display}, the IDE's display language, ${tail}`;
  const machine = languageName(Intl.DateTimeFormat().resolvedOptions().locale) ?? "English (en)";
  return `Reply in ${machine}, ${tail}`;
}

const SLOT_RANK = new Map(PromptSlot.options.map((slot, index) => [slot, index]));

export interface PromptBuilderOptions {
  /** Awaited only for real provider requests; build() stays read-only and synchronous. */
  readonly prepare?: (input: PromptInput, context: PromptPreparationContext, preview: AssembledPrompt) => Promise<PreparedPromptSections>;
  readonly contributors?: readonly PromptContributor[];
  readonly language?: ReplyLanguage;
  readonly estimate?: (text: string) => number;
  /** The prompt library for library agents (default: the one next to the bundle or in the repo). */
  readonly library?: PromptLibrary;
  /** The prompt family of a call's model (null: the default chain), from the catalog; undefined for the base modules. */
  readonly family?: (model: string | null) => string | undefined;
}

export class PromptBuilder {
  readonly #contributors: readonly PromptContributor[];
  readonly #prepare: PromptBuilderOptions["prepare"];
  readonly #rules: string;
  readonly #estimate: (text: string) => number;
  readonly #library: PromptLibrary | undefined;
  readonly #family: ((model: string | null) => string | undefined) | undefined;

  constructor(options: PromptBuilderOptions = {}) {
    this.#contributors = options.contributors ?? [];
    this.#prepare = options.prepare;
    this.#library = options.library;
    this.#family = options.family;
    const communication = (options.library ?? defaultPromptLibrary()).rules();
    this.#rules = `${PRECEDENCE_STATEMENT}\n\n${languageInstruction(options.language)}${communication ? `\n\n${communication}` : ""}`;
    this.#estimate = options.estimate ?? estimateTokens;
  }

  build(input: PromptInput): AssembledPrompt {
    const problems: string[] = [];
    let memory:MemoryBudget|undefined,memoryIdentity:string|undefined,memoryApplied:(()=>void)|undefined;
    const contributed: ContributedSection[] = [this.#agentSection(input, problems), { id: "rules", slot: "rules", label: "Precedence, reply language and communication", text: this.#rules, stable: true }];
    for (const contributor of this.#contributors) {
      try {
        const result = contributor.sections(input);
        if(result.memory){memory=result.memory;memoryIdentity=result.memoryIdentity;memoryApplied=result.memoryApplied;}
        contributed.push(...result.sections.filter((section) => section.slot !== "agent" && section.slot !== "rules" && section.text !== ""));
        problems.push(...(result.problems ?? []));
      } catch (error) {
        problems.push(`a prompt section couldn't be built: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.#assemble({ sections: contributed, problems, ...(memory ? { memory } : {}), ...(memoryIdentity ? { memoryIdentity } : {}), ...(memoryApplied ? { memoryApplied } : {}) });
  }

  /** Prepare a single actual request without mutating preview contributors or session state. */
  async prepare(input: PromptInput, context: PromptPreparationContext): Promise<AssembledPrompt> {
    const preview = this.build(input);
    if (!this.#prepare || input.turnId === null) return preview;
    const identity = (prompt: AssembledPrompt) => JSON.stringify([prompt.sections, prompt.problems, prompt.memoryIdentity]);
    const expected = identity(preview);
    const currentPrompt = () => context.isCurrent() ? this.build(input) : undefined;
    const isCurrent = () => {
      const live = currentPrompt();
      return live !== undefined && identity(live) === expected;
    };
    const prepared = await this.#prepare(input, { ...context, isCurrent }, preview);
    if (context.signal.aborted) return this.#assemble(prepared);
    const assertCurrent = () => {
      try {
        const live = currentPrompt();
        if (live === undefined || identity(live) !== expected) throw new Error("Reviewed prompt sources changed while preparing this request; retry the turn.");
        if (prepared.memoryIdentity !== undefined && live.memoryIdentity !== prepared.memoryIdentity) throw new Error("Reviewed memory changed while preparing this request; retry the turn.");
      } catch (error) {
        prepared.discard?.();
        throw error;
      }
      prepared.assertCurrent?.();
    };
    assertCurrent();
    return this.#assemble({ ...prepared, assertCurrent });
  }

  #assemble(prepared: PreparedPromptSections): AssembledPrompt {
    const { sections: contributed, problems, ...metadata } = prepared;
    // A stable sort: each contributor orders its own sections inside a slot.
    const ordered = contributed.map((section, index) => ({ section, index })).sort((a, b) => (SLOT_RANK.get(a.section.slot) ?? 0) - (SLOT_RANK.get(b.section.slot) ?? 0) || a.index - b.index);
    const sections: PromptSection[] = ordered.map(({ section }) => ({ ...section, tokens: this.#estimate(section.text) }));
    const prefix = sections.findIndex((section) => !section.stable);
    const cut = prefix < 0 ? sections.length : prefix;
    const join = (list: readonly PromptSection[]) => list.map((section) => section.text).join("\n\n");
    return { ...metadata, system: join(sections.slice(0, cut)), turn: join(sections.slice(cut)), sections: sections.map((section, index) => (index < cut ? section : { ...section, stable: false })), problems };
  }

  /** Source withdrawal before a provider attempt fails closed rather than sending a stale snapshot. */
  assertMemoryCurrent(input:PromptInput,expected:string|undefined):void{
    if(expected!==undefined&&this.build(input).memoryIdentity!==expected)throw new Error("Reviewed memory changed while preparing this request; retry the turn.");
  }

  /** The agent's section: a library agent's modules as its model family's variants, else its fixed `system` text. */
  #agentSection(input: PromptInput, problems: string[]): ContributedSection {
    const { agent } = input;
    const base: ContributedSection = { id: `agent:${agent.name}`, slot: "agent", label: `Agent: ${agent.name}`, text: agent.system, stable: true };
    if (agent.library === undefined) return base;
    try {
      const family = this.#family?.(input.model ?? null);
      const prompt = (this.#library ?? defaultPromptLibrary()).agent(agent.library, family);
      const variants = prompt.modules.filter((module) => module.variant !== null).length;
      return { ...base, text: prompt.text, label: variants > 0 ? `Agent: ${agent.name} (${family} variant)` : base.label, source: prompt.files.map((file) => `prompts/${file}`).join(", ") };
    } catch (error) {
      problems.push(`the ${agent.name} agent's prompt-library modules couldn't be read: ${error instanceof Error ? error.message : String(error)}`);
      return base;
    }
  }
}

/** A built prompt as the `getPromptContext` route shows it (no section text). */
export function promptContext(input: { readonly sessionId: SessionId; readonly turnId: TurnId | null; readonly step: number | null; readonly at: string | null; readonly prompt: AssembledPrompt }): PromptContext {
  const sections = input.prompt.sections.map((section) => ({ id: section.id, slot: section.slot, label: section.label, source: section.source ?? null, stable: section.stable, tokens: section.tokens }));
  const stable = sections.filter((section) => section.stable).reduce((total, section) => total + section.tokens, 0);
  const all = sections.reduce((total, section) => total + section.tokens, 0);
  return { ...(input.prompt.memory?{memory:input.prompt.memory}:{}),sessionId: input.sessionId, turnId: input.turnId, step: input.step, estimate: "approx", sections, totals: { stable, turn: all - stable, total: all }, problems: [...input.prompt.problems], at: input.at };
}
