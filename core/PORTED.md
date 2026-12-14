# Ported code

Every file in `core/` that contains code ported from another project is listed here. `npm run check:ported` checks this locally and is included in `npm run check` (design.md, "Best-of map").

Rules for a ported file:

1. Its header keeps the original copyright line and has an `SPDX-License-Identifier` line for the original license.
2. Its header has a `Ported from: <owner>/<repo>@<commit> <path>` line, and says what was changed.
3. It has a row in the table below with the same repository, commit, and license.
4. It comes with our own tests.

Only MIT and Apache-2.0 sources are allowed. The upstream license text (and NOTICE, if it has one) is kept in `core/licenses/`, and Apache-2.0 NOTICE text that applies to the ported code is repeated in the repository's `NOTICE` file.

| File | Source | Commit | Original path | License | Best-of area |
|---|---|---|---|---|---|
| `packages/acp/src/sessions.ts` | `anomalyco/opencode` | `b471c2b4495747353af768fbf2e0790c9d820ce2` | `packages/opencode/src/acp/session.ts` | MIT | A8 |
| `packages/engine/src/turn/recovery-ladder.ts` | `cline/cline` | `29896ec7fa8e2dd98805b56c2dae987d59fc9baa` | `sdk/packages/agents/src/agent-runtime.ts` | Apache-2.0 | A1 |
| `packages/engine/src/turn/tool-runtime.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/core/src/tools/parallel.rs` | Apache-2.0 | A1 |
| `packages/engine/src/turn/history-repair.ts` | `Hmbown/Codewhale` | `5765d80278f7184d187fa6682ba96b403a006523` | `crates/runtime/src/tool_history_repair.rs` | MIT | A10 |
| `packages/engine/test/history-repair.test.ts` | `Hmbown/Codewhale` | `5765d80278f7184d187fa6682ba96b403a006523` | `crates/runtime/src/tool_history_repair.rs` | MIT | A10 |
| `packages/providers/src/quirks.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/src/provider/transform.ts` | MIT | A2 |
| `packages/providers/test/quirks.test.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/test/provider/transform.test.ts` | MIT | A2 |
| `packages/providers/src/host-rules.ts` | `openinterpreter/openinterpreter` | `89e7a862435645cfe0209ab4e18199c832629261` | `codex-rs/chat-wire-compat/src/client.rs` | Apache-2.0 | A2 |
| `packages/providers/test/host-rules.test.ts` | `openinterpreter/openinterpreter` | `89e7a862435645cfe0209ab4e18199c832629261` | `codex-rs/chat-wire-compat/src/client.rs` | Apache-2.0 | A2 |
| `packages/providers/src/tool-shim.ts` | `block/goose` | `04ed836c8cde23e540cc77d256992e00be99298b` | `crates/goose/src/providers/toolshim.rs` | Apache-2.0 | A2 |
| `packages/providers/test/tool-shim.test.ts` | `block/goose` | `04ed836c8cde23e540cc77d256992e00be99298b` | `crates/goose/src/providers/toolshim.rs` | Apache-2.0 | A2 |
| `packages/engine/src/goal/loop-detection.ts` | `google-gemini/gemini-cli` | `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18` | `packages/core/src/services/loopDetectionService.ts` | Apache-2.0 | A1 |
| `packages/engine/test/loop-detection.test.ts` | `google-gemini/gemini-cli` | `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18` | `packages/core/src/services/loopDetectionService.test.ts` | Apache-2.0 | A1 |
| `packages/snapshot/src/snapshot.ts` | `sst/opencode` | `b471c2b4495747353af768fbf2e0790c9d820ce2` | `packages/opencode/src/snapshot/index.ts` | MIT | A6 |
| `packages/snapshot/test/snapshot.test.ts` | `sst/opencode` | `b471c2b4495747353af768fbf2e0790c9d820ce2` | `packages/opencode/test/snapshot/snapshot.test.ts` | MIT | A6 |
| `packages/policy/src/wildcard.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/src/util/wildcard.ts` | MIT | A5 |
| `packages/policy/test/wildcard.test.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/test/util/wildcard.test.ts` | MIT | A5 |
| `packages/policy/src/arity.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/src/permission/arity.ts` | MIT | A5 |
| `packages/policy/test/arity.test.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/test/permission/arity.test.ts` | MIT | A5 |
| `packages/policy/src/hierarchy.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/src/kilocode/bash-hierarchy.ts` | MIT | A5 |
| `packages/policy/test/hierarchy.test.ts` | `Kilo-Org/kilocode` | `7d977bce994af36f0edf752cb53e3aefc7aeb214` | `packages/opencode/test/kilocode/bash-hierarchy.test.ts` | MIT | A5 |
| `packages/policy/src/prefix-rule.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/execpolicy/src/rule.rs` | Apache-2.0 | A5 |
| `packages/policy/test/prefix-rule.test.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/execpolicy/tests/basic.rs` | Apache-2.0 | A5 |
| `packages/policy/src/command-safety.ts` | `google-gemini/gemini-cli` | `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18` | `packages/core/src/sandbox/utils/commandSafety.ts` | Apache-2.0 | A5 |
| `packages/policy/test/command-safety.test.ts` | `google-gemini/gemini-cli` | `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18` | `packages/core/src/sandbox/utils/commandSafety.test.ts` | Apache-2.0 | A5 |
| `packages/policy/src/deny-match.ts` | `Hmbown/Codewhale` | `5765d80278f7184d187fa6682ba96b403a006523` | `crates/execpolicy/src/lib.rs` | MIT | A5 |
| `packages/policy/src/unwrap.ts` | `Hmbown/Codewhale` | `5765d80278f7184d187fa6682ba96b403a006523` | `crates/execpolicy/src/command_safety.rs` | MIT | A5 |
| `packages/policy/test/authorization-order.test.ts` | `Hmbown/Codewhale` | `5765d80278f7184d187fa6682ba96b403a006523` | `crates/execpolicy/tests/authorization_order.rs` | MIT | A5 |
| `packages/policy/test/redirection-policy.test.ts` | `Hmbown/Codewhale` | `5765d80278f7184d187fa6682ba96b403a006523` | `crates/execpolicy/tests/redirection_policy.rs` | MIT | A5 |
| `packages/policy/src/gitleaks-rules.ts` | `gitleaks/gitleaks` | `83d9cd684c87d95d656c1458ef04895a7f1cbd8e` | `config/gitleaks.toml` | MIT | A14 |
| `packages/policy/src/redact.ts` | `gitleaks/gitleaks` | `83d9cd684c87d95d656c1458ef04895a7f1cbd8e` | `detect/detect.go` | MIT | A14 |
| `packages/policy/test/gitleaks-rules.test.ts` | `gitleaks/gitleaks` | `83d9cd684c87d95d656c1458ef04895a7f1cbd8e` | `cmd/generate/config/rules` | MIT | A14 |
| `packages/policy/src/untrusted.ts` | `google-gemini/gemini-cli` | `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18` | `packages/core/src/utils/untrustedContextTracker.ts` | Apache-2.0 | A14 |
| `packages/policy/test/untrusted.test.ts` | `google-gemini/gemini-cli` | `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18` | `packages/core/src/utils/untrustedContextTracker.test.ts` | Apache-2.0 | A14 |
| `packages/sandbox/src/seatbelt-policies.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/sandboxing/src/seatbelt_base_policy.sbpl` | Apache-2.0 | A5 |
| `packages/sandbox/src/seatbelt.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/sandboxing/src/seatbelt.rs` | Apache-2.0 | A5 |
| `packages/sandbox/src/bwrap.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/linux-sandbox/src/bwrap.rs` | Apache-2.0 | A5 |
| `packages/sandbox/src/seccomp.ts` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/linux-sandbox/src/landlock.rs` | Apache-2.0 | A5 |
| `packages/sandbox/native/landlock-helper.c` | `openai/codex` | `e72da2b53805894878023d01949a25a082e0a5cb` | `codex-rs/linux-sandbox/src/landlock.rs` | Apache-2.0 | A5 |

Semantics taken without copying code (so no header is needed), recorded here for credit:
- Codewhale's snapshot repo and Cline's checkpoint restore (A6): a safety snapshot before every restore, so a rewind can be undone, and a restore that rolls back when a file can't be restored. Implemented in `packages/engine/src/review/changes.ts`.

- Codewhale `crates/tui/src/runtime_threads.rs` at the commit above: restart recovery (queued and in-progress work is normalized before new work starts, the "Interrupted by process restart" reason), operation-key validation rules (non-empty, at most 128 UTF-8 bytes, no surrounding whitespace, no control characters), and approval ids minted at random, never from a provider's tool-call id. Implemented in `packages/engine/src/turn/turn-engine.ts` and `packages/protocol/src/schemas.ts`.
- Permission policy (A5), implemented in `packages/policy/src/policy.ts`, `rules.ts`, `shell.ts`, and `floors.ts`: Codewhale's authorization order (`docs/AUTHORIZATION_ORDER.md` at the commit above: hard floors and deny rules first, then typed rules, then later layers that can only tighten; deny rules checked against every command in a chain; an allow never covers a chain). Gemini CLI's `PolicyEngine` (`packages/core/src/policy/policy-engine.ts` and `config.ts` at the commit above): priority tiers by source (here built-in < workspace < user), the recursive per-segment shell check with `bash -c` unwrapped, and the heuristics where a known-safe command upgrades an ask to allow and a dangerous one forces an ask. Kilo's `evaluate` (`packages/core/src/permission.ts`, last matching rule wins) and its tree-sitter shell scan (`packages/opencode/src/tool/shell.ts`: sub-commands, dynamic expansion as not cacheable, paths outside the project as `external_directory`). Codex's `amend.rs` "approve and remember", as "Always allow" appending to permissions.yaml (`packages/policy/src/rules-file.ts`).
- Secrets and untrusted content (A14): Gemini CLI's "Untrusted Data" rule in its base prompt (`packages/core/src/prompts/snippets.ts` at `2fe7c2d3f065dc40ad573d50b2091116f8a4aa18`: tool and MCP output arrives in `<untrusted_context>` tags and is treated as data), reworded as Mermaide's `SAFETY_PROMPT` in `packages/engine/src/agents.ts`. The gitleaks samples in `packages/policy/test/fixtures/gitleaks-samples.json.gz` are data captured from gitleaks v8.30.1 (`83d9cd684c87d95d656c1458ef04895a7f1cbd8e`, MIT; see the fixtures README).
- Tools and processes (A7, A9, A13, task 3.9), written for Mermaide without copying code: Codex's unified exec semantics for the shell tool (`packages/tools/src/shell.ts`): a head-and-tail output buffer, environment filtering by name (`*KEY*`, `*SECRET*`, `*TOKEN*`, and `LD_*`, `DYLD_*`, `NODE_OPTIONS`), killing the process group, and exit codes 124 for a timeout and 128+n for signal n. Kilo's `task` tool (`packages/engine/src/subagent.ts`): a child session per call with its own context, the final message as the result, and a depth limit. opencode's `todowrite` (`packages/engine/src/todo.ts`): the whole list is replaced on each call. Kilo's LSP client (`packages/lsp/src/client.ts`, `service.ts`): a registry of servers by extension, started on first use, and a wait for the file's next diagnostics.
- Prompt library (R18, task 5.2): every module in `prompts/` is original Apache-2.0 text written for Mermaide; nothing was ported, and no module copies text from another project. The spec workflow prompts' document formats follow Kiro's spec folders (this repository's `.kiro/specs/mermaide-ide`), and a few of their checks (prioritized, independently testable stories; explicit assumptions; measurable criteria; checkpoints and tests with their code) are ideas also in github/spec-kit's templates (MIT, `templates/` at `68b94af0079b48071a6596568190997836e1290e`), credited in the modules' `source` headers. Those templates are vendored unmodified as test data, with their license, in `evals/spec/fixtures/spec-kit/`.
