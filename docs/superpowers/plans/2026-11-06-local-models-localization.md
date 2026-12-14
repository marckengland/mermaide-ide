# Task 15.5: localization and local-model recommendations

> **For agentic workers:** Use superpowers:executing-plans for inline implementation. Preserve the dirty checkout. Do not commit, publish, change dependencies, or correct wrong tests without the user's approval.

**Goal:** Complete R40.1/R40.2/R40.4/R40.5 and R12.8/R12.10–R12.13 through the existing catalog, onboarding and Code-OSS localization paths.

**Architecture:** Core detects its own hardware, computes conservative catalog fit and speed estimates, and stores bounded local calibration records keyed by hardware/runtime/model/quantization/context identity. Native onboarding offers recommendations and an explicitly confirmed benchmark of an already-installed loopback runtime. English remains the shipped language; native and webview strings share community bundles and the Code-OSS display language.

**Tech stack:** Existing TypeScript, Node OS/process APIs, Zod, Core Egress, vscode.l10n and @vscode/l10n. No new dependencies or model downloads.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md`, design sections Local-model measurement provenance, Localization and Smaller additions; task15.5.

## Constraints and tradeoffs

- Speed labels are measured here, measured on matching hardware, calibrated estimate, formula estimate or unknown. Decode tokens/second and time to first token are separate.
- Missing hardware or runtime facts stay unknown. OOM and failed runs never establish measured fit. Memory estimates state weight, context/KV and runtime-reserve assumptions.
- Benchmarks require explicit confirmation, bound generation and response size/time, send only a fixed synthetic prompt, persist metrics only, and never download models or upload results.
- Native local-runtime requests use authenticated catalog provider configuration and Core Egress. Only literal loopback Ollama and LM Studio endpoints are eligible; redirects and cloud-backed models are refused.
- llmfit informs the scoring/provenance design; no source port or Rust process is included. Official Ollama and LM Studio APIs supply installed-model identity and generation metrics.
- Reuse Code-OSS localization. A narrowly scoped built-in Mermaide fallback reads embedded community bundles if a language pack has no Mermaide translation. This requires maintaining one upstream patch.
- Exact memory and network boundaries make unsupported runtimes and resource-heavy models harder to recommend. Broader hardware/runtime support needs its own evidence.

## Review focus

1. A changed runtime/model or hardware identity must invalidate measured-here evidence, including changes during a benchmark.
2. Cloud or redirected endpoints and ambient credentials must never turn a local benchmark into paid remote inference.
3. Unknown GPU memory, low available RAM, OOM and cancellation must not yield successful runnable claims.
4. Missing, malformed or stale translations must fall back safely, preserve placeholders and never inject executable webview content.
5. Built-in localization, manifest labels and webviews must follow the same display language in the packaged IDE.

## Task 1: hardware, catalog fit and provenance

Files: catalog `schema.ts`, new `local-models.ts` and tests; providers new `hardware.ts` and tests; catalog model YAML; models JSON schema.

Interfaces: catalog produces local-model metadata and pure `recommendLocalModels` over hardware, context, runtime and optional measurements. Hardware detection produces bounded CPU/RAM/GPU/VRAM/unified-memory facts plus a stable identity that excludes fluctuating available memory.

- [x] Write failing CPU-only, discrete GPU, unified memory, unsupported, insufficient-memory and context-boundary tests.
- [x] Test all five speed provenance labels, distinct missing TTFT, and identity invalidation.
- [x] Implement conservative fit/memory calculations, explicit formula assumptions, metadata validation and bounded platform probes with unknown fallbacks.
- [x] Add source-attributed local catalog metadata. Verify schema/catalog generation and narrow tests.

## Task 2: reviewed local calibration and API

Files: protocol new `local-models.ts` and routes; providers new `local-models.ts`/`local-runtime.ts` and tests; CLI wiring; server handlers and route tests.

Interfaces: `LocalModelsPort.recommend(request)` and `.benchmark(request)` back authenticated `POST /local-models/recommendations` and `POST /local-models/benchmark`. Inputs select catalog provider, model, quantization, context and backend; benchmark adds explicit consent and source identity. Responses contain hardware, assumptions, fit, speed provenance and metrics, never prompts or credentials.

- [x] Observe failing tests for zero inference on inspection, installed-only admission, cloud/redirect denial, bounded requests, OOM/error/cancellation, and configuration changes before/after generation.
- [x] Implement Ollama and LM Studio native metadata and bounded synthetic inference through Egress. Preserve unknown metrics, validate actual quantization/context, and reject stale identities.
- [x] Persist at most256 versioned metrics records atomically in Core's private data, with no raw output. Test restart, changed identity and failed latest run.
- [x] Wire authenticated Core routes; test schema validation and unavailable services with local fake peers.

## Task 3: native recommendations and onboarding

Files: extension new `local-models/ui.ts` and tests; onboarding provider actions; extension registration and command contribution.

Interfaces: a native command uses the two Core routes, presents fit/quantization/context/backend/memory/speed assumptions, and offers a separately confirmed benchmark. Onboarding invokes that same command for local providers.

- [x] Test that opening recommendations generates nothing and cancellation changes no settings or model selection.
- [x] Test explicit benchmark confirmation, stale replies, invalid context, insufficient fit, and visible failed/unknown results.
- [x] Implement using existing quick picks, read-only previews, trust checks and localized strings. No automatic runtime launch or model installation.

## Task 4: localization shipping and contribution path

Files: l10n exporter/validation, extension manifest and `package.nls.json`, webview localization, scoped Code-OSS patch, translation guide and tests.

Interfaces: `l10n:check` validates English source/export freshness, manifest references and community bundle placeholder integrity. Code-OSS supplies native bundle selection; the host safely serializes that same bundle for webviews.

- [x] Add failing manifest/community-bundle validation tests and audit literal JSX/native UI messages.
- [x] Externalize manifest labels and remaining owned UI literals without translating protocol IDs, model output or user content.
- [x] Add the built-in Mermaide bundle fallback, with native source tests. Test valid non-English bundle, absent/malformed bundle and literal script-like translations.
- [x] Document translation files, display-language selection, placeholders, review and English fallback.

## Task 5: integrated verification and completion

Files: new packaged smoke helper and `verify-build.mjs`, relevant browser/native fixtures, public docs, design and task status.

- [x] Exercise fake loopback runtime metadata and explicit calibration in real Core and packaged onboarding/command UI; assert zero cloud-provider calls and no model download.
- [x] Verify a language pack and embedded community bundle in an isolated packaged profile, including native labels and translated webview content.
- [x] Run narrow tests, one fresh whole-phase review and one regression fix pass. Existing wrong tests still require user approval.
- [x] Run `npm run check` and `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide`, inspect every result and keychain guard.
- [x] Update the guide/design/status and task15.5 only after observed success. Run strict spec and relevant doc validation. Record Linux/Windows, live local-model quality, manual assistive-technology and real OS-keychain limits honestly.

## Completion evidence

Verified on macOS (local), Node 24.21.0, on 2026-11-06. The final full gate passed in 11m 35s, including the IDE build, packaged local-model inspection/refusal, real French language-pack restart and zero provider requests during that restart. The post-documentation `npm run check` passed in 4m 13s. Both runs passed 3,659 Core tests across 623 files, with 15 existing skips, and 160 script tests. OS keychain loads were zero. Strict spec evaluation preserves all 509 criteria and 179 task IDs; all 142 checked local document links resolve.

The single independent review returned five material findings; each has regression coverage and a fix. Routine test corrections preserve behavioral assertions and timeouts. Existing upstream build-package audit advisories remain. Linux, Windows, real-model performance and manual assistive-technology/translation quality remain unverified. No project dependencies, paid calls, model downloads or Git publication were added. The recovery snapshot remains local until integration is authorized.
