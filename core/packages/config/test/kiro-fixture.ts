// The Kiro fixture (task 4.2): this repo's own `.kiro/` (its spec folder) copied into a temp
// workspace, plus files shaped like the real Kiro files on the maintainer's machine: steering
// front-matter from `~/.kiro/steering`, v1 hook files from `~/.kiro/hooks`, Kiro IDE
// `.kiro.hook` files from real projects, a Kiro CLI agent shaped like
// `~/.kiro/agents/kirocrew-worker.json`, `settings/mcp.json`, and `settings/permissions.yaml` in
// Kiro's own rule format. The user's real `~/.kiro` is never read or written.
import { cpSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { sha256 } from "../src/index.ts";
import { tempDirs, writeTree, type Dirs } from "./support.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..", "..");

/** A workspace with this repo's `.kiro/` and real-shaped Kiro files, and a home with a user `~/.kiro/`. */
export function kiroFixture(cleanups: (() => void)[]): Dirs {
  const dirs = tempDirs();
  cleanups.push(() => rmSync(dirs.root, { recursive: true, force: true }));
  cpSync(path.join(REPO, ".kiro"), path.join(dirs.workspace, ".kiro"), { recursive: true });
  writeTree(path.join(dirs.workspace, ".kiro"), {
    "steering/tech-stack.md": "---\ninclusion: always\n---\n# Tech stack\n- Node 24\n",
    "steering/typescript.md": '---\ninclusion: fileMatch\nfileMatchPattern: ["**/*.ts", "**/*.tsx"]\n---\n# TypeScript practices\n',
    "steering/notes.txt": "not steering",
    "hooks/lint-on-save.json": { version: "v1", hooks: [{ name: "Lint on save", trigger: "PostFileSave", matcher: "\\.(ts|tsx)$", action: { type: "command", command: "npm run lint", timeout: 60 } }] },
    "hooks/guard-writes.json": { version: "v1", hooks: [{ name: "Guard writes", trigger: "PreToolUse", matcher: "fs_write|execute_bash", action: { type: "agent", prompt: "Check the change first." } }] },
    "hooks/web-audit.json": { version: "v1", hooks: [{ name: "Audit web", trigger: "PostToolUse", matcher: "web_fetch|introspect", action: { type: "command", command: "true" } }] },
    "hooks/commit-after-task.kiro.hook": { enabled: true, name: "Commit after task completion", description: "Commits after each spec task.", version: "1", when: { type: "postTaskExecution" }, then: { type: "askAgent", prompt: "A spec task was just completed. Stage and commit." } },
    "hooks/python-review.kiro.hook": { enabled: true, name: "Review Python", version: "1", when: { type: "fileEdited", patterns: ["**/*.py", "src/**/*.{ts,tsx}"] }, then: { type: "runCommand", command: "ruff check" } },
    "hooks/write-guard.kiro.hook": { enabled: false, name: "Write guard", version: "1", when: { type: "preToolUse", toolTypes: ["write", "shell"] }, then: { type: "askAgent", prompt: "Is this write safe?" } },
    "hooks/http-call-validation.kiro.hook": { enabled: true, name: "Validate HTTP Call Pattern", version: "1", when: { type: "userTriggered" }, then: { type: "askAgent", prompt: "Review the HTTP calls." }, workspaceFolderName: "api", shortName: "http-call-validation" },
    "agents/worker.json": {
      name: "worker",
      description: "A dispatched worker: does one work item's actual work.",
      model: "auto",
      tools: ["execute_bash", "fs_read", "fs_write", "code", "grep", "glob", "web_fetch", "introspect", "@kirocrew-cron"],
      allowedTools: ["web_fetch", "@kirocrew-cron/cron_list"],
      resources: ["file://.kiro/steering/**/*.md"],
      includeMcpJson: false,
      hooks: { postToolUse: [{ matcher: "execute_bash", command: "cat >> log" }] },
      prompt: "# Worker\n\nDo exactly one work item.\n",
      mcpServers: { "kirocrew-cron": { command: "kirocrew", args: ["mcp-cron"] } },
    },
    "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs for correctness and style.\ntools: [read]\n---\nReview the change.\n",
    "skills/defuddle/SKILL.md": "---\nname: defuddle\ndescription: Extract clean markdown content from web pages using Defuddle CLI, removing clutter and navigation to save tokens.\n---\n# Defuddle\n",
    "skills/defuddle/references/cli.md": "# CLI\n",
    "settings/mcp.json": { mcpServers: { motion: { url: "https://mcp.example.test/mcp", disabled: false }, docs: { command: "npx", args: ["-y", "docs-mcp"], env: { DOCS_TOKEN: "literal-secret-value" }, disabled: false, autoApprove: ["search"] } } },
    "settings/permissions.yaml": "rules:\n  - capability: shell\n    effect: allow\n    match:\n      - npm *\n      - git status *\n  - capability: shell\n    effect: deny\n    match:\n      - rm -rf *\n  - capability: web_search\n    effect: allow\n  - capability: fs_read\n    effect: allow\n    match:\n      - /private/tmp/**\n  - capability: mcp\n    effect: allow\n    match:\n      - docs/search\n  - capability: skill\n    effect: allow\n    match:\n      - defuddle\n",
    "settings/cli.json": { chat: { defaultModel: "auto" } },
  });
  writeTree(path.join(dirs.home, ".kiro"), {
    "steering/principles-design.md": "---\ninclusion: manual\n---\n# Principles: design\n",
    "hooks/check-skills-first.json": { version: "v1", hooks: [{ name: "Check Skills First", trigger: "UserPromptSubmit", action: { type: "agent", prompt: "Review the available skills first." } }] },
    "powers/installed.json": { version: "1.0.0", installedPowers: [{ name: "figma" }], dismissedAutoInstalls: [] },
    "sessions/abc.json": { not: "config" },
  });
  return dirs;
}

/** Every file under a folder with its hash, to prove Read in place wrote nothing. */
export function treeHashes(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) Object.assign(out, treeHashes(full, `${prefix}${name}/`));
    else out[`${prefix}${name}`] = sha256(readFileSync(full));
  }
  return out;
}
