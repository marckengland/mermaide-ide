// Whether these tests run as x86_64 under Rosetta: check:full's Linux x86_64 run, in Docker
// Desktop on Apple silicon (`docker run --platform linux/amd64`, with Rosetta on). Rosetta
// translates x86_64 code in user space, and a few kernel features don't cross it, so the tests
// that need them are skipped there, with these reasons. The arm64 Linux run covers them natively.
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";

/** True in an x86_64 Linux process that Rosetta translates (its own mappings include /run/rosetta/rosetta). */
export const ROSETTA: boolean = (() => {
  if (process.platform !== "linux" || process.arch !== "x64") return false;
  try {
    return readFileSync("/proc/self/maps", "utf8").includes("/rosetta");
  } catch {
    return false;
  }
})();

/** bwrap's `--seccomp` fails under Rosetta, so the Core's sandbox is off (bwrap_failed). */
export const ROSETTA_NO_SECCOMP = "Rosetta (linux/amd64 on Apple silicon) can't install a seccomp filter (prctl(PR_SET_SECCOMP) fails with EINVAL), so the Linux sandbox is off here; the arm64 run covers it";

/** The x86_64 Landlock helper runs, but its Landlock system calls don't. */
export const ROSETTA_NO_LANDLOCK = "Rosetta (linux/amd64 on Apple silicon) doesn't pass the Landlock system calls through (landlock_create_ruleset fails with ENOSYS); the arm64 run covers Landlock";

/**
 * Under Rosetta a signal can interrupt @parcel/watcher's inotify poll(), which it treats as fatal
 * (parcel-bundler/watcher#141). The watcher then stops, so the Core misses file changes: shell
 * edits for review, and the config and steering edits it recompiles on. When that happens varies
 * from run to run; the tests skipped for it are the ones seen missing changes this way.
 */
export const ROSETTA_WATCHER = "under Rosetta (linux/amd64 on Apple silicon) a signal can interrupt @parcel/watcher's inotify poll() (EINTR), which stops the watcher (parcel-bundler/watcher#141), so the file changes this test waits for can go unseen";
