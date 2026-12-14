import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: {
    // Webview views render in Node for tests. @vscode-elements are custom elements that need a
    // browser, so the webviews' one import point for them is swapped for plain HTML controls.
    // The real components are checked in the built app (build/scripts/verify-build.mjs).
    alias: [{ find: /^.*\/shared\/controls\.tsx$/, replacement: fileURLToPath(new URL("./extensions/mermaide/test/webview/controls.tsx", import.meta.url)) }],
  },
  test: {
    include: ["core/packages/*/test/**/*.test.ts", "extensions/*/test/**/*.test.{ts,tsx}", "evals/*/test/**/*.test.ts", "relay/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    // No test touches the developer's OS keychain: Cores the tests start (which inherit this
    // env) keep secrets in memory, and loading the OS store under a test runner throws unless
    // MERMAIDE_TEST_OS_KEYCHAIN=1 (`npm run test:os-keychain`).
    env: { MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" },
  },
});
