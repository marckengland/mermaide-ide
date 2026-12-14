export const GIT_OUTPUT_LIMIT = 4 * 1024 * 1024;

export interface GitOptions {
  readonly expectedCodes?: readonly number[];
  readonly indexFile?: string;
  readonly objectDirectory?: string;
  readonly deterministicCommit?: boolean;
  readonly maxBuffer?: number;
}

/** Fixed host settings; neither repository config nor API callers can supply process environment. */
export function gitInvocation(workspace: string, gitDir: string, originalObjects: string, args: readonly string[], options: GitOptions = {}) {
  const nullFile = process.platform === "win32" ? "NUL" : "/dev/null";
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const settings = ["core.hooksPath=" + nullFile, "core.fsmonitor=false", "core.untrackedCache=false", "core.ignoreStat=false", "core.trustctime=true", "core.checkStat=default", "core.attributesFile=" + nullFile, "core.excludesFile=" + nullFile, "credential.helper=", "protocol.allow=never", "submodule.recurse=false", "diff.submodule=short", "diff.orderFile=" + nullFile, "gc.auto=0", "maintenance.auto=false", "commit.gpgsign=false", "tag.gpgsign=false", "core.pager=cat"];
  return {
    args: ["--no-pager", "--literal-pathspecs", ...settings.flatMap(value => ["-c", value]), `--git-dir=${gitDir}`, `--work-tree=${workspace}`, "-C", workspace, ...args],
    env: {
      ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: nullFile, GIT_CONFIG_GLOBAL: nullFile, GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_MERGE_AUTOEDIT: "no", LC_ALL: "C",
      GIT_AUTHOR_NAME: "Mermaide", GIT_AUTHOR_EMAIL: "tasks@mermaide.local", GIT_COMMITTER_NAME: "Mermaide", GIT_COMMITTER_EMAIL: "tasks@mermaide.local",
      ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
      ...(options.objectDirectory ? { GIT_OBJECT_DIRECTORY: options.objectDirectory, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(originalObjects) } : {}),
      ...(options.deterministicCommit ? { GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" } : {}),
    },
  };
}
