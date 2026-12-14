import { spawnSync } from "node:child_process";

/**
 * Electron drops empty environment values, leaving numbered Git config pairs incomplete.
 * Preserve the pairs in Git's single-quoted format, ahead of existing command-line options.
 */
export function verificationGitEnv(source) {
  const env = { ...source };
  const count = Number(env.GIT_CONFIG_COUNT);
  if (!Number.isSafeInteger(count) || count <= 0) return env;
  const quote = value => "'" + value.replace(/['!]/g, ch => "'\\" + ch + "'") + "'";
  const pairs = [];
  for (let i = 0; i < count; i++) {
    const key = env["GIT_CONFIG_KEY_" + i], value = env["GIT_CONFIG_VALUE_" + i];
    if (key === undefined || value === undefined) throw new Error("Incomplete Git config pair " + i);
    pairs.push(quote(key) + "=" + quote(value));
    delete env["GIT_CONFIG_KEY_" + i];
    delete env["GIT_CONFIG_VALUE_" + i];
  }
  delete env.GIT_CONFIG_COUNT;
  env.GIT_CONFIG_PARAMETERS = [...pairs, env.GIT_CONFIG_PARAMETERS].filter(Boolean).join(" ");
  return env;
}

/** Stop only the detached app group created by the verification harness. Safe before spawn. */
export async function stopVerificationApp(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once("exit", resolve));
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    if (result.error) throw result.error;
    if (result.status !== 0 && child.exitCode === null && child.signalCode === null) throw new Error("The verification app process tree could not be stopped.");
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await ended;
}
