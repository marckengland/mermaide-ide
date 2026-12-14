# Custom agents

Create `.mermaide/agents/<name>.md` in your workspace or user configuration folder. The file name and front-matter `name` must match. Built-in names are reserved.

```markdown
---
name: auditor
description: Review code and explain findings
tools: [read, shell]
role: review
model: null
permissions:
  - {kind: shell, pattern: "git diff*", decision: allow}
---
Review the supplied changes. Cite paths and explain reproducible problems.
```

Open **Mermaide: Review Agent Config**. If the workspace is not yet trusted, complete its workspace review first. Then review the file's exact contents and scan findings. Approval admits that revision; editing the file quarantines the replacement until another review. New agent choices appear in the chat picker. Use the picker or `/agent auditor` to switch an existing session. Switching preserves its history and affects subsequent turns.

The existing configuration precedence applies: workspace Mermaide, workspace connectors, user Mermaide, then user connectors. Markdown from compatible connectors uses its normalized file name and supported tool aliases. Unsupported front-matter fields prevent runtime activation; the Core log identifies the source. JSON-only agent definitions remain available for connector inspection/export but cannot provide a Markdown runtime system prompt.

## Tool and permission boundaries

`read`, `write`, `shell`, `web`, and `mcp:<server>` select tool categories. Omitting `tools` defaults to `read`; `tools: []` exposes no operational tools. Shell and background-process tools require `shell`. Network tools require `web`; an MCP server requires its explicit tag. A tag never grants permission by itself: tool actions still pass through exclusions, policy, hooks, checkpoints, sandboxing, and secret redaction.

The optional `permissions` list uses the same `kind`, `pattern` or `prefix`, and `decision` fields as `permissions.yaml`. Rules apply only to this agent and its delegated work. Global deny rules and hard floors survive the merge. Agent layers use connector-level precedence, below explicit native workspace and user permission rules. One agent's rules never mutate another agent's policy. An explicit session or turn model pin takes precedence over the agent's `model`; otherwise its `role` chooses the configured role chain. Local-only rules and shared budgets still apply before provider calls.

## Private MCP servers

Inline servers use the ordinary MCP schema and review, registry, secret-reference, egress, and sandbox controls:

```yaml
tools: [read, mcp:local]
mcpServers:
  local:
    command: node
    args: [tools/review-server.mjs]
    autoApprove: [inspect]
permissions:
  - {kind: mcp, pattern: "local.inspect", decision: ask}
```

The runtime names this server `agent--<agent>--local`; the tag and scoped permission rules keep the logical `local` name. Avoid global servers with that reserved name. Inline tools belong to both the agent and its reviewed content hash. Other agents, including `build`, cannot call them. Authorization uses the exact transport server identity, including dotted names, and validates the actual invocation against the agent's capabilities and current policy authority before execution. Replacing an inline server does not grant its new tools to a running older agent revision. Connections use the existing MCP manager; inline servers are not a new lazy activation mechanism.

## Delegation and recovery

The `task` tool can start an admitted custom agent in an isolated child session. Supply the task context explicitly: the child does not see the parent's conversation. Only its final report and changed-file list return to the parent. Child usage contributes to the parent's filtered receipt, spec/task attribution, and shared budgets; unfiltered usage rows remain disjoint.

A restricted custom parent can delegate only tool categories it already has. Built-in children inherit that category filter too. Its deny and approval requirements also constrain the child; inherited grants cannot erase a child's approval requirement. Two agents may share an equally scoped global MCP capability. Private MCP capabilities cannot be passed to another agent or reviewed revision. Delegation remains one level deep, reuses the child for an idempotent call, and propagates cancellation. The built-in architect retains its explicit editor exception.

An active turn keeps its admitted agent definition during configuration reload. The [durable jobs queue](jobs.md) now saves that definition, inherited restrictions and private MCP ownership before dispatch. After a Core restart, recovery requires the same currently reviewed admission for the agent and its parent. Changed, missing or quarantined sources fail before provider/tool execution; review the configuration and start a new turn. Legacy turns without a durable snapshot remain refused. History stays available.

Built-ins include `build`, `plan`, `review`, `security-verifier`, `architect`, `editor`, `general`, `context-gatherer`, project setup, and the spec workflow agents. Existing built-in role metadata remains supported, but a Markdown file cannot replace built-in prompts or tool restrictions.
