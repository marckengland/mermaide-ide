# Run the compaction comparison

Run this command from the repository root with Node 24:

```sh
MERMAIDE_TEST=1 MERMAIDE_KEYCHAIN=memory node evals/compaction/run.ts --output /tmp/mermaide-compaction-comparison.json
```

The runner prints JSON and saves the same report at the requested path. It uses the production Engine, SQLite stores, compaction validation, and stored-output query tool. A scripted model drives the same four-turn task with compaction off and on.

Both runs must fix a real fixture file, preserve the read-only reference and pending approval, retrieve a canary outside the original output preview, and finish verification. Continuation probes check exact task IDs, user constraints, file references, the original failure, artifact IDs, and tool-call/result pairing. The compacted run must commit three successive replacements.

Input-token totals include every main and summary request. Output estimates include emitted text, tool arguments, and summary JSON. The report separates workload file rereads, canonical-context capture reads, and model-requested rediscovery. Compaction overhead includes summary input and output tokens.

The 10,000-token context setting forces repeated compaction. The scripted baseline accepts its full history and does not simulate provider overflow.

These results measure this scripted retention fixture. They do not establish live-model reasoning quality, provider billing, or general savings across projects. The runner removes its temporary sources and archives after the assertions complete.

Run the regression with `npx vitest run evals/compaction/test/comparison.test.ts`.
