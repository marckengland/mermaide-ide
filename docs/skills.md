# Review skills and agent configuration

Open **Mermaide: Open Skills and Agent Config** from the command palette or the Skills tree. The panel shows each skill's source, activation, warnings, missing tools, and shadowed copies. Stack suggestions come from admitted project manifests. Mermaide does not install a suggestion until you approve its plan.

## Review a workspace

On first open, workspace and user agent instructions, permissions, skills, hooks, and MCP configuration await review. Open **Mermaide: Review Agent Config**, select the workspace review, and inspect the findings and file changes. Confirm that you reviewed the plan, then apply it.

The review is bound to the current files and findings. An edit after preview invalidates approval. A missing or excluded source cannot be approved through an override. A blocking scanner finding requires a separate override and a reason. Known-malicious registry packages remain blocked.

Core writes do not automatically approve instruction content. After creating a hook, installing an MCP starter, or changing instructions through another view, review the pending configuration before using it. Permissions granted for an individual tool call still follow the permission card's rules.

## Install or update a skill

Choose a suggestion or **Prepare Skill Install from Folder**. For a repository source, enter a public GitHub HTTPS repository URL, a ref, and the subpath containing `SKILL.md`. A local source must be a folder containing `SKILL.md` with `name` and `description` front-matter.

Review the source, resolved revision, hashes, file changes, requested activation, conflicts, required tools, and findings. Select the activation you want. Confirm review and apply the plan. Preview never changes the installed skill. A failed fetch or stale source leaves the installation unchanged.

The source and activation are separate. A manual-only import stays manual during an update. Use an explicit activation plan to change it. Existing manually maintained destination content requires a new preview with replacement consent. Mermaide refuses equal-priority source collisions instead of selecting one by filename order.

The bundled suggestions contain authored TypeScript, React, and Python guidance. They require the same review as folder and repository installations. Their content is embedded in Core; no hosted registry is required.

## Activate guidance

Automatic skills contribute only their names and descriptions to the base prompt. The `skill` tool reads a selected skill's body when needed. File-match skills activate for matching attached files. Always-active guidance requires explicit approval of that activation.

Invoke a manual skill with `/skill <name>`, `$<name>`, or `#skill:<name>` in your message. Manual skills stay out of the automatic index. The context gauge lists activated guidance separately under **Active skills**.

With `skill_select` on, Core can recommend one eligible skill or Pearl for the current prompt. The recommendation does not activate MCP servers, and explicit skill invocations keep their existing behavior. With `steering_auto` on, Core may include current, approved auto steering. The primary turn can require exact, one-use approval for contextual guidance flagged by `injection_flag`. See [Decisions](decisions.md).

Skill guidance does not grant tool permissions. Missing host tools or unsupported subagents disable an imported skill. Broad descriptions, overlapping triggers, missing referenced skills, and stale copies produce warnings. Narrow a trigger or choose a source through a reviewed plan.

## Review an external edit or restore a version

An external instruction edit quarantines the affected item. Review its diff to approve the new contents or revert to the last approved contents. Runtime loaders recheck admission before reading instructions or executing hooks.

An update or activation preview lists approved offline restore versions. Select **Preview locked restore**, review the exact cached source and activation, then apply it. Restore verifies the cached hashes. Missing cache content, a changed destination, or newer configuration leaves the installation unchanged.

Core journals a guarded apply before its first write. Startup recovers an interrupted apply before loading agent configuration. Conflicting external edits require review rather than an automatic rollback over those edits.

## Connectors and exports

Core reads supported configuration from Kiro, AGENTS.md, Claude Code, Cursor, Codex, Gemini, OpenCode, Spec Kit, Windsurf, Cline, Copilot, and Agent Skills locations. It reports unsupported fields as unmapped. A reviewed export preserves unrelated native settings or refuses an unsafe conversion.

Import and export copy configuration only. External agents retain their own credentials, quotas, network settings, and provider terms. Credential stores are outside connector allowlists.

## Scope and limits

- Repository imports currently support public `github.com` repositories. Use a reviewed local checkout for private repositories, other hosts, or archives. GitHub imports use its [commit](https://docs.github.com/en/rest/commits/commits#get-a-commit), [tree](https://docs.github.com/en/rest/git/trees#get-a-tree), and [blob](https://docs.github.com/en/rest/git/blobs#get-a-blob) APIs through Core's registry network policy. A preview resolves a ref to a commit and verifies blob bytes against the pinned tree.
- Sources are bounded UTF-8 text trees. Links, credential paths, binary files, oversized files, and incomplete repository trees are refused. The current limits are 500 files, 1 MiB per file, and 10 MiB per source.
- The scanner checks injection patterns, secrets, shell risk, and network hosts. An optional audit port can add findings. The stock Core reports that audit as unavailable when no integration is supplied; a rule scan is not a security certification.
- Guidance that requests direct writes to another tool's configuration stays disabled in the stock Core. Use a reviewed export for those configuration changes.
- Recognized npm and PyPI launchers require an exact package version and a completed [OSV query](https://google.github.io/osv.dev/post-v1-query/). OSV outages and incomplete pagination refuse launch. Local executables still require configuration approval; the launcher check does not inspect every dependency or arbitrary subprocess a local program might start.
- Public compatibility evaluations use synthetic fixtures derived from the recorded audit patterns. They do not publish or depend on the private collection of 78 skills. See [the skill evaluations](../evals/skills/README.md).
- Linux and Windows verification remain in the platform backlog. Local macOS evidence is recorded in the task log.

The Core API is `GET /mermaide/v1/skills`, `POST /mermaide/v1/skills/plans`, `GET /mermaide/v1/skills/plans/{id}`, and `POST /mermaide/v1/skills/plans/{id}/apply`. Applying requires the current approval hash and `reviewed: true`. Plans expire after 15 minutes and do not survive a Core restart; approved restore content is durable.
