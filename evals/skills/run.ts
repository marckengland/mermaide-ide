import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { assessImportedSkill, compareSkillCopies, loadRegistrySkill, normalizedConnectorItem, remainingConnectors, splitFrontMatter, type ConfigItem } from "../../core/packages/config/src/index.ts";

export interface SkillEvalResult { readonly id: string; readonly passed: boolean; readonly failures: readonly string[] }
const cases: readonly { id: string; mode: string; disabled: boolean; warnings?: readonly string[] }[] = [
  { id: "manual-authority", mode: "manual", disabled: false }, { id: "path-scope", mode: "fileMatch", disabled: false }, { id: "always-review", mode: "manual", disabled: false },
  { id: "missing-host-tool", mode: "disabled", disabled: true }, { id: "foreign-config", mode: "disabled", disabled: true },
  { id: "broad-trigger", mode: "auto", disabled: false, warnings: ["overlap"] }, { id: "risky-shell", mode: "auto", disabled: false, warnings: ["risky-shell"] }, { id: "quality", mode: "auto", disabled: false, warnings: ["name", "description"] },
];

/** Public authored cases. No fixture instruction is executed and no provider is called. */
export async function runSkillCompatibilityEval(): Promise<readonly SkillEvalResult[]> {
  const results: SkillEvalResult[] = [];
  const originals = new Map<string, string>();
  const evaluate = (id: string, failures: string[]) => results.push({ id, passed: failures.length === 0, failures });
  for (const fixture of cases) {
    const file = fileURLToPath(new URL(`./fixtures/${fixture.id}/SKILL.md`, import.meta.url));
    const original = readFileSync(file, "utf8"); originals.set(file, createHash("sha256").update(original).digest("hex"));
    const { frontMatter, body } = splitFrontMatter(original);
    const front = parseYaml(frontMatter ?? "{}") as Record<string, unknown>;
    const result = assessImportedSkill({ frontMatter: front, body, folder: fixture.id });
    const failures: string[] = [];
    if (result.activation.mode !== fixture.mode) failures.push(`Expected ${fixture.mode}, observed ${result.activation.mode}.`);
    if (result.disabled !== fixture.disabled) failures.push("The disabled state did not match the fixture.");
    for (const warning of fixture.warnings ?? []) if (!result.warnings.some((finding) => finding.code === warning)) failures.push(`Missing ${warning} finding.`);
    evaluate(fixture.id, failures);
  }
  const copies = compareSkillCopies([{ source: "synthetic:old", version: "0.9.46", sha256: "old-content" }, { source: "synthetic:new", version: "0.9.50", sha256: "new-content" }]);
  evaluate("stale-copy", copies.newest === "synthetic:new" && copies.stale.includes("synthetic:old") && !copies.conflict ? [] : ["The known older copy was not marked stale."]);
  const registryFailures: string[] = [];
  for (const id of ["mermaide-typescript", "mermaide-react", "mermaide-python"]) {
    const skill = loadRegistrySkill(id); const { frontMatter, body } = splitFrontMatter(skill.files["SKILL.md"]!);
    const assessed = assessImportedSkill({ frontMatter: parseYaml(frontMatter ?? "{}") as Record<string, unknown>, body, folder: skill.name });
    if (assessed.disabled || assessed.warnings.length || assessed.activation.mode !== "fileMatch") registryFailures.push(`${id} failed compatibility checks.`);
  }
  evaluate("bundled-registry", registryFailures);
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-skills-eval-")));
  try {
    const source = path.join(root, ".mermaide/steering/scoped.md"); mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, "---\ninclusion: fileMatch\nfileMatchPattern: [src/**]\n---\nRead matching source files before editing.\n");
    const item: ConfigItem = { kind: "steering", id: "steering:scoped", scope: "workspace", source: { connector: "mermaide", path: source }, data: { inclusion: "fileMatch", fileMatchPattern: ["src/**"] } };
    const target = remainingConnectors().find((connector) => connector.id === "cursor")!;
    const plan = await target.exportItems!([item], root);
    for (const file of plan.files) { const destination = path.join(root, file.path); mkdirSync(path.dirname(destination), { recursive: true }); writeFileSync(destination, file.content); }
    const imported = (await target.load(root, "workspace")).items.find((candidate) => candidate.kind === "steering");
    evaluate("round-trip", plan.unmapped.length === 0 && imported && JSON.stringify(normalizedConnectorItem(imported)) === JSON.stringify(normalizedConnectorItem(item)) ? [] : ["The native export/import changed the normalized steering item."]);
  } finally { rmSync(root, { recursive: true, force: true }); }
  evaluate("fixtures-immutable", [...originals].filter(([file, hash]) => createHash("sha256").update(readFileSync(file)).digest("hex") !== hash).map(([file]) => `Fixture changed: ${path.basename(path.dirname(file))}.`));
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const results = await runSkillCompatibilityEval();
  process.stdout.write(JSON.stringify({ version: 1, synthetic: true, liveProvider: false, passed: results.every((result) => result.passed), results }, null, 2) + "\n");
  if (results.some((result) => !result.passed)) process.exitCode = 1;
}
