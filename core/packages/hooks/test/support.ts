// Test support: a real workspace folder, the OS sandbox with the workspace's profile, `$env:`
// resolution over a fixed environment with the Core's redactor, and hook items as the config
// compiler reports them.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigItem } from "@mermaide/config";
import { environmentLookup, floorContext, Redactor, SecretReferences } from "@mermaide/policy";
import { profileFromFloors, Sandbox, type WrappedSpawn } from "@mermaide/sandbox";
import { CommandRunner, HookEngine } from "../src/index.ts";

export const SECRET = "sk-proj-Hk3vY2mN4kL7pR1tW9xB3cD6fG0hJ5sQ";

export interface Setup {
  readonly base: string;
  readonly ws: string;
  readonly outside: string;
  readonly redactor: Redactor;
  readonly sandbox: Sandbox;
  readonly available: boolean;
  readonly runner: CommandRunner;
  /** How many wrapped processes were released. */
  readonly released: { count: number; wrapped: number };
  readonly logs: { readonly message: string; readonly data: Readonly<Record<string, unknown>> }[];
  engine(items: readonly ConfigItem[] | (() => readonly ConfigItem[])): HookEngine;
}

export async function setup(): Promise<Setup> {
  // On Linux the sandbox gives every process a private /tmp, so the workspace lives under home there.
  // Canonical (the native realpath expands Windows 8.3 short names), as the config compiler reports paths.
  const base = realpathSync.native(mkdtempSync(join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-hooks-")));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  for (const dir of [ws, outside, join(base, "tmp")]) mkdirSync(dir);
  const floors = floorContext({ workspace: ws, tempDirs: [join(base, "tmp")], git: { defaultBranches: () => ["main"], currentBranch: () => null } });
  const redactor = new Redactor();
  const secrets = new SecretReferences({ lookups: [environmentLookup({ HOOK_TEST_SECRET: SECRET })], known: redactor });
  const sandbox = await Sandbox.detect();
  const released = { count: 0, wrapped: 0 };
  // The real sandbox, counting `release()` calls.
  const counting = {
    wrap: async (...args: Parameters<Sandbox["wrap"]>): Promise<WrappedSpawn> => {
      const wrapped = await sandbox.wrap(...args);
      released.wrapped += 1;
      return {
        ...wrapped,
        release: async () => {
          released.count += 1;
          await wrapped.release();
        },
      };
    },
  };
  // On Windows the hook shell is PowerShell, which needs the Windows environment to start cleanly
  // (SystemRoot, TEMP, USERPROFILE, PSModulePath, …): it gets the process's, as the Core's hooks do.
  // Elsewhere a minimal one. The runner drops the TOKEN variable either way.
  const shellEnv = process.platform === "win32" ? process.env : { PATH: process.env.PATH, HOME: process.env.HOME };
  const runner = new CommandRunner({ sandbox: counting, profile: () => profileFromFloors(floors, { toolCaches: false }), secrets, env: { ...shellEnv, MERMAIDE_HOOKS_TEST_TOKEN: "hidden" } });
  const logs: { message: string; data: Readonly<Record<string, unknown>> }[] = [];
  return {
    base,
    ws,
    outside,
    redactor,
    sandbox,
    available: sandbox.status().available,
    runner,
    released,
    logs,
    engine: (items) => {
      const list = typeof items === "function" ? items : () => items;
      return new HookEngine({ items: list, workspace: ws, run: (input) => runner.run(input), redact: (text) => redactor.redact(text).text, log: (message, data) => logs.push({ message, data }) });
    },
  };
}

/** A hook file item, as the config compiler reports a `.mermaide/hooks/<name>.json`. */
export function hookItem(name: string, hooks: readonly Record<string, unknown>[], options: { readonly file?: string; readonly scope?: "workspace" | "user" } = {}): ConfigItem {
  return { kind: "hook", id: `hook:${name}`, scope: options.scope ?? "workspace", source: { connector: "mermaide", path: options.file ?? `/ws/.mermaide/hooks/${name}.json` }, data: { version: "v1", hooks } };
}

/** One command hook. */
export const command = (name: string, trigger: string, line: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, trigger, action: { type: "command", command: line, ...(extra.timeout === undefined ? {} : { timeout: extra.timeout }) }, ...(extra.matcher === undefined ? {} : { matcher: extra.matcher }) });

/** One agent hook. */
export const agent = (name: string, trigger: string, prompt: string, matcher?: string): Record<string, unknown> => ({ name, trigger, action: { type: "agent", prompt }, ...(matcher === undefined ? {} : { matcher }) });
