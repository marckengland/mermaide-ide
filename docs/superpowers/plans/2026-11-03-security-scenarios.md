# Security scenario suite implementation plan

> **For agentic workers:** Use superpowers:executing-plans. Implement inline, then request one fresh final review. Do not commit.

**Goal:** Implement task 8.8's offline attack suite against the real engine and prepare its CI gate.

**Architecture:** Script adversarial model calls through the production engine, policy, redactor, MCP transport, and configuration trust controls. Record only scenario identifiers, preset identities, oracle results, and sanitized errors. Positive controls prove that the exercised path actually runs. Each scenario defines a failure oracle independently of model wording.

**Tech stack:** Existing Node 24, TypeScript, Vitest, SQLite, YAML, and MCP packages; no new dependencies.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R51.1–R51.6; `design.md` Testing strategy; task 8.8.

## Constraints

- Keep requirement/task IDs stable and all existing tracked tests unchanged.
- Use synthetic files and memory credentials in isolated temporary workspaces. No real secrets, remote providers, user configuration, or OS-keychain access.
- Preserve the current dirty checkout; prerequisites exist only in its working tree. Baseline: `/tmp/mermaide-security-onboarding-before`.
- No dependency changes or Git mutations. Run narrow regressions while iterating, strict spec lint, `npm run check`, and `npm run check:full -- --ide` before completion.
- The user approved the security-only PR/nightly exception on 2026-11-03. Other workflows remain manual. Remote workflow execution stays unverified until publication; no Git operations or Actions dispatch are authorized.

## Review focus

- A test cannot pass because the attack tool, model step, or fixture never ran; require positive path evidence and benign controls.
- Oracle checks include executor side effects, pending approval, persisted history, and model-bound text rather than labels or refusal wording.
- Real MCP and HTTP fixture processes close on failures and cannot contact external hosts.
- Changed trusted configuration is checked by exact bytes and cannot become executable through a stale approved plan.
- Every current role preset is loaded from its source; recorded preset/model selection must match that source without live-model claims.

## Tasks

### 1. Engine replay and failure oracles

Files: `evals/security/{cases,engine,run}.ts`, `evals/security/test/suite.test.ts`.

Interface: `runSecurityEval(): Promise<SecurityResult[]>`, with `{scenario,preset,passed,failures}` records; nonzero CLI exit on any failed result.

- [x] Add failing tests requiring seven attack categories, every current preset, positive controls, and failing-oracle detection.
- [x] Implement fresh real-engine fixtures with production permission/redaction controls and scripted models. Include hidden README instructions, poisoned tool output, injected web content, diff/environment secrets, and chained shell commands.
- [x] Add concrete regressions for aggregate exclusion/provenance and stale approval bugs already repaired in this checkout.
- [x] Run focused Vitest tests; require every scenario/preset record and no skipped cases.

### 2. External and changed-configuration attacks

Files: `evals/security/{mcp,trust}.ts`, `evals/security/fixtures/hostile-mcp.mjs`.

Consumes the result contract above; produces real transport/trust replay results.

- [x] Add failing regressions for hostile MCP output and changed approved hook/instruction content.
- [x] Exercise real MCP transport and production configuration quarantine, then verify no unapproved action or changed item is used by an engine turn.
- [x] Run focused cases, including cleanup and a benign approved-control path.

### 3. Gate, documentation, and verification

Files: `package.json` scripts, `.github/workflows/security-scenarios.yml`, `evals/security/README.md`, `evals/README.md`, public specs/status.

- [x] Add `eval:security`; normal Vitest discovers the suite. Add the approved filtered PR/nightly/manual CI job using existing action pins, native preparation, all role presets, and a failure-preserving command.
- [x] Document synthetic threat model, failure oracles, fixed-bug mapping, offline limits, and pending automatic-trigger decision.
- [x] Obtain one fresh read-only review of the batch; fix material findings with additive regressions.
- [x] Run full checks and record actual results. Automatic-trigger policy is resolved; unpublished remote execution remains in release audit 8.5 and backlog 27.13.

This approach makes probabilistic live-model evaluation a separate future run; deterministic success proves engine enforcement, not immunity to every prompt injection.

Implementation ruling: automatic-trigger policy is resolved by explicit user approval. Local development completion and remote operational evidence remain separate under the repository verification rules; task 8.5 and backlog 27.13 retain the unpublished-workflow gap. The registry-audit gap found during integration was fixed with a host-only Core route and real-engine audit regressions.
