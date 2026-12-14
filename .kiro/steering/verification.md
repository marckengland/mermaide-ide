---
inclusion: always
---
# Verification

macOS is the target platform for now. The four existing workflows remain manual until v1 or budget permits; the approved credential-free security-scenarios workflow is configured for relevant PRs and nightly runs, and the ACP workflow schedules only Kiro handshakes. Until that configuration is published and remote runs are observed, current evidence remains local. A task's status rests on observed verification.

- A task is done only after `npm run check` passes on macOS. For platform-sensitive changes (paths, file modes, processes and signals, the sandbox, keychains, line endings, the IDE build or its patches), `npm run check:full` must pass too.
- Linux and Windows work is tracked in the "Platform backlog" section at the end of `.kiro/specs/mermaide-ide/tasks.md`. A task's Linux or Windows gap doesn't keep it open: record the gap in its Status line, and add it to a backlog item (or point to the one that covers it).
- `npm run check:linux` (the Core suite in Docker on arm64, plus x86_64 under Rosetta) and `npm run check:windows` (a Windows 11 arm64 UTM VM, `docs/windows-vm.md`) are optional extra evidence.
- Use Node 24 (`.nvmrc`). If another major is active, every check mode re-runs itself under a Node 24 it finds (`MERMAIDE_NODE`, Homebrew's `node@24`, nvm, fnm, volta), and fails when there's none. Results under another major don't count.
- A task's Status line names only the platforms actually run, in exactly these forms: "macOS (local)", "Linux arm64 (Docker, check:linux)", "Linux x86_64 (Docker + Rosetta, check:linux)", and "Windows arm64 (UTM VM, check:windows)". Every platform not run is "unverified (backlog)". Never claim a platform that wasn't run.
- Never mark a task completed without that evidence. If a required check fails for a reason outside the task, say which check and why in the Status line, and leave the task open.
- Finish tasks in dependency order: don't start a task while one it depends on is still open.
- In packaged smoke fixtures, explicitly select a local fake model when earlier checks change role presets. Preset roles can point to unavailable providers. Callbacks passed to `verify-build.mjs`'s `waitFor` must return promises.
- The pre-push hook (`.githooks/pre-push`) runs `check` on every push and `check:full` on a push to `main`, both on macOS; it never runs `check:linux` or `check:windows`. Skip it (`SKIP_CHECKS=1` or `--no-verify`) only when the user says so, and report it.

Native build setup: after `npm ci`, run `npm run native:prepare` and `npm run build:native` on the target host before checks. These use pinned sources, locks, headers, and an isolated Rust 1.95.0 toolchain. See `docs/third-party-notices.md`. Linux and Windows source builds remain unverified until their platform checks run.
