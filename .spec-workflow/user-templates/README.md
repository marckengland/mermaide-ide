# Project spec templates

Spec Workflow loads a matching file from this directory before falling back to the defaults in `../templates/`. Keep project changes here: the tool populates the default directory during setup.

The requirements, design, and tasks templates form one example spec. They use the grammar checked by `core/packages/specs/src/lint.ts`: EARS criteria, unique task IDs, two-space child indentation, known roles, and explicit criterion references on every leaf task. Their placeholders are instructions for the author to replace, not a promise of automatic variable substitution. A clean lint result checks structure and coverage, not whether an unfinished placeholder is a useful requirement.

For a new feature, replace the examples with observed repo facts and measurable outcomes. Link requirements to the design and tasks, preserve IDs once referenced, and record actual verification evidence. The main product spec remains in `.kiro/specs/mermaide-ide/`.

Other supported override names are `product-template.md`, `tech-template.md`, and `structure-template.md`. This repo uses the tool defaults for those steering templates. Their example directory trees and technology choices are illustrative, not descriptions of Mermaide.

To validate the three project templates together from the repository root with Node 24:

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { lintSpecDocuments } from './core/packages/specs/src/lint.ts';
const documents = Object.fromEntries(['requirements', 'design', 'tasks'].map(name => [
  name, readFileSync(`.spec-workflow/user-templates/${name}-template.md`, 'utf8'),
]));
const report = lintSpecDocuments(documents);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.findings.length ? 1 : 0;
JS
```

Run `npm run check` after edits. The template command above is a separate check; it is not currently part of that aggregate command. `npm run eval:spec -- --strict` validates the live product spec and its fixture suite, not these overrides.
