// Task 4.1's properties of the config compiler (R32.4, R32.5; design: "Resolution order"):
//   1. resolution doesn't depend on the order sources and items were discovered in;
//   2. `.mermaide` always wins inside its scope, and permission files from `.mermaide` decide
//      over every connector file;
//   3. a deny rule from any permission file survives every merge.
import { BUILTIN_PERMISSIONS, compilePolicy, decideByRules, wildcard } from "@mermaide/policy";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CONNECTOR_IDS, compileConfig, resolutionKey, type ConfigItem, type ConfigOrigin, type ConfigScope, type PermissionFile, type SourceLoad } from "../src/index.ts";

const RUNS = Number(process.env.MERMAIDE_PBT_RUNS ?? 300);
const SCOPES: readonly ConfigScope[] = ["workspace", "user"];
const ORIGINS: readonly ConfigOrigin[] = ["mermaide", "kiro", "claude", "cursor", "codex"];
const KINDS = ["steering", "hook", "mcp", "agent", "skill", "command"] as const;

const item = fc.record({
  kind: fc.constantFrom(...KINDS),
  name: fc.constantFrom("a", "b", "c"),
  scope: fc.constantFrom(...SCOPES),
  origin: fc.constantFrom(...ORIGINS),
  // Several files in one source may share a key (a connector with two folders).
  variant: fc.constantFrom("1", "2"),
  value: fc.nat({ max: 3 }),
});

type GeneratedItem = Parameters<Parameters<typeof item.map>[0]>[0];

/** Group generated items into one source per scope and origin, as the service does. */
function sourcesOf(items: readonly GeneratedItem[], permissions: readonly PermissionFile[] = []): SourceLoad[] {
  const sources = new Map<string, { scope: ConfigScope; origin: ConfigOrigin; items: ConfigItem[]; permissions: PermissionFile[] }>();
  const sourceFor = (scope: ConfigScope, origin: ConfigOrigin) => {
    const key = `${scope}/${origin}`;
    const existing = sources.get(key) ?? { scope, origin, items: [], permissions: [] };
    sources.set(key, existing);
    return existing;
  };
  for (const entry of items) {
    sourceFor(entry.scope, entry.origin).items.push({ kind: entry.kind, id: `${entry.kind}:${entry.name}`, scope: entry.scope, source: { connector: entry.origin, path: `/${entry.scope}/${entry.origin}/${entry.kind}/${entry.name}.${entry.variant}` }, data: { value: entry.value } });
  }
  for (const file of permissions) sourceFor(file.scope, file.origin).permissions.push(file);
  return [...sources.values()].map((source) => ({ ...source, unmapped: [{ connector: "kiro", path: `/${source.scope}/${source.origin}/odd`, reason: "unsupported" }], problems: [] }));
}

const priority = fc.shuffledSubarray([...CONNECTOR_IDS], { minLength: CONNECTOR_IDS.length, maxLength: CONNECTOR_IDS.length });

/** A permutation of a list, from fast-check's shuffle. */
const permuted = <T>(list: readonly T[]) => fc.shuffledSubarray([...list], { minLength: list.length, maxLength: list.length });

const HOSTS = ["api.example.com", "evil.example.com", "registry.npmjs.org", "localhost"] as const;
const rule = fc.record({ kind: fc.constant("network"), pattern: fc.constantFrom("*", "*.example.com", ...HOSTS), decision: fc.constantFrom("allow", "ask", "deny") });
type GeneratedRule = Parameters<Parameters<typeof rule.map>[0]>[0];
const permissionFile = fc
  .record({ scope: fc.constantFrom(...SCOPES), origin: fc.constantFrom(...ORIGINS), rules: fc.array(rule, { maxLength: 4 }) })
  .map(({ scope, origin, rules }): PermissionFile & { readonly rules: readonly GeneratedRule[] } => ({ scope, origin, file: `/${scope}/${origin}/permissions.yaml`, config: { version: 1, rules }, rules }));
/** At most one permissions file per scope and origin, as on disk. */
const permissionFiles = fc.uniqueArray(permissionFile, { selector: (file) => `${file.scope}/${file.origin}`, maxLength: 8 });

describe("config compiler properties", () => {
  it("1. resolution doesn't depend on discovery order", () => {
    // **Validates: Requirements 32.4, 32.5**
    fc.assert(
      fc.property(
        fc.array(item, { maxLength: 30 }).chain((items) => fc.tuple(fc.constant(items), permuted(items))),
        permissionFiles.chain((files) => fc.tuple(fc.constant(files), permuted(files))),
        priority,
        fc.infiniteStream(fc.nat()),
        ([items, reordered], [files, reorderedFiles], order, noise) => {
          const expected = compileConfig({ sources: sourcesOf(items, files), priority: order });
          const sources = sourcesOf(reordered, reorderedFiles);
          // Shuffle the sources too, and the items inside each.
          const keys = sources.map(() => noise.next().value);
          const shuffled = sources.map((source, index) => ({ source, key: keys[index] ?? 0 })).sort((a, b) => a.key - b.key).map(({ source }) => ({ ...source, items: [...source.items].reverse() }));
          expect(compileConfig({ sources: shuffled, priority: order })).toEqual(expected);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("2. .mermaide always wins inside its scope, and its permission files decide over connector files", () => {
    // **Validates: Requirements 32.4**
    fc.assert(
      fc.property(fc.array(item, { maxLength: 30 }), permissionFiles, priority, (items, files, order) => {
        const compiled = compileConfig({ sources: sourcesOf(items, files), priority: order });
        const winners = new Map(compiled.effective.map((winner) => [`${winner.kind}/${winner.id}`, winner]));
        for (const entry of compiled.items) {
          const winner = winners.get(`${entry.kind}/${entry.id}`);
          const others = compiled.items.filter((other) => other.kind === entry.kind && other.id === entry.id);
          const ranks = others.map((other) => resolutionKey(other, order).slice(0, 3).map(Number));
          const topRank = ranks.slice().sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!)[0]!;
          const top = others.filter((_other, index) => ranks[index]!.every((rank, part) => rank === topRank[part]));
          const distinctTop = new Set(top.map((other) => JSON.stringify([other.scope, other.source.connector, other.source.path, other.source.line ?? null, other.data])));
          if (entry.kind === "skill" && distinctTop.size > 1) {
            expect(winner).toBeUndefined();
            expect(compiled.problems.some((problem) => /ambiguous/i.test(problem.message) && problem.message.includes(entry.id))).toBe(true);
            expect(others.every((other) => other.overriddenBy === undefined)).toBe(true);
            continue;
          }
          expect(winner).toBeDefined();
          if (!winner) continue;
          // A workspace .mermaide item beats everything; otherwise nothing from a scope that has a .mermaide item wins over it.
          if (others.some((other) => other.scope === "workspace" && other.source.connector === "mermaide")) expect([winner.scope, winner.source.connector]).toEqual(["workspace", "mermaide"]);
          if (winner.source.connector !== "mermaide") expect(others.some((other) => other.scope === winner.scope && other.source.connector === "mermaide")).toBe(false);
          // Every loser names the winner.
          if (entry !== winner) expect(entry.overriddenBy).toBe(`${winner.source.connector}:${winner.source.path}`);
        }
        // Permissions: when a .mermaide file matches and nothing denies, a .mermaide rule decides.
        const { policy } = compilePolicy([{ source: "builtin", file: null, config: BUILTIN_PERMISSIONS }, ...compiled.permissionLayers]);
        for (const host of HOSTS) {
          const decided = decideByRules(policy, "network", { kind: "name", value: host });
          const matching = policy.layers.filter((layer) => layer.source !== "builtin" && layer.rules.some((each) => each.matches({ kind: "name", value: host })));
          const anyDeny = policy.layers.some((layer) => layer.source !== "builtin" && layer.rules.some((each) => each.decision === "deny" && each.matches({ kind: "name", value: host })));
          if (!anyDeny && matching.some((layer) => layer.origin === "mermaide")) expect(policy.layers.find((layer) => layer.file === decided?.file)?.origin).toBe("mermaide");
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("3. a deny rule from any permission file survives every merge", () => {
    // **Validates: Requirements 32.4, 32.5** (design: "a deny from any source is kept")
    fc.assert(
      fc.property(permissionFiles.chain((files) => permuted(files)), priority, (files, order) => {
        const compiled = compileConfig({ sources: sourcesOf([], files), priority: order });
        expect(compiled.permissionLayers).toHaveLength(files.length);
        const { policy } = compilePolicy([{ source: "builtin", file: null, config: BUILTIN_PERMISSIONS }, ...compiled.permissionLayers]);
        for (const host of HOSTS) {
          // The oracle: some file's own verdict is deny. Inside one file the last matching rule
          // wins (design: "Permission policy"), so a deny that file itself overrides later doesn't count.
          const denied = files.some((file) => file.rules.findLast((each) => wildcard.match(host, each.pattern))?.decision === "deny");
          const decided = decideByRules(policy, "network", { kind: "name", value: host })?.decision;
          if (denied) expect(decided, host).toBe("deny");
        }
      }),
      { numRuns: RUNS },
    );
  });
});
