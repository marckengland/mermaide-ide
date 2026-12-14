// requirements.md as the spec engine reads it (Kiro's format, which the spec-requirements agent
// writes): `### Requirement N: Title`, a user story, `#### Acceptance Criteria`, and a numbered
// list whose items are criteria `N.M`. Lines indented under an item (nested bullets, wrapped
// text) belong to it. Used to find which requirement ids changed since the approved text (R3.7).

export interface Criterion {
  /** `N.M`. */
  readonly id: string;
  /** The item's text with its continuation lines, whitespace-normalized. */
  readonly text: string;
  /** 0-based line of the list item. */
  readonly line: number;
}

export interface RequirementBlock {
  /** `N`. */
  readonly id: string;
  readonly title: string;
  /** The heading and story before the first criterion, whitespace-normalized. */
  readonly intro: string;
  readonly line: number;
  readonly criteria: readonly Criterion[];
}

const REQUIREMENT_HEADING = /^#{2,4}\s+Requirement\s+(\d+)\b[:.]?\s*(.*)$/i;
const HEADING = /^(#{1,6})\s+/;
const ITEM = /^( {0,3})(\d+)[.)]\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/** Parse requirements.md into requirements and their criteria. Never fails; text outside the format is ignored. */
export function parseRequirements(source: string): RequirementBlock[] {
  const blocks: RequirementBlock[] = [];
  let current: { id: string; title: string; line: number; intro: string[]; criteria: { id: string; lines: string[]; line: number }[] } | undefined;
  let inFence = false;
  const close = () => {
    if (!current) return;
    blocks.push({ id: current.id, title: current.title, line: current.line, intro: normalize(current.intro.join(" ")), criteria: current.criteria.map((criterion) => ({ id: criterion.id, line: criterion.line, text: normalize(criterion.lines.join(" ")) })) });
    current = undefined;
  };
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : REQUIREMENT_HEADING.exec(line);
    if (heading) {
      close();
      current = { id: heading[1] ?? "", title: normalize(heading[2] ?? ""), line: index, intro: [line], criteria: [] };
      return;
    }
    if (!current) return;
    const level = inFence ? undefined : HEADING.exec(line)?.[1]?.length;
    // A heading at the requirement's level or above (`## Assumptions`) ends it; `#### Acceptance Criteria` doesn't.
    if (level !== undefined && level <= 3) {
      close();
      return;
    }
    const item = inFence ? null : ITEM.exec(line);
    const last = current.criteria.at(-1);
    if (item && (current.criteria.length > 0 || /acceptance criteria/i.test(current.intro.join(" ")))) {
      current.criteria.push({ id: `${current.id}.${item[2] ?? ""}`, lines: [item[3] ?? ""], line: index });
    } else if (last && line.trim() !== "" && level === undefined) {
      last.lines.push(line);
    } else if (!last) {
      current.intro.push(line);
    }
  });
  close();
  return blocks;
}

export interface RequirementChange {
  /** `N.M` for a criterion, `N` for the requirement's title or story. */
  readonly id: string;
  readonly kind: "added" | "removed" | "changed";
  readonly before: string | null;
  readonly after: string | null;
}

/** The requirement ids whose text differs between the approved and the current requirements.md, in document order. */
export function diffRequirements(approved: string, current: string): RequirementChange[] {
  const index = (blocks: readonly RequirementBlock[]) => {
    const texts = new Map<string, string>();
    for (const block of blocks) {
      texts.set(block.id, block.intro);
      for (const criterion of block.criteria) texts.set(criterion.id, criterion.text);
    }
    return texts;
  };
  const before = index(parseRequirements(approved));
  const after = index(parseRequirements(current));
  const ids = [...new Set([...after.keys(), ...before.keys()])].sort(compareIds);
  const changes: RequirementChange[] = [];
  for (const id of ids) {
    const was = before.get(id);
    const now = after.get(id);
    if (was === now) continue;
    changes.push({ id, kind: was === undefined ? "added" : now === undefined ? "removed" : "changed", before: was ?? null, after: now ?? null });
  }
  return changes;
}

/** Order `2` < `2.1` < `2.10` < `10`. */
export function compareIds(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? -1) - (right[i] ?? -1);
    if (difference !== 0) return difference;
  }
  return 0;
}
