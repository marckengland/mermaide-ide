import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { relativeInside } from "@mermaide/policy";

interface RegistryEntry { readonly id: string; readonly name: string; readonly description: string; readonly stack: readonly string[]; readonly patterns: readonly string[]; readonly body: string }
const registry: readonly RegistryEntry[] = [
  { id: "mermaide-typescript", name: "typescript-workflow", description: "Make focused TypeScript changes while preserving public types, validating unknown inputs, and using the project's configured checks.", stack: ["typescript"], patterns: ["**/*.ts", "**/*.tsx"], body: "# TypeScript changes\n\n1. Read the relevant source, public types, and tsconfig before editing.\n2. Keep the change focused on the requested behavior. Validate unknown input at boundaries and preserve callers' contracts.\n3. Use existing project utilities and dependencies. Ask before adding a dependency.\n4. Run the narrowest relevant tests while iterating, then the repository's configured checks. Report any check that was not run.\n" },
  { id: "mermaide-react", name: "react-components", description: "Update React components with explicit state ownership, accessible controls, and the repository's existing styling and verification conventions.", stack: ["react"], patterns: ["**/*.tsx", "**/*.jsx"], body: "# React component changes\n\n1. Read the component, its callers, and nearby tests before changing behavior.\n2. Keep state with the component that owns it. Derive values during rendering when possible.\n3. Use semantic controls, visible focus, and accessible names. Preserve keyboard behavior and loading and error states.\n4. Reuse the project's design conventions. Verify the actual interaction and the configured type and build checks.\n" },
  { id: "mermaide-python", name: "python-changes", description: "Make focused Python changes using the repository's supported interpreter, established interfaces, and configured tests and static checks.", stack: ["python"], patterns: ["**/*.py"], body: "# Python changes\n\n1. Read the relevant modules and the project's interpreter and tooling configuration.\n2. Preserve documented inputs, return types, and error behavior. Keep resource ownership explicit with context managers.\n3. Use the standard library and existing project dependencies before proposing new packages.\n4. Run the narrowest relevant test, then the configured full checks. Name any unsupported platform or untested error path.\n" },
];
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Authored, bundled content. Loading it does not fetch, execute, install, or modify anything. */
export function loadRegistrySkill(id: string): { name: string; files: Record<string, string>; repository: string; ref: string; revision: string; sha256: string } {
  const entry = registry.find((candidate) => candidate.id === id);
  if (!entry) throw new Error("Unknown bundled skill registry ID.");
  const front = `---\nname: ${entry.name}\ndescription: ${JSON.stringify(entry.description)}\npaths: ${JSON.stringify(entry.patterns)}\nmetadata:\n  version: 1.0.0\n---\n`;
  const files = { "SKILL.md": front + entry.body };
  const sha256 = createHash("sha256").update(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
  return { name: entry.name, files, repository: "mermaide:builtin-skills", ref: "1.0.0", revision: sha256, sha256 };
}

export function registrySkillSuggestions(stack: readonly string[], installedNames: readonly string[] = []): { id: string; name: string; description: string; stack: string[]; source: { kind: "registry"; location: string; ref: string }; reason: string }[] {
  return registry.filter((entry) => entry.stack.some((name) => stack.includes(name)) && !installedNames.includes(entry.name)).map((entry) => ({ id: entry.id, name: entry.name, description: entry.description, stack: [...entry.stack], source: { kind: "registry", location: entry.id, ref: "1.0.0" }, reason: `Matches the detected ${entry.stack.filter((name) => stack.includes(name)).join(", ")} stack. Review the install plan before applying it.` }));
}

/** Stack hints from admitted root manifests and filenames, without running project code. */
export function detectWorkspaceStack(workspace: string, options: { readonly readAllowed?: (absolute: string) => boolean } = {}): string[] {
  const root = realpathSync(workspace);
  const allowed = options.readAllowed ?? (() => true);
  if (!allowed(root)) return [];
  const found = new Set<string>();
  const manifest = (name: string): string | undefined => {
    const file = path.join(root, name); if (!allowed(file)) return undefined;
    let fd: number | undefined;
    try {
      const stat = lstatSync(file); if (!stat.isFile() || stat.size > 1_048_576 || !relativeInside(root, realpathSync(file))) return undefined;
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = fstatSync(fd); if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return undefined;
      const buffer = Buffer.alloc(opened.size + 1); let length = 0;
      while (length < buffer.length) { const read = readSync(fd, buffer, length, buffer.length - length, null); if (read === 0) break; length += read; }
      if (length !== opened.size) return undefined;
      return buffer.subarray(0, length).toString("utf8");
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  };
  const packageText = manifest("package.json");
  if (packageText !== undefined) {
    found.add("javascript");
    try {
      const parsed: unknown = JSON.parse(packageText);
      if (record(parsed)) {
        const dependencies = { ...(record(parsed.dependencies) ? parsed.dependencies : {}), ...(record(parsed.devDependencies) ? parsed.devDependencies : {}), ...(record(parsed.peerDependencies) ? parsed.peerDependencies : {}) };
        for (const [dependency, stack] of [["typescript", "typescript"], ["react", "react"], ["next", "nextjs"], ["vue", "vue"], ["svelte", "svelte"], ["vitest", "vitest"], ["jest", "jest"]]) if (Object.hasOwn(dependencies, dependency!)) found.add(stack!);
      }
    } catch { /* A malformed manifest provides no dependency hints. */ }
  }
  if (manifest("tsconfig.json") !== undefined) found.add("typescript");
  for (const file of ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"]) {
    const content = manifest(file); if (content === undefined) continue; found.add("python");
    for (const framework of ["django", "fastapi", "flask", "pytest"]) if (new RegExp(`\\b${framework}\\b`, "i").test(content)) found.add(framework);
  }
  if (manifest("Cargo.toml") !== undefined) found.add("rust");
  if (manifest("go.mod") !== undefined) found.add("go");
  let directory;
  try { directory = opendirSync(root); let visited = 0; for (let entry = directory.readSync(); entry !== null && visited++ < 500; entry = directory.readSync()) { if (!entry.isFile() || !allowed(path.join(root, entry.name))) continue; if (/\.tsx?$/.test(entry.name)) found.add("typescript"); if (/\.py$/.test(entry.name)) found.add("python"); } }
  catch { /* Optional hints never run code or weaken admission on failure. */ }
  finally { directory?.closeSync(); }
  return [...found].sort();
}
