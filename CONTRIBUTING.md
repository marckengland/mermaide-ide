# Contributing to Mermaide

Thanks for helping build Mermaide. This page covers how to sign off your work, how changes are verified, and the rules every change follows.

## Sign off every commit (DCO)

Mermaide uses the [Developer Certificate of Origin](https://developercertificate.org/) (DCO) instead of a contributor license agreement. By signing off, you certify that you wrote the change or have the right to submit it under the project's license.

To sign off, commit with `-s`:

```sh
git commit -s -m "Add the handshake route"
```

This adds a trailer that must match the commit author:

```
Signed-off-by: Your Name <you@example.com>
```

To sign off commits you already made on your branch:

```sh
git rebase --signoff main
```

The pre-push hook checks every commit you push, except merge commits, with `node scripts/check-dco.mjs <base>..<head>`. You can run it yourself before you push.

## Local verification

Until v1, changes are verified on your machine, not by CI on every push or pull request. General PR CI comes back at v1; the dedicated security scenario and Kiro ACP handshake jobs are the approved exceptions. For now macOS is the target platform: a change is verified with `npm run check` (and `npm run check:full` for platform-sensitive changes) on a Mac. Linux and Windows work is tracked in the Platform backlog at the end of `.kiro/specs/mermaide-ide/tasks.md`, and `check:linux` and `check:windows` are optional extra evidence. Use Node 24 (`.nvmrc`), because the native modules are built for it. After `npm ci`, run `npm run native:prepare` and `npm run build:native` once on the target host before the checks. See [native build prerequisites and pinned inputs](docs/third-party-notices.md#prepare-and-build-native-inputs). When another major version is active (the pre-push hook and editor hooks use whatever `node` comes first on `PATH`), `check` runs itself again under a Node 24 it finds: `$MERMAIDE_NODE`, then `/opt/homebrew/opt/node@24/bin/node`, `/usr/local/opt/node@24/bin/node`, `~/.nvm/versions/node/v<.nvmrc>/bin/node`, fnm, and volta. That Node's folder goes first on `PATH`, so npm and every step use it too. Every mode (`check`, `check:full`, `check:linux`) does this. When there's none, `check` fails without running anything.

| Command | What it runs | When |
|---|---|---|
| `npm run check` | `check:apis` (packed SDK consumers and semver), typecheck, `catalog:build`, `test:core` (vitest), `npm test` (script tests), `build:core`, `build:extension`, `check:ported`, `check:deps`, `check:licenses`, `deps:inventory -- --check`, `schemas:build`, `l10n:check`, `dogfood:issues`, `eval:spec`, `eval:prompts -- --diff`, `eval:edit -- --gate` | Before every push. A task is done only after it passes |
| `npm run check:full` | `check`, then `test:webviews`, and `build:ide` + `verify:ide` when `build/` (the patch set, `product.json`, the Code-OSS pin), `extensions/mermaide/package.json`, a bundler (`core/build.mjs`, `extensions/mermaide/build.mjs`), chat host or webview sources, the webview protocol, terminal UI sources, or the Landlock helper (`core/packages/sandbox/native/`) changed against `origin/main`. macOS only: nothing runs in Docker | Before a push to `main`, and for platform-sensitive changes (paths, file modes, processes and signals, the sandbox, keychains, line endings, the IDE build or its patches) |
| `npm run check:apis` | Build public SDKs, verify the declaration/deprecation record, and compile/run packed ESM and CommonJS consumers outside the workspace | While changing the Extension APIs, and on every release through `check` |
| `npm run check:linux` | The whole Core suite on Linux in Docker (`node:24.21.0-bookworm` with bubblewrap; a copy of the repo with its own `npm ci`, so your `node_modules` stay put): arm64, then x86_64 under Rosetta | Optional, for Linux evidence (Platform backlog) |
| `npm run check:windows` | `npm ci` and `npm run check` for the commit at HEAD, in a Windows 11 arm64 VM in UTM over SSH (set up once with [docs/windows-vm.md](docs/windows-vm.md)). Refuses uncommitted changes; killed after 45 minutes | Optional, for Windows evidence (Platform backlog) |

On a busy host, set `MERMAIDE_CHECK_WORKERS=3` for `check` or `check:full` to reduce Core test concurrency. Values 1–6 are accepted; the default stays six. Every check, test assertion, and timeout remains unchanged. This setting does not change the Docker suites.

`check`, `check:full`, and `check:linux` stop at the first failing step and print a table of each step's result and time. `--keep-going` runs every step. `check:full` also takes `--ide` (always build the IDE) and `--no-ide` (never); `check:linux` takes `--no-x64` (skip the x86_64 run). `check:linux` fails when Docker isn't running rather than skipping it.

On an Apple silicon Mac, `check:linux` runs the Core suite a second time as Linux x86_64 (`--platform linux/amd64`) under Docker Desktop's Rosetta, in a container named `mermaide-check-amd64-<pid>` that's killed after 30 minutes. It's skipped, with the reason, when Rosetta isn't on (Docker Desktop > Settings > General > "Use Rosetta for x86_64/amd64 emulation on Apple Silicon"), since QEMU is far too slow; `MERMAIDE_REQUIRE_X64=1` makes that a failure. Rosetta can't install a seccomp filter or pass Landlock's system calls through, and a signal there can stop `@parcel/watcher`, so the tests that need those skip there with reasons that say so (`core/packages/sandbox/test/support/rosetta.ts`); the arm64 run covers them.

**Your keychain stays out of it.** Every step runs with `MERMAIDE_TEST=1` and `MERMAIDE_KEYCHAIN=memory`, so any Core it starts keeps secrets in memory, and `verify:ide` also starts the app with `--use-inmemory-secretstorage --use-mock-keychain`. The summary counts attempts to load the OS keychain (`MERMAIDE_KEYCHAIN_PROBE`), and the run fails if there was one. In Docker, the OS-keychain tests run against GNOME Keyring inside the container, and stay skipped if it doesn't start there. On your own machine they run only by hand (`npm run test:os-keychain`, which prompts on macOS).

**The pre-push hook.** `npm install` (its `prepare` script) sets `core.hooksPath` to `.githooks`, so `.githooks/pre-push` runs on every push. It checks that every pushed commit is signed off, then runs `npm run check`, or `npm run check:full` when the push updates `main`. Both are macOS runs; the hook never starts Docker or the VM. Agents may skip it only when the user explicitly authorizes that exception. `SKIP_CHECKS=1 git push` or `git push --no-verify` bypasses both verification and the DCO check; record the authorization and reason in the task. Kiro agents get the same rules from `.kiro/steering/verification.md`, and `.kiro/hooks/check-on-stop.json` runs `npm run check` when an agent stops.

**GitHub Actions.** The four existing workflows remain manual until v1 or until Actions has budget. The approved exceptions are `acp-conformance.yml`, for a credential-free nightly Kiro handshake, and `security-scenarios.yml`: its configuration runs the credential-free security suite on relevant PRs and nightly across current role presets. Remote execution requires publication and observed runs. Verification is local: `npm run check` and `npm run check:full` on macOS, and optionally `npm run check:linux` and `npm run check:windows`. The workflows keep `workflow_dispatch`, so they can still be run by hand from the Actions tab (or `gh workflow run ci.yml --ref <branch>`) when billing allows.

## What the checks cover

| Check | Command | Fails when |
|---|---|---|
| DCO | `npm run check:dco -- <base>..<head>` | A commit has no `Signed-off-by` trailer that matches its author |
| Licenses | `npm run check:licenses` | A dependency's license is on the denylist, or it has no license |
| Bundled notices | `npm run build:core`, `npm run build:extension`, `npm run package:ide` | A bundled package lacks its original license text, a notice artifact is stale, or release packaging encounters an unreviewed native binary |
| Dependency policy | `npm run check:deps` | A direct dependency isn't an exact, stable pin, is younger than the age rule (30-day release line, 60-day major), is deprecated, or comes from an archived repository, or a pre-release transitive dependency has no justification |
| Dependency inventory | `npm run deps:inventory -- --check` | `docs/dependencies.md` is out of date. Run `npm run deps:inventory` to regenerate it |
| Vulnerabilities | `npm audit --audit-level=moderate`, OSV-Scanner | A known vulnerability of moderate severity or higher. These run in the security and CI workflows, by hand |
| Script tests | `npm test` | A test in `scripts/` fails |
| Edit application | `npm run eval:edit -- --gate` | A fixed case fails, the first-pass rate decreases, or the corpus differs from the reviewed baseline. See [baseline review and provenance](evals/edit/README.md) |

## Rules for every change

- **Licenses.** Don't copy code from GPL, AGPL, LGPL, SSPL, Elastic License, FSL, BUSL, or non-commercial projects. GPL and AGPL tools may only run as separate, unmodified processes that the user installs.
- **Ported code.** Code ported from another project keeps its license header and gets an entry in `core/PORTED.md` (source repository, commit, and license), and it comes with our own tests.

The [notice artifact reference](docs/third-party-notices.md) describes generated files, reviewed upstream fallback texts, payload checks, and the native source builds and binary review records. License generation runs offline. Dependency updates that invalidate a fallback or binary review require new source evidence and reviewed hashes.
- **Dependencies.** Pin exact versions from stable release channels only. See Requirement 46 in the spec.
- **Training data.** Don't use Kiro, or any product whose terms forbid it, to generate training data, extract prompts, or copy its behavior. Requirement 53 governs training permissions. Review current provider terms and the model's catalog permissions before proposing training work.
- **Secrets.** Never commit keys, tokens, or `.env` files. Provider keys belong in the OS keychain. `.env.example` lists the environment variables Mermaide reads, with empty values; nothing loads a `.env` file.

## Change the specs and docs

Keep requirement IDs and task IDs stable. Update requirements, design, and task references together when behavior changes. A task link means planned coverage; it does not prove that a criterion passes. Keep historical verification notes distinct from current results.

Keep the main documents in sync with the feature guide you change:

| Document | Update when |
|---|---|
| [README](README.md) | Source setup or the project overview changes |
| [Documentation index](docs/README.md) | A guide is added, renamed or moved |
| [Architecture](docs/architecture.md) | Component ownership, trust boundaries or data flow changes |
| [Spec workflow](docs/spec-workflow.md) | Approval, execution or evidence rules change |
| [Development status](docs/status.md) | Delivery state, release blockers or recorded verification scope changes |

Check diagram labels against the current code and preview Mermaid diagrams after editing them. Keep historical plans tied to their original scope; put current instructions in the linked guides.

For spec edits, run:

```sh
npm run eval:spec
npm run eval:spec -- --strict
```

The first command checks the fixtures and reports findings in the project spec without failing on those findings. Strict mode fails when the project spec has any findings. Do not call a non-strict success a clean lint result. Keep strict evaluation clean. When splitting criteria, preserve their obligations and priorities, append IDs, and update design/task references. The [criterion split map](.kiro/specs/mermaide-ide/criterion-migration.md) records the existing migration; do not remove obligations to silence the linter.

Run `npm run check` before calling documentation work complete. Use `check:full` when the change also touches platform-sensitive implementation. The repository has no standalone `lint` or `format` script; the checks in the table above are the configured checks. Do not add a formatter dependency as part of a prose edit.

Link to tracked documents and verify local links. Describe planned features as planned. Keep generated files such as `docs/dependencies.md` under their generator, and keep historical audit reports and test fixtures tied to their original revisions.

Local macOS completion does not establish release readiness. M7 still needs its signing, platform, security, performance, and dogfood evidence. See the [release blockers in tasks.md](.kiro/specs/mermaide-ide/tasks.md#release-blockers-and-priority-conflicts).

## Where things live

The spec is in `.kiro/specs/mermaide-ide/`: `requirements.md`, `design.md`, and `tasks.md`. Each task names the requirements it satisfies. Reference them in your pull request description.
