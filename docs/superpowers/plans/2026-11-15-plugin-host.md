# Plugin host implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline. Use TDD for each implementation step and one fresh final review. No project Git publication.

**Goal:** Implement task 20.2 and the host portions of R45.5, R45.11, R45.12 and R45.13.

**Architecture:** Core owns verified package reviews, approved capability scopes and a bounded JSON-RPC subprocess for each plugin invocation. Node permission flags and a restrictive OS profile deny direct workspace access and child execution. Workspace operations and named secrets use a Core broker; text fetches cross JSON-RPC to a Core-owned Egress proxy whose permits end with the invocation. Core tool registration retains policy, hooks, checkpoints, redaction and review.

**Tech stack:** Existing Node 24.21, Zod, package verification, Sandbox, Egress, PolicyEngine, native tools, hooks and attention. No new dependencies.

**Spec:** `.kiro/specs/mermaide-ide/{requirements,design,decisions,tasks}.md`, task 20.2. Public SDK publication remains 20.3; registry automation remains 20.4; installation and Marketplace UI remain 20.5.

## Global constraints

- Preserve all earlier uncommitted work using a private phase baseline. Keep requirement/task IDs stable. Do not commit, push, open a PR, merge, change dependencies, use real credentials or make paid model calls.
- Continue inline under the user's standing request to decide routine details and finish. Do not repeat design/worktree/fixture permission questions already waived. Keep the execution ledger local.
- Node's permission model is defense in depth, not malicious-code containment. Require the OS sandbox. Implement and verify restrictive plugin profiles on macOS; refuse unsupported mechanisms rather than run without those restrictions. Existing ordinary sandbox profiles stay unchanged.
- Require independent publisher and marketplace trust plus exact-content capability review before plugin code runs. Review plans are bounded, expire, and cannot authorize a changed artifact or an update's added capabilities.
- Plugin code reads its immutable package through Node permissions. It cannot directly read/write the workspace, obtain Core credentials, spawn children, use native addons, workers, inspector or WASI. Plugin filesystem, shell and secret requests use Core mediation and declared scopes.
- Use a fresh process for each invocation, at most one for each plugin. This prevents background activity between calls; persistent plugin state uses the declared private data scope. No interrupted invocation is automatically replayed.
- Bound loaded plugins at four, tools per plugin at sixteen, JSON-RPC frames at 1 MiB, requests at 64 per invocation, cumulative RPC output at 8 MiB, startup at 5 seconds, workers at 25 seconds and the outer Core tool at 30 seconds. Use a 128 MiB JS heap limit; do not call that an OS-wide native-allocation limit.
- Secrets resolve only declared non-reserved names. Register values with the redactor before sending them to the child. Do not retain raw plugin diagnostics or unredacted broker results.
- Capability review data is a host API prerequisite for the future Marketplace UI. No production registry keys, installer or published SDK are invented in this task.

## Review focus

1. A plugin or native Node builtin bypasses the Node flags: OS policy must still deny workspace/Core data, arbitrary execution and direct network access.
2. An old, duplicate, forged or late RPC request crosses invocation/plugin ownership, repeats an operation, or gets a result after cancellation.
3. A path alias, symlink, changed package or stale policy turns an approved capability into broader filesystem or network access.
4. Nested plugin operations bypass policy, read-only agents, hooks, checkpoints, output redaction or explicit attention decisions.
5. Startup, shutdown, flooding, crashes or an update leave a worker, proxy tunnel, pending attention card or old capability live.

## Task 1: Restrictive process profiles and revocable proxy permits

**Files:** `sandbox/src/{profile,seatbelt,sandbox}.ts`, `egress/src/proxy.ts`; focused tests in both packages.

**Interfaces:** Optional `SandboxProfile.restricted` supplies readable paths and permitted executable paths. Such profiles require the verified macOS mechanism. Optional `WrapOptions.networkPermit` and proxy `permit` callbacks return an invocation AbortSignal or null. The proxy rechecks the permit before connecting and destroys its sockets when the signal aborts. Defaults retain existing behavior.

- [x] Write and observe failing tests for restricted reads/execution, unsupported-mechanism refusal, pre-network permission denial, aborted permit and revocation of established connections.
- [x] Implement the optional restrictions without widening ordinary profiles. Run real Node processes under Seatbelt, including a native-builtin read attempt and a direct-connection attempt.
- [x] Run `npm run test:core -- --maxWorkers=1 core/packages/sandbox/test/plugin-profile.test.ts core/packages/egress/test/plugin-permit.test.ts` and existing sandbox/proxy tests. Expected: all pass; no forbidden file/network effects.

## Task 2: Verified reviews, capability scopes and JSON-RPC host

**Files:** New `cli/src/plugins/{capabilities,package,worker,host,network,runtime}.ts` and tests under `cli/test/plugins/`.

**Interfaces:** `PluginRuntime.review(bytes, trust)` returns an expiring review with exact digest, capabilities and update differences. `load(reviewId, confirmedDigest)` returns registered Core Tool objects after approval and bounded metadata discovery. `tools()`, `unload(id)`, `invalidate()` and `close()` own their resources. `PluginCapabilities` checks host-derived actions and network destinations. `PluginHost.invoke(tool,args,context)` owns a single fresh child, serial broker requests and all cleanup. The internal worker loads `export const tools = [{name,description,inputSchema,run}]` or the equivalent default export and supplies `api.callTool(name,args)` and `api.secret(name)`.

- [x] Write RED cases for unsigned/publisher-only input, wrong keys, stale/expired review, update escalation, changed source bytes, unsafe scope paths, reserved secret names and shell commands outside the declaration.
- [x] Implement private immutable materialization and scope checks using the existing signed package format. Package code cannot run during review.
- [x] Write RED subprocess cases for a real plugin result, exact declared Core requests, raw workspace/child/network denial, malformed/duplicate/stale RPC, startup/crash/flood/timeouts and cancellation. Observe actual files, responses and process exit; do not assert mock existence.
- [x] Implement strict framed JSON-RPC and the self-contained worker with filtered environment, fixed flags, lifecycle limits and no retry of an uncertain invocation.
- [x] Run `npm run test:core -- --maxWorkers=1 core/packages/cli/test/plugins`. Expected: allowed operations produce exact results; denied operations have zero effects and workers/proxies close.

## Task 3: Core broker and runtime integration

**Files:** New `cli/src/plugins/{broker,index}.ts`; modify `cli/src/serve.ts`, `core/build.mjs` and `build/scripts/bundle-core.mjs`. Add `cli/test/plugins/core.test.ts` and bundled-entry tests.

**Interfaces:** A host-owned prepared operation contains native Tool, arguments and host-derived permission actions. Runtime checks those actions against capabilities before and after admission. The Core broker uses current agent layers, policy, exclusions, hooks, one-time attention and native tools. The outer plugin Tool has a conservative host-derived effect, so Core checkpoints and review remain active. Shell execution uses a restricted profile and declared secret resolver. The normal daemon/Core exposes an idle `RunningCore.plugins` service and includes its stable tool list in `toolSource`; diagnostics and CI do not enable it. A production `plugin-host.mjs` module exports the runtime for embedding and packaged verification; public npm APIs remain task 20.3.

- [x] Write RED real-Core tests for read/write, denied scopes, user permission denial/approval, hook rejection, read-only agents, secret redaction, current authority after awaits, cancellation and an update that adds capabilities.
- [x] Implement broker and lifecycle wiring. No new installer, automatic startup configuration or public HTTP activation endpoint is added.
- [x] Run affected Core integration, architecture and type checks. Expected: normal journals/checkpoints/review contain the plugin's actual changes; no model/permission authority is granted by plugin data.

## Task 4: Packaged proof, docs and final gates

**Files:** Add `build/scripts/plugins-smoke.mjs`; extend `verify-build.mjs` below its shebang. Update `docs/plugins.md`, package/CLI references, design, task/status evidence and platform backlog.

- [x] Exercise the shipped runtime with a disposable fully signed package, real restrictive child process, exact capability review and allowed/denied operations. Use no real secrets or paid calls.
- [x] Document the internal entry contract, review/update rules, broker restrictions and unsupported platforms. Clarify which host provisions support R45.13 and which UI work remains 20.5.
- [x] Request one fresh final review of the phase baseline diff. Re-grade findings and resolve Important/Critical findings through RED→GREEN regressions, then one green suite. Do not dispatch a second reviewer.
- [x] Freeze implementation and fixtures. Run `MERMAIDE_CHECK_WORKERS=1 npm run check` and `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide` sequentially. Inspect every result. Run strict specs, local links and preservation checks before marking 20.2 complete.

Brokered filesystem and shell operations make direct use of Node workspace APIs unavailable to plugin authors. Fresh processes make module-global state and long-lived event subscriptions unavailable; task 20.3 must wrap the broker and private data operations. Hard native-memory isolation and other-platform execution remain separate evidence.

Verified refinement during final review fixes: macOS SBPL rejects literal IP addresses, and its `localhost:<port>` filter admitted a real local LAN listener at the same port in a controlled probe. Workers therefore receive no TCP grant. Bounded text fetches cross JSON-RPC; Core owns fresh proxy/HTTP dispatchers and per-hop capability/policy admission. This makes arbitrary socket-client compatibility unavailable until a separately verified design. The new OS-policy fixture checks complete TCP denial instead of requiring an invalid SBPL literal-IP expression.

## Completion evidence

Completed on macOS on 2026-11-15. The final `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide` passed in 26m 48s, including every standard check, 4,087 passing Core tests across 720 files (15 existing skips), 163 passing script tests, four-theme webviews, the IDE/remote-server build and packaged verification. The new packaged host proof passed with a fully signed fixture and zero provider requests. Strict specification and local-link validation accompany the final task record.

One independent review found agent-tag, late-edit-metadata and escaped-secret issues; regressions reproduced each before fixes. A further controlled policy-reload race also received a failing-then-passing regression. Native Node source loading has its own regression. Five existing functional integration fixtures received explicit 20-second setup budgets without changing behavior/speed assertions or production timeouts. Download failures used only checksum-verified pinned caches; no source bypass, dependency change, credential or project Git action was needed.

Public SDKs, non-tool interfaces, registry automation and installation UI remain tasks 20.3–20.5. Linux/Windows execution, live providers, real OS-keychain interoperability and hard native-memory quotas were not verified. Existing upstream advisory warnings remain.
