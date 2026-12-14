// Runs the tests that use the real OS keychain, which every other test run skips. By hand before a
// release (`npm run test:os-keychain`); expect keychain prompts on macOS. They write only to
// throwaway "Mermaide Test <hex>" entries and delete them afterwards.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const result = spawnSync(process.execPath, [vitest, "run", "core/packages/keychain/test/keychain.test.ts"], {
  cwd: repo,
  stdio: "inherit",
  env: { ...process.env, MERMAIDE_TEST_OS_KEYCHAIN: "1" },
});
process.exit(result.status ?? 1);
