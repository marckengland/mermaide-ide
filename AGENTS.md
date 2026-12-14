# Mermaide repository instructions

- Active specifications live in `.kiro/specs/mermaide-ide/`: `requirements.md`, `design.md`, `decisions.md`, and `tasks.md`. Keep requirement and task IDs stable.
- Read `CONTRIBUTING.md` and `.kiro/steering/verification.md` for the configured verification commands and evidence rules. Run `npm run check` before calling work complete. Use `npm run check:full` for platform-sensitive implementation changes.
- The repository has no standalone formatter or lint script. Use its configured checks; do not add formatting dependencies for documentation work.
- When `../mermaide-docs/` exists and is accessible, its README indexes optional private research, handoffs, and historical audits. Consult those notes when relevant, but use the public specs and current code for accepted behavior.
- Keep builds, tests, and public contributor instructions independent of the private checkout. Summarize accepted decisions publicly rather than linking contributors to private notes.
- Keep session execution metadata such as `tasks.meta.json` local. Do not copy private notes or metadata into public changes without reviewing their contents.
- Commit and push completed, verified work for authorized tasks without asking again. Open a PR or merge only when the user asks in the active session. Do not add, remove, or upgrade dependencies without asking.
- Keep executable script shebangs on line 1; place imports below them.
- Give new Code-OSS patches a standard `NN-group-name.patch` filename, an attribution header, and a `diff --git` header; run the patch-policy tests before the full gate.

- Use `exportSession` JSON for full tool-output assertions; `listMessages` is compact metadata.
- Normalize Monaco-rendered U+00A0 spaces before comparing native editor text in packaged smoke checks.

- Core source must run in Node 24 strip-only mode. Use erasable TypeScript syntax; verify source startup as well as transpiled tests.
