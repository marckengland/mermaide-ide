# Clear replies and useful visuals

Native Mermaide chat defaults to plain language. Answers lead with the result, explain necessary technical terms and skip generic praise and filler. Your requested language, format and level of detail still apply. Asking for exact JSON, a one-line answer or a longer explanation takes precedence over the writing defaults. Safety and tool permissions stay in force.

A simple fact stays prose. A comparison can use a Markdown table. Processes and relationships can use Mermaid diagrams. Numeric trends can use Mermaid `xychart-beta`, with labeled units, the main result in text and the underlying values available to read. Missing measurements are stated as missing. A chart does not establish a performance claim without data.

These formats use the existing chat renderer. Mermaid runs in strict mode, and the result appears as an SVG image. Open or invalid diagrams retain the existing drawing or show their source. Raw HTML and scripts from model output do not run. Wide tables support keyboard scrolling. Automated checks cover all four themes at desktop and narrow widths.

## Send while a turn runs

The composer defaults to **Queue**. Choose **Steer** to update the running turn directly, or choose **Auto** to let Core classify the draft. With **Auto** selected, Enter uses the classification and Ctrl+Enter (Cmd+Enter on macOS) queues explicitly. Attachments, a stale turn, or unavailable advice queue in the same session. Enable `steer_or_queue` to use advice. See [Decisions](decisions.md).

## Run a live conversation check

Save an OpenAI API key through **Mermaide: Open Models and Providers**, then choose OpenAI and **Add key**. The evaluator reads the existing Mermaide keychain entry privately. If your terminal already provides `OPENAI_API_KEY`, it uses that value instead. Do not paste credentials in chat, arguments, reports or repository files.

Build the catalog and run the explicitly enabled check:

```sh
npm run catalog:build
npm run eval:chat -- --live --model openai/gpt-6.1-sol
```

The default model is GPT-6.1 Sol. Its [official model reference](https://developers.openai.com/api/docs/models/gpt-6.1-sol) documents Responses API support, which is required for its tool calls. You can select another bundled OpenAI model, or repeat `--model` once to compare two models. No DeepSeek model is selected. Unknown billable cache-write counts remain explicit; the catalog's default write bucket includes writes without a reported TTL.

The seven synthetic cases cover a short answer, an option comparison, a numeric chart, a process diagram, exact JSON, missing benchmark data and an echo-tool round trip. They use the real Core engine, prompt builder, provider adapter, audited Egress and production Markdown/Mermaid components. They do not read your project files or use your workspace's agent configuration.

Each ordinary case permits one provider call. The tool case permits a second call only after the first response finishes successfully and Core records the expected echo result. Provider errors, unfinished streams and failed tools cannot consume that continuation as a retry. Calls have a 2,048-token output bound, a 90-second timeout and a synthetic-input size bound. A one-dollar forecast ceiling stops further dispatch when the catalog estimate would exceed it. This is an estimate, not a provider billing guarantee.

Without `--live`, the evaluator refuses to make a call. It also refuses missing credentials, unknown models and non-OpenAI endpoints. Standard checks never enable it.

The command prints a private temporary report directory. To choose another location, pass `--out /absolute/new-directory` outside the repository. The directory must not already exist. It contains synthetic replies, per-call token usage and catalog costs, rendered screenshots and an Egress audit. Replies and usage are saved before rendering, so a screenshot failure retains incurred costs. The report also counts dispatched calls without usage, whose charges remain unknown. Browser children do not inherit credential environment variables. Provider error details are omitted from reports and console output.

To repeat selected cases after a fix:

```sh
npm run eval:chat -- --live --model openai/gpt-6.1-sol \
  --only numeric-chart,exact-format
```

Inspect `report.json` and the screenshots. A failed or skipped live run does not count as passing. Missing token totals fail the usage check. Missing billable details keep the cost marked incomplete. Numeric costs come from reported usage and catalog rates, not from the forecast.

The checks cover these examples, not every conversation or model. Read the actual replies for clarity, factual accuracy and whether their visuals help. Model-generated prose is not rewritten by a filter, and the mechanical checks are not a general quality score.

### Observed live sample

On November 16, 2026, GPT-6.1 Sol passed all seven cases at low reasoning effort through Core and the production renderer, using eight provider calls. Reported usage was 4,395 input tokens and 747 output tokens, priced at $0.01626 using the catalog's standard rates. All eight usage records were complete; the provider invoice was not checked. The dispatch forecast was $0.17518, below the $1 ceiling.

Inspection confirmed a short Node-version answer, a useful SQLite/PostgreSQL table, a labeled chart preserving the example counts, a readable request-flow diagram, exact JSON, an explicit refusal to invent benchmark measurements and the exact echo result. Rendered replies had no runtime or CSP errors. Screenshots and raw synthetic replies remain in the private evaluation output rather than the repository. This small sample does not establish general accuracy, a speed comparison or performance on other models.

## Change the defaults

`prompts/base/communication.md` contains the versioned defaults. `prompts/manifest.yaml` declares it in the optional shared `rules` list. Entries must belong to `*` and cannot also be agent modules or user templates. The Core keeps the rules with language and precedence in its stable prompt prefix. A deliberately supplied embedding library controls its own shared rules.

Use the [prompt-library instructions](../prompts/README.md) when editing modules. Refresh generated prompt fingerprints after an intended prompt change, preserve all behavioral assertions and run the prompt regression suite. Keep live reports private and use only synthetic examples for the committed tests.
