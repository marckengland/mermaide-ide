# Custom commands

Custom commands expand reviewed Markdown templates into ordinary agent turns. The IDE composer and terminal use the same Core catalog and invocation API.

Create a file such as `.mermaide/commands/explain.md` in the workspace, or `~/.mermaide/commands/explain.md` for a user command:

```markdown
---
description: Explain a piece of code
agent: plan
role: review
argument-hint: <file or question>
---
Explain $ARGUMENTS. Identify assumptions and refer to relevant source files.
```

The file name becomes `/explain`. Names use lowercase letters, numbers, and hyphens, must start with a letter, and have a 200-character limit. Built-in command names are reserved. A workspace native command takes precedence over its user copy through the existing config resolution rules.

Open **Mermaide: Review Agent Config**. Complete workspace trust first when requested, then review the command's exact contents. Unreviewed or externally changed commands stay unavailable. Changing a template requires another review.

Type `/` to browse commands and their descriptions. Custom source badges identify the scope and connector, for example `workspace (mermaide)` or `workspace (claude)`. Filter by name, then use Tab to complete a command. In either client, submit `/explain src/main.ts` to run the template.

## Template and defaults

`description` is required. Optional front-matter fields are `version`, `agent`, `role`, `model` (`provider/model`), and `argument-hint`. The body must contain a nonempty prompt template.

Every `$ARGUMENTS` occurrence receives the complete argument text. Replacement is literal, including `$&`, quotes, and another `$ARGUMENTS` inside the arguments. A template without a placeholder ignores arguments. Expansion is bounded to one million characters before allocation. Templates do not execute shell substitutions or expressions.

The command's `agent` overrides the selected agent for that turn. Without it, the current selection applies. An explicit selected or session model takes precedence over the command's model; otherwise its model is a turn default, followed by the agent's default and normal routing. Clearing the selected model also clears the session pin for that turn, allowing the command's defaults to apply. A command role takes precedence over the agent role, while existing task-role precedence remains intact. Unknown roles, models, or unavailable agents are refused before provider execution.

These values apply to the command turn. They do not change the session's agent or model defaults. Invoking a command in an existing session retains its conversation history; invoking from a draft creates a session. The role is stored with the turn before model selection, so restart retains it. Existing tool permissions, exclusion rules, budgets, and review gates still apply.

## Connected tools and retries

Enabled Claude and OpenCode connectors discover compatible Markdown commands from `.claude/commands/` and `.opencode/commands/`. The same review requirement applies. Supported execution metadata is preserved. Unsupported fields, including foreign tool-restriction syntax, make the runtime template unavailable; convert those restrictions into a reviewed custom agent before using the command. JSON-only definitions, shell interpolation, positional arguments, and host-specific command execution are not supported by this adapter.

The shared dispatcher deduplicates retries with the same operation key within the running Core. A repeated key with changed input is a conflict. A retry retains its original result even if the source was edited after execution. The bounded response cache is not durable across Core restart; draft commands do not promise cross-restart exactly-once session creation.

Verification uses local fake providers and the macOS clients. Linux, Windows, live-provider quality, and manual assistive-technology checks remain unverified.

Two minor gaps remain: some runtime template errors appear as an unavailable command without the compiler's specific reason, and a configured role longer than the turn API's 200-character limit can leave an empty draft session when rejected. Use role names within that limit.
