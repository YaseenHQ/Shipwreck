import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Host modules import "vscode"; tests get a controllable fake.
    alias: { vscode: fileURLToPath(new URL("./test/vscode-fake.ts", import.meta.url)) },
  },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // Webview tests opt in per file with `// @vitest-environment happy-dom`.
    environment: "node",
    testTimeout: 10_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "webview/**/*.{ts,tsx}"],
      reporter: ["text-summary", "html"],
    },
  },
});
